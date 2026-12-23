import { getDb } from './db';
import { sendWebhookNotification } from './server/webhook';

type Severity = 'INFO' | 'WARNING' | 'CRITICAL';

const SEV_RANK: Record<Severity, number> = { INFO: 0, WARNING: 1, CRITICAL: 2 };
const SEV_LABEL: Record<Severity, string> = { INFO: 'THÔNG TIN', WARNING: 'CẢNH BÁO', CRITICAL: 'NGHIÊM TRỌNG' };

/** Phải vượt ngưỡng liên tiếp N mẫu mới phát cảnh báo (lọc nhiễu thoáng qua). */
const CONFIRM_SAMPLES = 3;
/** Cảnh báo chỉ tự đóng khi giá trị giảm xuống dưới 95% ngưỡng cảnh báo (tránh nhấp nháy). */
const CLEAR_RATIO = 0.95;

interface ExistingAlert {
  id: number;
  severity: Severity;
}

interface Ctx {
  boilerId: string;
  boilerCode: string;
  existing: Map<string, ExistingAlert>;
}

interface NewAlert {
  type: string;
  severity: Severity;
  parameter: string;
  message: string;
  valueText: string;
}

const keyOf = (type: string, parameter: string) => `${type}|${parameter}`;
const fmtTime = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' }) : 'chưa rõ';

async function loadContext(boilerId: string, boilerCode: string): Promise<Ctx> {
  const res = await getDb().execute({
    sql: `SELECT id, type, parameter, severity FROM alerts WHERE boiler_id = ? AND status != 'CLOSED'`,
    args: [boilerId],
  });
  const existing = new Map<string, ExistingAlert>();
  for (const r of res.rows) {
    existing.set(keyOf(String(r.type), String(r.parameter)), { id: Number(r.id), severity: String(r.severity) as Severity });
  }
  return { boilerId, boilerCode, existing };
}

async function raise(ctx: Ctx, a: NewAlert): Promise<void> {
  const db = getDb();
  const k = keyOf(a.type, a.parameter);
  const cur = ctx.existing.get(k);

  if (cur) {
    // Đã có cảnh báo đang mở: chỉ nâng mức khi nghiêm trọng hơn, và mở lại để người vận hành xác nhận lại.
    if (SEV_RANK[a.severity] > SEV_RANK[cur.severity]) {
      await db.execute({
        sql: `UPDATE alerts SET severity = ?, message = ?, value_text = ?, status = 'OPEN',
                                acked_at = NULL, acked_by = NULL, ack_note = NULL
              WHERE id = ?`,
        args: [a.severity, a.message, a.valueText, cur.id],
      });
      cur.severity = a.severity;
      void notify(ctx, a, true);
    }
    return;
  }

  const res = await db.execute({
    sql: `INSERT OR IGNORE INTO alerts (boiler_id, type, severity, parameter, message, value_text, status, created_at)
          VALUES (?, ?, ?, ?, ?, ?, 'OPEN', ?)`,
    args: [ctx.boilerId, a.type, a.severity, a.parameter, a.message, a.valueText, new Date().toISOString()],
  });
  if (res.rowsAffected > 0) {
    ctx.existing.set(k, { id: Number(res.lastInsertRowid), severity: a.severity });
    void notify(ctx, a, false);
  }
}

async function clear(ctx: Ctx, type: string, parameter: string, reason: string): Promise<void> {
  const k = keyOf(type, parameter);
  const cur = ctx.existing.get(k);
  if (!cur) return;
  const now = new Date().toISOString();
  await getDb().execute({
    sql: `UPDATE alerts
          SET status = 'CLOSED', closed_at = ?, acked_at = COALESCE(acked_at, ?), acked_by = COALESCE(acked_by, 'Hệ thống'),
              ack_note = CASE WHEN ack_note IS NULL OR ack_note = '' THEN ? ELSE ack_note END
          WHERE id = ? AND status != 'CLOSED'`,
    args: [now, now, reason, cur.id],
  });
  ctx.existing.delete(k);
}

