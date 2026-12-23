import type { InStatement } from '@libsql/client';
import { getDb } from './db';
import { checkAndRaiseAlerts } from './alertEngine';
import type { SimMode } from '../src/lib/types';

const TICK_MS = 20_000;
/** Nếu collector thật đã gửi dữ liệu trong khoảng này thì simulator tự dừng cho lò đó (tránh trộn số liệu giả vào số liệu thật). */
const REAL_DATA_GRACE_MS = 5 * 60_000;

let timer: NodeJS.Timeout | null = null;
const realIngestAt = new Map<string, number>();
const flatCo = new Map<string, number>();

export function noteRealIngest(boilerId: string): void {
  realIngestAt.set(boilerId, Date.now());
}

export function isSimulatorRunning(): boolean {
  return timer !== null;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const jitter = (amp: number) => (Math.random() * 2 - 1) * amp;

interface Sample {
  o2: number;
  co: number;
  nox: number;
  so2: number;
  temp: number;
  eff: number;
  load: number;
  fuel: number;
  air: number;
}

function makeSample(tMs: number, mode: SimMode, boilerId: string): Sample {
  const s = tMs / 1000;
  const load = clamp(72 + 14 * Math.sin((s / 900) * 2 * Math.PI) + 5 * Math.sin((s / 137) * 2 * Math.PI) + jitter(1.5), 35, 98);
  const o2 = clamp(3.4 + (70 - load) * 0.012 + jitter(0.15), 1.5, 8);
  let co = Math.max(0, 20 + (4 - o2) * 12 + load * 0.08 + jitter(4));
  let nox = Math.max(0, 40 + load * 0.28 + jitter(2.5));
  const so2 = Math.max(0, 4 + jitter(0.6));
  const temp = 135 + load * 0.33 + jitter(0.8);

  if (mode === 'HIGH_NOX') nox = 118 + jitter(8);
  if (mode === 'FLATLINE_CO') {
    if (!flatCo.has(boilerId)) flatCo.set(boilerId, 12);
    co = flatCo.get(boilerId)!;
  } else {
    flatCo.delete(boilerId);
  }

  // Hiệu suất theo công thức Siegert (khí tự nhiên: A2 = 0,66; B = 0,009), nhiệt độ gió vào ~25°C
  const eff = clamp(100 - (temp - 25) * (0.66 / (21 - o2) + 0.009), 80, 97);
  return {
    o2,
    co,
    nox,
    so2,
    temp,
    eff,
    load,
    fuel: clamp(load * 0.93 + jitter(1), 0, 100),
    air: clamp(load * 0.97 + jitter(1), 0, 100),
  };
}

function insertStmt(boilerId: string, ts: string, v: Sample): InStatement {
  return {
    sql: `INSERT OR IGNORE INTO telemetry (boiler_id, ts, o2_pct, co_ppm, nox_ppm, so2_ppm, flue_temp_c, efficiency_pct, load_pct, fuel_servo_pct, air_servo_pct)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [boilerId, ts, v.o2, v.co, v.nox, v.so2, v.temp, v.eff, v.load, v.fuel, v.air],
  };
}

async function backfillIfEmpty(boilerId: string): Promise<void> {
  const db = getDb();
  const cnt = Number((await db.execute({ sql: 'SELECT COUNT(*) AS c FROM telemetry WHERE boiler_id = ?', args: [boilerId] })).rows[0]?.c ?? 0);
  if (cnt > 0) return;
  // 24 giờ gần nhất, mỗi phút một mẫu, để biểu đồ có dữ liệu ngay khi chạy lần đầu
  const now = Date.now();
  const stmts: InStatement[] = [];
  for (let t = now - 24 * 3600_000; t < now - TICK_MS; t += 60_000) {
    stmts.push(insertStmt(boilerId, new Date(t).toISOString(), makeSample(t, 'NORMAL', boilerId)));
  }
  for (let i = 0; i < stmts.length; i += 300) {
    await db.batch(stmts.slice(i, i + 300), 'write');
  }
  console.log(`[simulator] đã tạo ${stmts.length} mẫu lịch sử cho ${boilerId}`);
}

async function tick(): Promise<void> {
  try {
    const db = getDb();
    const boilers = await db.execute('SELECT id, sim_mode FROM boilers');
    for (const b of boilers.rows) {
      const id = String(b.id);
      const mode = String(b.sim_mode) as SimMode;
      if (mode === 'STALE') continue; // giả lập mất kết nối: không ghi gì, để watchdog phát hiện
      if (Date.now() - (realIngestAt.get(id) ?? 0) < REAL_DATA_GRACE_MS) continue;

      const now = Date.now();
      const ts = new Date(now).toISOString();
      const v = makeSample(now, mode, id);
      const rssi = Math.round(-82 + jitter(5));
      const label = rssi >= -80 ? 'Rất tốt' : rssi >= -90 ? 'Tốt' : 'Trung bình';

      await db.batch(
        [
          insertStmt(id, ts, v),
          {
            sql: `UPDATE boilers SET online = 1, firing_status = 'FIRING', burner_load_pct = ?, fuel_servo_pct = ?, air_servo_pct = ?,
                      dti_connected = 1, router_5g_connected = 1, last_updated_at = ?, last_seen_at = ?
                  WHERE id = ?`,
            args: [v.load, v.fuel, v.air, ts, ts, id],
          },
          {
            sql: `UPDATE devices SET status = 'ONLINE', last_seen_at = ? WHERE boiler_id = ?`,
            args: [ts, id],
          },
          {
            sql: `UPDATE routers SET status = 'ONLINE', last_seen_at = ?, rssi_dbm = ?, signal_label = ?
                  WHERE boiler_id = ? AND is_active = 1`,
            args: [ts, rssi, label, id],
          },
        ],
        'write'
      );
      await checkAndRaiseAlerts(id);
    }
  } catch (err) {
    console.error('[simulator] lỗi:', err instanceof Error ? err.message : err);
  }
}

export function startTelemetrySimulator(): void {
  if (timer) return;
  void (async () => {
    try {
      const boilers = await getDb().execute('SELECT id FROM boilers');
      for (const b of boilers.rows) await backfillIfEmpty(String(b.id));
    } catch (err) {
      console.error('[simulator] không tạo được dữ liệu lịch sử:', err instanceof Error ? err.message : err);
    }
    await tick();
  })();
  timer = setInterval(() => void tick(), TICK_MS);
  console.log('[simulator] đang chạy (dữ liệu GIẢ LẬP). Đặt ENABLE_SIMULATOR=false khi dùng dữ liệu thật.');
}
