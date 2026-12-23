import type { InStatement } from '@libsql/client';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { getDb } from './db';
import { checkAndRaiseAlerts } from './alertEngine';
import { noteRealIngest } from './simulator';
import { authenticateCollector } from './collectorAuth';

const MAX_POINTS_PER_REQUEST = 500;
const MAX_FUTURE_SKEW_MS = 10 * 60_000;
const MAX_PAST_MS = 30 * 86_400_000;
/** Mẫu mới hơn mức này mới coi là "đang chạy trực tiếp" (mẫu cũ là dữ liệu đệm gửi bù). */
const FRESH_MS = 120_000;

const timestamp = z.string().refine((s) => Number.isFinite(Date.parse(s)), 'ts phải là thời gian ISO-8601 hợp lệ');

const pointSchema = z.object({
  // Có thể bỏ trống khi dùng khóa riêng của router: mặc định là lò được gán cho router đó
  boilerId: z.string().min(1).max(64).optional(),
  ts: timestamp.optional(),
  o2Pct: z.number().min(0).max(21),
  coPpm: z.number().min(0).max(10000),
  noxPpm: z.number().min(0).max(10000),
  so2Ppm: z.number().min(0).max(10000),
  flueTempC: z.number().min(0).max(1000),
  efficiencyPct: z.number().min(0).max(100),
  loadPct: z.number().min(0).max(100),
  fuelServoPct: z.number().min(0).max(100),
  airServoPct: z.number().min(0).max(100),
  errorCode: z.string().max(16).optional(),
  lockout: z.boolean().optional(),
  lockoutReason: z.string().max(120).optional(),
});
type Point = z.infer<typeof pointSchema>;

const heartbeatSchema = z.object({
  boilerId: z.string().min(1).max(64).optional(),
  dtiConnected: z.boolean(),
  analyserConnected: z.boolean().optional(),
  rssiDbm: z.number().min(-140).max(0).optional(),
  collectorVersion: z.string().max(40).optional(),
});

function signalLabel(rssi: number): string {
  // Ngưỡng tham khảo theo RSRP của 5G/LTE
  if (rssi >= -80) return 'Rất tốt';
  if (rssi >= -90) return 'Tốt';
  if (rssi >= -100) return 'Trung bình';
  return 'Yếu';
}

/**
 * POST /api/ingest
 * Nhận 1 điểm {…}, một mảng […], hoặc {points:[…]} (tối đa 500) — collector gửi bù khi mất 5G.
 * Ghi idempotent: gửi lại cùng (boilerId, ts) không tạo bản ghi trùng.
 *
 * Với khóa riêng của router: chỉ router ĐANG KẾT NỐI của lò mới được ghi dữ liệu (router dự phòng nhận 409),
 * và chỉ được ghi cho lò đã gán cho nó.
 */