/** Gửi thông báo tới các kênh webhook đang bật. Không bao giờ làm hỏng luồng chính. */
async function notify(ctx: Ctx, a: NewAlert, escalated: boolean): Promise<void> {
  try {
    const db = getDb();
    const hooks = await db.execute(`SELECT * FROM webhook_configs WHERE enabled = 1 AND TRIM(endpoint_url) != ''`);
    const subject = `[${SEV_LABEL[a.severity]}${escalated ? ' - NÂNG MỨC' : ''}] ${ctx.boilerCode} · ${a.parameter}`;
    const message = `${ctx.boilerCode}: ${a.message}${a.valueText ? ` (${a.valueText})` : ''}\nThời gian: ${fmtTime(new Date().toISOString())}`;

    for (const h of hooks.rows) {
      const result = await sendWebhookNotification({
        channel: String(h.channel) as 'EMAIL' | 'TELEGRAM' | 'ZALO_OA',
        endpointUrl: String(h.endpoint_url),
        recipient: String(h.recipient),
        subject,
        message,
      });
      if (!result.ok) {
        console.error(`[alert] gửi ${String(h.name)} thất bại: ${result.error}`);
        await db.execute({
          sql: `INSERT INTO audit_logs (actor_name, actor_role, action, target, detail, created_at)
                VALUES ('Hệ thống', 'SYSTEM', 'NOTIFY_FAILED', ?, ?, ?)`,
          args: [String(h.name), `${subject}: ${result.error}`.slice(0, 400), new Date().toISOString()],
        });
      }
    }
  } catch (err) {
    console.error('[alert] lỗi khi gửi thông báo:', err instanceof Error ? err.message : err);
  }
}

// ---------------------------------------------------------------------------
// Đánh giá ngưỡng
// ---------------------------------------------------------------------------
function evalHigh(values: number[], warn: number, crit: number): { level: 0 | 1 | 2; clear: boolean } {
  const levels = values.map((v) => (v >= crit ? 2 : v >= warn ? 1 : 0));
  return {
    level: Math.min(...levels) as 0 | 1 | 2,
    clear: values.every((v) => v < warn * CLEAR_RATIO),
  };
}

function evalO2(values: number[], min: number, max: number): { state: 'LOW' | 'HIGH' | null; clear: boolean } {
  const states = values.map((v) => (v < min ? 'LOW' : v > max ? 'HIGH' : 'OK'));
  const first = states[0];
  const state = first !== 'OK' && states.every((s) => s === first) ? (first as 'LOW' | 'HIGH') : null;
  return { state, clear: values.every((v) => v >= min + 0.1 && v <= max - 0.1) };
}

// Chạy tuần tự theo từng lò để tránh hai lần kiểm tra chồng nhau (simulator/ingest/watchdog).
const chains = new Map<string, Promise<void>>();

export function checkAndRaiseAlerts(boilerId: string): Promise<void> {
  const prev = chains.get(boilerId) ?? Promise.resolve();
  const next = prev
    .then(() => runCheck(boilerId))
    .catch((err) => console.error(`[alert] kiểm tra ${boilerId} lỗi:`, err instanceof Error ? err.message : err));
  chains.set(boilerId, next);
  return next;
}

async function runCheck(boilerId: string): Promise<void> {
  const db = getDb();
  const [bRes, tRes, sRes] = await Promise.all([
    db.execute({ sql: 'SELECT * FROM boilers WHERE id = ?', args: [boilerId] }),
    db.execute({ sql: 'SELECT * FROM thresholds WHERE boiler_id = ?', args: [boilerId] }),
    db.execute({
      sql: `SELECT ts, o2_pct, co_ppm, nox_ppm, so2_ppm, flue_temp_c FROM telemetry WHERE boiler_id = ? ORDER BY ts DESC LIMIT ?`,
      args: [boilerId, CONFIRM_SAMPLES],
    }),
  ]);
  const boiler = bRes.rows[0];
  if (!boiler) return;
  const ctx = await loadContext(boilerId, String(boiler.code));

  const online = Number(boiler.online) === 1;
  const routerOk = Number(boiler.router_5g_connected) === 1;
  const dtiOk = Number(boiler.dti_connected) === 1;

  // 1) Kết nối: 5G/collector mất, hoặc collector còn sống nhưng mất DTI
  if (!routerOk) {
    await raise(ctx, {
      type: 'CONNECTION_LOST',
      severity: 'CRITICAL',
      parameter: '5G / Collector',
      message: 'Mất kết nối 5G/Collector: không nhận được dữ liệu từ GL-X3000 tại hiện trường',
      valueText: `Lần cuối: ${fmtTime(String(boiler.last_seen_at ?? boiler.last_updated_at))}`,
    });
  } else {
    await clear(ctx, 'CONNECTION_LOST', '5G / Collector', 'Tự động đóng: đã nhận lại dữ liệu từ collector');
    if (!dtiOk) {
      await raise(ctx, {
        type: 'CONNECTION_LOST',
        severity: 'CRITICAL',
        parameter: 'DTI',
        message: 'Mất kết nối DTI: collector không đọc được dữ liệu Modbus từ Autoflame Mk8/EGA EVO',
        valueText: `Lần cuối có dữ liệu: ${fmtTime(String(boiler.last_updated_at))}`,
      });
    } else {
      await clear(ctx, 'CONNECTION_LOST', 'DTI', 'Tự động đóng: DTI đã kết nối lại');
    }
  }

  // 2) Lockout / mã lỗi đầu đốt (không phụ thuộc ngưỡng)
  if (Number(boiler.lockout_status) === 1) {
    await raise(ctx, {
      type: 'LOCKOUT',
      severity: 'CRITICAL',
      parameter: 'Autoflame Mk8',
      message: `Đầu đốt Mk8 đang LOCKOUT${boiler.lockout_reason ? `: ${String(boiler.lockout_reason)}` : ''}`,
      valueText: `Mã lỗi ${String(boiler.error_code)}`,
    });
  } else {
    await clear(ctx, 'LOCKOUT', 'Autoflame Mk8', 'Tự động đóng: đầu đốt đã thoát lockout');
  }
  const errCode = String(boiler.error_code ?? '').trim();
  if (Number(boiler.lockout_status) !== 1 && errCode !== '' && errCode !== '00' && errCode !== '0') {
    await raise(ctx, {
      type: 'BURNER_FAULT',
      severity: 'WARNING',
      parameter: 'Autoflame Mk8',
      message: `Mk8 báo mã lỗi ${errCode}`,
      valueText: `Mã lỗi ${errCode}`,
    });
  } else {
    await clear(ctx, 'BURNER_FAULT', 'Autoflame Mk8', 'Tự động đóng: mã lỗi đã về 00');
  }

  const th = tRes.rows[0];
  const samples = sRes.rows;
  // 3) Ngưỡng khí thải: chỉ đánh giá khi dữ liệu đang chảy về và đủ số mẫu xác nhận
  if (th && online && routerOk && dtiOk && samples.length >= CONFIRM_SAMPLES) {
    const col = (name: string) => samples.map((r) => Number(r[name]));
    const latest = (name: string) => Number(samples[0][name]);

    const o2 = evalO2(col('o2_pct'), Number(th.o2_min), Number(th.o2_max));
    if (o2.state) {
      await raise(ctx, {
        type: 'THRESHOLD',
        severity: 'WARNING',
        parameter: 'O2',
        message:
          o2.state === 'LOW'
            ? `O₂ thấp hơn ngưỡng tối thiểu ${Number(th.o2_min)}% (nguy cơ cháy không hoàn toàn, CO tăng)`
            : `O₂ cao hơn ngưỡng tối đa ${Number(th.o2_max)}% (dư khí, giảm hiệu suất)`,
        valueText: `${latest('o2_pct').toFixed(2)} %`,
      });
    } else if (o2.clear) {
      await clear(ctx, 'THRESHOLD', 'O2', 'Tự động đóng: O₂ đã trở lại dải cho phép');
    }

    const highRules: Array<{ param: string; col: string; warn: number; crit: number; unit: string; digits: number }> = [
      { param: 'CO', col: 'co_ppm', warn: Number(th.co_warn), crit: Number(th.co_crit), unit: 'ppm', digits: 1 },
      { param: 'NOx', col: 'nox_ppm', warn: Number(th.nox_warn), crit: Number(th.nox_crit), unit: 'ppm', digits: 1 },
      { param: 'SO2', col: 'so2_ppm', warn: Number(th.so2_warn), crit: Number(th.so2_crit), unit: 'ppm', digits: 1 },
      { param: 'Nhiệt độ khói', col: 'flue_temp_c', warn: Number(th.temp_warn), crit: Number(th.temp_crit), unit: '°C', digits: 1 },
    ];
    for (const rule of highRules) {
      const r = evalHigh(col(rule.col), rule.warn, rule.crit);
      if (r.level > 0) {
        const critical = r.level === 2;
        await raise(ctx, {
          type: 'THRESHOLD',
          severity: critical ? 'CRITICAL' : 'WARNING',
          parameter: rule.param,
          message: `${rule.param} vượt ngưỡng ${critical ? 'nguy hiểm' : 'cảnh báo'} ${critical ? rule.crit : rule.warn} ${rule.unit}`,
          valueText: `${latest(rule.col).toFixed(rule.digits)} ${rule.unit}`,
        });
      } else if (r.clear) {
        await clear(ctx, 'THRESHOLD', rule.param, `Tự động đóng: ${rule.param} đã trở lại mức bình thường`);
      }
    }
  }

  // 4) Giá trị đứng yên bất thường (cảm biến treo / DTI trả giá trị cũ)
  if (th && online && routerOk && dtiOk && String(boiler.firing_status) === 'FIRING') {
    await checkFlatline(ctx, boilerId, Number(th.flatline_minutes));
  }
}