export async function ingestHandler(req: Request, res: Response): Promise<void> {
  const auth = await authenticateCollector(req, res);
  if (!auth) return;
  const router = auth.kind === 'router' ? auth.router : null;
  const db = getDb();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  if (router) {
    if (!router.boilerId) {
      res.status(403).json({ error: 'Router chưa được gán cho lò hơi nào. Gán router trong Thiết bị & hiệu chuẩn.' });
      return;
    }
    if (!router.isActive) {
      // Vẫn ghi nhận liên lạc để giao diện thấy router dự phòng còn sống
      await db.execute({ sql: `UPDATE routers SET status = 'ONLINE', last_seen_at = ? WHERE id = ?`, args: [nowIso, router.id] });
      res.status(409).json({ error: 'Router đang ở chế độ dự phòng, không phải router đang kết nối của lò. Dữ liệu không được ghi.', standby: true });
      return;
    }
  }

  const body: unknown = req.body;
  const rawPoints: unknown[] = Array.isArray(body)
    ? body
    : body && typeof body === 'object' && Array.isArray((body as { points?: unknown }).points)
      ? (body as { points: unknown[] }).points
      : [body];
  if (rawPoints.length === 0 || rawPoints.length > MAX_POINTS_PER_REQUEST) {
    res.status(400).json({ error: `Mỗi yêu cầu phải có từ 1 đến ${MAX_POINTS_PER_REQUEST} điểm dữ liệu.` });
    return;
  }

  const valid: Array<{ p: Point; ts: string; boilerId: string }> = [];
  let firstError = '';
  for (const raw of rawPoints) {
    const parsed = pointSchema.safeParse(raw);
    if (!parsed.success) {
      firstError ||= `${parsed.error.issues[0]?.path.join('.') || 'payload'}: ${parsed.error.issues[0]?.message ?? 'không hợp lệ'}`;
      continue;
    }
    const boilerId = parsed.data.boilerId ?? router?.boilerId ?? undefined;
    if (!boilerId) {
      firstError ||= 'boilerId: bắt buộc khi dùng khóa chung INGEST_API_KEY';
      continue;
    }
    if (router && boilerId !== router.boilerId) {
      firstError ||= `boilerId ${boilerId} không thuộc router này (router được gán cho ${router.boilerId})`;
      continue;
    }
    const t = parsed.data.ts ? Date.parse(parsed.data.ts) : nowMs;
    if (t > nowMs + MAX_FUTURE_SKEW_MS || t < nowMs - MAX_PAST_MS) {
      firstError ||= 'ts nằm ngoài khoảng cho phép (kiểm tra đồng hồ của router)';
      continue;
    }
    valid.push({ p: parsed.data, ts: new Date(t).toISOString(), boilerId });
  }
  if (valid.length === 0) {
    res.status(400).json({ error: `Payload dữ liệu thiết bị không hợp lệ. ${firstError}`.trim() });
    return;
  }

  const ids = [...new Set(valid.map((v) => v.boilerId))];
  const known = await db.execute({
    sql: `SELECT id FROM boilers WHERE id IN (${ids.map(() => '?').join(',')})`,
    args: ids,
  });
  const knownIds = new Set(known.rows.map((r) => String(r.id)));
  const accepted = valid.filter((v) => knownIds.has(v.boilerId));
  if (accepted.length === 0) {
    res.status(404).json({ error: `Không tìm thấy lò hơi: ${ids.join(', ')}` });
    return;
  }

  accepted.sort((a, b) => a.ts.localeCompare(b.ts));
  const stmts: InStatement[] = accepted.map(({ p, ts, boilerId }) => ({
    sql: `INSERT OR IGNORE INTO telemetry (boiler_id, ts, o2_pct, co_ppm, nox_ppm, so2_ppm, flue_temp_c, efficiency_pct, load_pct, fuel_servo_pct, air_servo_pct)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [boilerId, ts, p.o2Pct, p.coPpm, p.noxPpm, p.so2Ppm, p.flueTempC, p.efficiencyPct, p.loadPct, p.fuelServoPct, p.airServoPct],
  }));
  const insertCount = stmts.length;

  const lastTsByBoiler = new Map<string, string>();
  for (const id of knownIds) {
    const mine = accepted.filter((v) => v.boilerId === id);
    if (mine.length === 0) continue;
    const { p, ts } = mine[mine.length - 1];
    lastTsByBoiler.set(id, ts);
    const fresh = nowMs - Date.parse(ts) <= FRESH_MS;

    // Có liên lạc từ collector => 5G/router đang sống (kể cả khi chỉ gửi bù dữ liệu cũ)
    stmts.push({ sql: `UPDATE boilers SET router_5g_connected = 1, last_seen_at = ? WHERE id = ?`, args: [nowIso, id] });
    stmts.push(
      router
        ? { sql: `UPDATE routers SET status = 'ONLINE', last_seen_at = ? WHERE id = ?`, args: [nowIso, router.id] }
        : { sql: `UPDATE routers SET status = 'ONLINE', last_seen_at = ? WHERE boiler_id = ? AND is_active = 1`, args: [nowIso, id] }
    );

    if (fresh) {
      const lockout = p.lockout === true;
      const firing = lockout ? 'LOCKOUT' : p.loadPct > 0 ? 'FIRING' : 'STANDBY';
      stmts.push({
        sql: `UPDATE boilers
              SET online = 1, dti_connected = 1, firing_status = ?, burner_load_pct = ?, fuel_servo_pct = ?, air_servo_pct = ?,
                  error_code = COALESCE(?, error_code), lockout_status = ?, lockout_reason = ?, last_updated_at = ?
              WHERE id = ? AND (last_updated_at IS NULL OR last_updated_at <= ?)`,
        args: [
          firing, p.loadPct, p.fuelServoPct, p.airServoPct,
          p.errorCode ?? null, lockout ? 1 : 0, lockout ? p.lockoutReason ?? `Mã lỗi ${p.errorCode ?? '?'}` : '',
          ts, id, ts,
        ],
      });
      stmts.push({
        sql: `UPDATE devices SET status = 'ONLINE', last_seen_at = ? WHERE boiler_id = ? AND role IN ('DTI','ANALYSER','BURNER')`,
        args: [nowIso, id],
      });
    }
  }

  const results = await db.batch(stmts, 'write');
  const inserted = results.slice(0, insertCount).reduce((sum, r) => sum + r.rowsAffected, 0);

  for (const id of lastTsByBoiler.keys()) {
    noteRealIngest(id);
    void checkAndRaiseAlerts(id);
  }

  res.status(202).json({
    ok: true,
    accepted: inserted,
    duplicates: accepted.length - inserted,
    rejected: rawPoints.length - accepted.length,
    ts: [...lastTsByBoiler.values()].sort().pop(),
  });
}

/**
 * POST /api/heartbeat — collector báo "còn sống" mỗi ~60 giây, kể cả khi KHÔNG đọc được DTI.
 * Router dự phòng (hoặc chưa gán lò) cũng gửi được để theo dõi sức khỏe, nhưng không thay đổi trạng thái của lò.
 * Phản hồi cho collector biết mình có đang là router kết nối hay không, và phiên bản cấu hình hiện hành.
 */
export async function heartbeatHandler(req: Request, res: Response): Promise<void> {
  const auth = await authenticateCollector(req, res);
  if (!auth) return;
  const router = auth.kind === 'router' ? auth.router : null;
  const parsed = heartbeatSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Payload heartbeat không hợp lệ.' });
    return;
  }
  const d = parsed.data;
  const db = getDb();
  const nowIso = new Date().toISOString();

  const boilerId = d.boilerId ?? router?.boilerId ?? null;
  if (!router && !boilerId) {
    res.status(400).json({ error: 'boilerId bắt buộc khi dùng khóa chung INGEST_API_KEY.' });
    return;
  }
  if (router && d.boilerId && router.boilerId && d.boilerId !== router.boilerId) {
    res.status(400).json({ error: `boilerId ${d.boilerId} không thuộc router này.` });
    return;
  }

  const stmts: InStatement[] = [];
  const routerWhere = router ? { clause: 'id = ?', arg: router.id } : { clause: 'boiler_id = ? AND is_active = 1', arg: boilerId! };
  stmts.push({
    sql: `UPDATE routers SET status = 'ONLINE', last_seen_at = ?,
              rssi_dbm = COALESCE(?, rssi_dbm),
              signal_label = CASE WHEN ? IS NULL THEN signal_label ELSE ? END,
              collector_version = CASE WHEN ? != '' THEN ? ELSE collector_version END
          WHERE ${routerWhere.clause}`,
    args: [
      nowIso,
      d.rssiDbm ?? null,
      d.rssiDbm ?? null,
      d.rssiDbm !== undefined ? signalLabel(d.rssiDbm) : '',
      d.collectorVersion ?? '',
      d.collectorVersion ?? '',
      routerWhere.arg,
    ],
  });

  const active = router ? router.isActive && !!router.boilerId : true;
  if (active && boilerId) {
    const exists = await db.execute({ sql: 'SELECT id FROM boilers WHERE id = ?', args: [boilerId] });
    if (exists.rows.length === 0) {
      res.status(404).json({ error: `Không tìm thấy lò hơi: ${boilerId}` });
      return;
    }
    const analyserOk = d.analyserConnected ?? d.dtiConnected;
    stmts.push(
      {
        sql: `UPDATE boilers SET router_5g_connected = 1, dti_connected = ?, last_seen_at = ?, online = CASE WHEN ? = 1 THEN online ELSE 0 END WHERE id = ?`,
        args: [d.dtiConnected ? 1 : 0, nowIso, d.dtiConnected ? 1 : 0, boilerId],
      },
      { sql: `UPDATE devices SET status = ? WHERE boiler_id = ? AND role IN ('DTI','BURNER')`, args: [d.dtiConnected ? 'ONLINE' : 'OFFLINE', boilerId] },
      { sql: `UPDATE devices SET status = ? WHERE boiler_id = ? AND role = 'ANALYSER'`, args: [analyserOk ? 'ONLINE' : 'OFFLINE', boilerId] }
    );
  }
  await db.batch(stmts, 'write');

  if (active && boilerId) {
    noteRealIngest(boilerId);
    void checkAndRaiseAlerts(boilerId);
  }
  res.json({ ok: true, serverTime: nowIso, active, configVersion: router?.configVersion ?? 0 });
}

/**
 * GET /api/collector/config — router tự lấy cấu hình đọc DTI do Admin đặt trên giao diện,
 * nên đổi/thêm router không cần sửa file trên thiết bị (chỉ cần địa chỉ máy chủ và khóa).
 */
export async function collectorConfigHandler(req: Request, res: Response): Promise<void> {
  const auth = await authenticateCollector(req, res);
  if (!auth) return;
  if (auth.kind !== 'router') {
    res.status(400).json({ error: 'Cấu hình từ xa chỉ dùng được với khóa riêng của router.' });
    return;
  }
  const r = auth.router;
  let registers: unknown = null;
  if (r.registersJson) {
    try {
      registers = JSON.parse(r.registersJson);
    } catch {
      registers = null;
    }
  }
  res.json({
    routerId: r.id,
    boilerId: r.boilerId,
    active: r.isActive && !!r.boilerId,
    configVersion: r.configVersion,
    intervalSec: r.pollIntervalSec,
    modbus: r.modbusHost
      ? { host: r.modbusHost, port: r.modbusPort, unit_id: r.modbusUnitId, function: r.modbusFunction }
      : null,
    registers,
    serverTime: new Date().toISOString(),
  });
}