async function checkFlatline(ctx: Ctx, boilerId: string, flatlineMinutes: number): Promise<void> {
  const sinceMs = Date.now() - flatlineMinutes * 60_000;
  const res = await getDb().execute({
    sql: `SELECT COUNT(*) AS c, MIN(ts) AS first_ts,
                 MIN(o2_pct) AS o2_min, MAX(o2_pct) AS o2_max,
                 MIN(co_ppm) AS co_min, MAX(co_ppm) AS co_max,
                 MIN(nox_ppm) AS nox_min, MAX(nox_ppm) AS nox_max,
                 MIN(so2_ppm) AS so2_min, MAX(so2_ppm) AS so2_max
          FROM telemetry WHERE boiler_id = ? AND ts >= ?`,
    args: [boilerId, new Date(sinceMs).toISOString()],
  });
  const r = res.rows[0];
  const count = Number(r?.c ?? 0);
  const coversWindow = r?.first_ts ? Date.parse(String(r.first_ts)) - sinceMs <= flatlineMinutes * 60_000 * 0.2 : false;
  // Cần đủ dữ liệu phủ cửa sổ; nếu chưa đủ thì không kết luận và không đóng cảnh báo cũ.
  if (count < 6 || !coversWindow) return;

  const checks: Array<{ param: string; min: number; max: number; allowZero: boolean }> = [
    { param: 'O2', min: Number(r.o2_min), max: Number(r.o2_max), allowZero: false },
    { param: 'CO', min: Number(r.co_min), max: Number(r.co_max), allowZero: true },
    { param: 'NOx', min: Number(r.nox_min), max: Number(r.nox_max), allowZero: true },
    { param: 'SO2', min: Number(r.so2_min), max: Number(r.so2_max), allowZero: true },
  ];
  for (const c of checks) {
    const flat = c.max - c.min < 1e-9;
    // Khí độc có thể đứng ở 0 ppm khi cháy tốt (độ phân giải 1 ppm) nên không coi là treo.
    const suspicious = flat && (c.param === 'O2' || c.min > 0);
    if (suspicious) {
      await raise(ctx, {
        type: 'FLATLINE',
        severity: 'WARNING',
        parameter: c.param,
        message: `Giá trị ${c.param} không đổi trong ${flatlineMinutes} phút khi đầu đốt đang chạy (nghi cảm biến treo hoặc DTI trả dữ liệu cũ)`,
        valueText: `${c.min.toFixed(2)}`,
      });
    } else if (!flat) {
      await clear(ctx, 'FLATLINE', c.param, `Tự động đóng: ${c.param} đã thay đổi trở lại`);
    }
  }
}

// ---------------------------------------------------------------------------
// Watchdog: phát hiện mất dữ liệu (không cần có bản tin mới mới chạy được) + trạng thái cell cảm biến
// ---------------------------------------------------------------------------
let watchdogTimer: NodeJS.Timeout | null = null;

export function startAlertWatchdog(): void {
  if (watchdogTimer) return;

  const tick = async () => {
    try {
      const db = getDb();
      const res = await db.execute(
        `SELECT b.id, b.online, b.router_5g_connected, b.last_updated_at, b.last_seen_at, COALESCE(t.stale_timeout_sec, 60) AS stale_sec
         FROM boilers b LEFT JOIN thresholds t ON t.boiler_id = b.id`
      );
      const now = Date.now();
      for (const b of res.rows) {
        const id = String(b.id);
        const staleMs = Number(b.stale_sec) * 1000;
        const lastData = Date.parse(String(b.last_updated_at));
        const lastSeen = Math.max(lastData || 0, Date.parse(String(b.last_seen_at ?? '')) || 0);

        if (now - lastSeen > staleMs && (Number(b.router_5g_connected) === 1 || Number(b.online) === 1)) {
          // Im lặng hoàn toàn: coi như mất 5G/collector
          await db.execute({ sql: 'UPDATE boilers SET router_5g_connected = 0, online = 0 WHERE id = ?', args: [id] });
        } else if (now - lastData > staleMs && Number(b.online) === 1) {
          // Collector còn heartbeat nhưng không có số liệu
          await db.execute({ sql: 'UPDATE boilers SET online = 0 WHERE id = ?', args: [id] });
        }
        await checkAndRaiseAlerts(id);
      }
    } catch (err) {
      console.error('[watchdog] lỗi:', err instanceof Error ? err.message : err);
    }
  };

  watchdogTimer = setInterval(tick, 15_000);
  watchdogTimer.unref();
  setTimeout(() => void tick(), 5_000).unref();

  // Trạng thái cell cảm biến: kiểm tra mỗi giờ
  void refreshSensorCells();
  setInterval(() => void refreshSensorCells(), 3600_000).unref();
}

async function refreshSensorCells(): Promise<void> {
  try {
    const db = getDb();
    const res = await db.execute(
      `SELECT c.*, b.code AS boiler_code FROM sensor_cells c JOIN boilers b ON b.id = c.boiler_id`
    );
    const now = Date.now();
    const DAY = 86_400_000;
    const ctxCache = new Map<string, Ctx>();

    for (const c of res.rows) {
      const boilerId = String(c.boiler_id);
      const installed = Date.parse(String(c.installed_at));
      const nextCal = Date.parse(String(c.next_cal_at));
      const replaceDue = Date.parse(String(c.replace_due_at));
      if (![installed, nextCal, replaceDue].every(Number.isFinite)) continue;

      let status = 'OK';
      if (replaceDue <= now) status = 'REPLACE_DUE';
      else if (nextCal < now) status = 'CAL_OVERDUE';
      else if (nextCal - now <= 30 * DAY) status = 'CAL_DUE_SOON';
      else if (replaceDue - now <= 60 * DAY) status = 'REPLACE_SOON';

      const lifespan = Math.max(1, replaceDue - installed);
      const health = Math.max(0, Math.min(100, Math.round(((replaceDue - now) / lifespan) * 100)));
      if (status !== String(c.status) || Math.abs(health - Number(c.health_pct)) >= 1) {
        await db.execute({ sql: 'UPDATE sensor_cells SET status = ?, health_pct = ? WHERE id = ?', args: [status, health, String(c.id)] });
      }

      let ctx = ctxCache.get(boilerId);
      if (!ctx) {
        ctx = await loadContext(boilerId, String(c.boiler_code));
        ctxCache.set(boilerId, ctx);
      }
      const parameter = `Cell ${String(c.gas_type)}`;
      if (status === 'CAL_OVERDUE' || status === 'REPLACE_DUE') {
        await raise(ctx, {
          type: 'MAINTENANCE',
          severity: 'WARNING',
          parameter,
          message: status === 'REPLACE_DUE' ? `Cell ${String(c.gas_type)} của EGA EVO đã đến hạn thay thế` : `Cell ${String(c.gas_type)} của EGA EVO quá hạn hiệu chuẩn`,
          valueText: status === 'REPLACE_DUE' ? `Hạn thay: ${fmtTime(String(c.replace_due_at))}` : `Hạn hiệu chuẩn: ${fmtTime(String(c.next_cal_at))}`,
        });
      } else {
        await clear(ctx, 'MAINTENANCE', parameter, 'Tự động đóng: cell đã được hiệu chuẩn/thay thế');
      }
    }
  } catch (err) {
    console.error('[watchdog] lỗi cập nhật cell cảm biến:', err instanceof Error ? err.message : err);
  }
}
