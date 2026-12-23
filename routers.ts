import type { InStatement } from '@libsql/client';
import type { Express, NextFunction, Request, Response } from 'express';
import crypto from 'node:crypto';
import { z } from 'zod';
import { getDb } from './db';
import { checkAndRaiseAlerts } from './alertEngine';
import { generateRouterKey, ROUTER_ALIVE_MS } from './collectorAuth';
import type { UserItem, UserRole } from '../src/lib/types';

interface AuthedRequest extends Request {
  user?: UserItem;
}

interface Deps {
  requireRole: (roles: UserRole[]) => (req: AuthedRequest, res: Response, next: NextFunction) => void;
  writeAudit: (actorName: string, actorRole: string, action: string, target: string, detail: string) => Promise<void>;
}

const REQUIRED_KEYS = ['o2Pct', 'coPpm', 'noxPpm', 'so2Ppm', 'flueTempC', 'efficiencyPct', 'loadPct', 'fuelServoPct', 'airServoPct'] as const;

const registerSchema = z.object({
  key: z.enum([...REQUIRED_KEYS, 'errorCode', 'lockout']),
  address: z.number().int().min(0).max(65535),
  type: z.enum(['u16', 's16', 'u32', 's32', 'f32']).default('u16'),
  scale: z.number().default(1),
  offset: z.number().default(0),
  word_order: z.enum(['big', 'little']).default('big'),
});

/** Bản đồ thanh ghi phải có đủ các kênh bắt buộc, không trùng khóa. */
const registersSchema = z
  .array(registerSchema)
  .min(1)
  .max(40)
  .superRefine((regs, ctx) => {
    const keys = regs.map((r) => r.key);
    const missing = REQUIRED_KEYS.filter((k) => !keys.includes(k));
    if (missing.length) ctx.addIssue({ code: 'custom', message: `Thiếu kênh bắt buộc: ${missing.join(', ')}` });
    const dup = keys.find((k, i) => keys.indexOf(k) !== i);
    if (dup) ctx.addIssue({ code: 'custom', message: `Kênh bị khai báo trùng: ${dup}` });
  });

const hostRe = /^[A-Za-z0-9._:-]*$/;

const createSchema = z.object({
  name: z.string().trim().min(2, 'Tên router tối thiểu 2 ký tự').max(80),
  vendor: z.string().trim().max(60).default(''),
  model: z.string().trim().max(80).default(''),
  serialNo: z.string().trim().max(60).default(''),
  boilerId: z.string().min(1).max(64).nullable().optional(),
  vpnIp: z.string().trim().max(45).default(''),
  notes: z.string().trim().max(240).default(''),
});

const patchSchema = z.object({
  name: z.string().trim().min(2).max(80).optional(),
  vendor: z.string().trim().max(60).optional(),
  model: z.string().trim().max(80).optional(),
  serialNo: z.string().trim().max(60).optional(),
  vpnIp: z.string().trim().max(45).optional(),
  notes: z.string().trim().max(240).optional(),
  enabled: z.boolean().optional(),
  boilerId: z.string().min(1).max(64).nullable().optional(),
  pollIntervalSec: z.number().int().min(5).max(300).optional(),
  modbus: z
    .object({
      host: z.string().trim().max(120).regex(hostRe, 'Địa chỉ DTI chỉ gồm chữ, số và . : - _'),
      port: z.number().int().min(1).max(65535),
      unitId: z.number().int().min(0).max(247),
      function: z.union([z.literal(3), z.literal(4)]),
    })
    .optional(),
  registers: registersSchema.nullable().optional(),
});

export function registerRouterRoutes(app: Express, { requireRole, writeAudit }: Deps): void {
  const toApi = (r: Record<string, unknown>, canSeeSecrets: boolean) => {
    const lastSeen = r.last_seen_at ? Date.parse(String(r.last_seen_at)) : NaN;
    const alive = Number.isFinite(lastSeen) && Date.now() - lastSeen <= ROUTER_ALIVE_MS;
    return {
      id: String(r.id),
      name: String(r.name),
      vendor: String(r.vendor),
      model: String(r.model),
      serialNo: String(r.serial_no),
      boilerId: r.boiler_id ? String(r.boiler_id) : null,
      boilerCode: r.boiler_code ? String(r.boiler_code) : null,
      isActive: Number(r.is_active) === 1,
      enabled: Number(r.enabled) === 1,
      hasKey: !String(r.api_key_hash).startsWith('UNSET:'),
      keyPrefix: canSeeSecrets ? String(r.key_prefix) : '',
      status: !r.last_seen_at ? 'UNKNOWN' : alive ? 'ONLINE' : 'OFFLINE',
      lastSeenAt: r.last_seen_at ? String(r.last_seen_at) : null,
      rssiDbm: r.rssi_dbm !== null && r.rssi_dbm !== undefined ? Number(r.rssi_dbm) : null,
      signalLabel: String(r.signal_label),
      collectorVersion: String(r.collector_version),
      vpnIp: canSeeSecrets ? String(r.vpn_ip) : '',
      notes: String(r.notes),
      modbus: { host: String(r.modbus_host), port: Number(r.modbus_port), unitId: Number(r.modbus_unit_id), function: Number(r.modbus_function) },
      pollIntervalSec: Number(r.poll_interval_sec),
      hasCustomRegisters: !!r.registers_json,
      registers: canSeeSecrets && r.registers_json ? (JSON.parse(String(r.registers_json)) as unknown) : null,
      configVersion: Number(r.config_version),
      updatedAt: String(r.updated_at),
    };
  };

  const loadOne = async (id: string) => {
    const res = await getDb().execute({
      sql: `SELECT r.*, b.code AS boiler_code FROM routers r LEFT JOIN boilers b ON b.id = r.boiler_id WHERE r.id = ?`,
      args: [id],
    });
    return res.rows[0] as Record<string, unknown> | undefined;
  };

  // Danh sách router (đọc công khai như danh sách thiết bị; khóa/IP VPN/bản đồ thanh ghi chỉ Admin và Vận hành thấy)
  app.get('/api/routers', async (req: AuthedRequest, res: Response) => {
    const secrets = !!req.user && (req.user.role === 'ADMIN' || req.user.role === 'OPERATOR');
    const rows = await getDb().execute(
      `SELECT r.*, b.code AS boiler_code FROM routers r LEFT JOIN boilers b ON b.id = r.boiler_id
       ORDER BY b.code IS NULL, b.code, r.is_active DESC, r.name`
    );
    res.json({ routers: rows.rows.map((r) => toApi(r as Record<string, unknown>, secrets)) });
  });

  app.post('/api/routers', requireRole(['ADMIN']), async (req: AuthedRequest, res: Response) => {
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Thông tin router không hợp lệ.' });
      return;
    }
    const d = parsed.data;
    const db = getDb();
    if (d.boilerId) {
      const b = await db.execute({ sql: 'SELECT id FROM boilers WHERE id = ?', args: [d.boilerId] });
      if (b.rows.length === 0) {
        res.status(404).json({ error: 'Không tìm thấy lò hơi để gán.' });
        return;
      }
    }
    const id = `rt-${crypto.randomUUID().slice(0, 8)}`;
    const k = generateRouterKey();
    const now = new Date().toISOString();
    const stmts: InStatement[] = [
      {
        sql: `INSERT INTO routers (id, name, vendor, model, serial_no, boiler_id, is_active, enabled, api_key_hash, key_prefix, vpn_ip, notes, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?, ?, ?, ?)`,
        args: [id, d.name, d.vendor, d.model, d.serialNo, d.boilerId ?? null, k.hash, k.prefix, d.vpnIp, d.notes, now, now],
      },
    ];
    // Lò chưa có router nào đang kết nối thì router đầu tiên được gán sẽ tự trở thành router kết nối
    if (d.boilerId) {
      stmts.push({
        sql: `UPDATE routers SET is_active = 1 WHERE id = ?
              AND NOT EXISTS (SELECT 1 FROM routers WHERE boiler_id = ? AND is_active = 1)`,
        args: [id, d.boilerId],
      });
    }
    await db.batch(stmts, 'write');
    await writeAudit(req.user!.fullName, req.user!.role, 'CREATE_ROUTER', d.name, `Thêm router ${d.vendor} ${d.model}`.trim());
    // Khóa chỉ hiển thị đúng một lần này
    res.status(201).json({ ok: true, id, apiKey: k.key });
  });

  app.patch('/api/routers/:id', requireRole(['ADMIN']), async (req: AuthedRequest, res: Response) => {
    const parsed = patchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Dữ liệu cập nhật không hợp lệ.' });
      return;
    }
    const d = parsed.data;
    const db = getDb();
    const id = req.params.id;
    const cur = await loadOne(id);
    if (!cur) {
      res.status(404).json({ error: 'Không tìm thấy router.' });
      return;
    }
    if (d.boilerId) {
      const b = await db.execute({ sql: 'SELECT id FROM boilers WHERE id = ?', args: [d.boilerId] });
      if (b.rows.length === 0) {
        res.status(404).json({ error: 'Không tìm thấy lò hơi để gán.' });
        return;
      }
    }

    const sets: string[] = [];
    const args: Array<string | number | null> = [];
    const put = (col: string, v: string | number | null) => {
      sets.push(`${col} = ?`);
      args.push(v);
    };
    if (d.name !== undefined) put('name', d.name);
    if (d.vendor !== undefined) put('vendor', d.vendor);
    if (d.model !== undefined) put('model', d.model);
    if (d.serialNo !== undefined) put('serial_no', d.serialNo);
    if (d.vpnIp !== undefined) put('vpn_ip', d.vpnIp);
    if (d.notes !== undefined) put('notes', d.notes);
    if (d.enabled !== undefined) put('enabled', d.enabled ? 1 : 0);

    // Tắt hoặc chuyển/bỏ gán lò thì router không còn là router đang kết nối của lò cũ
    const oldBoiler = cur.boiler_id ? String(cur.boiler_id) : null;
    const boilerChanged = d.boilerId !== undefined && (d.boilerId ?? null) !== oldBoiler;
    if (boilerChanged) put('boiler_id', d.boilerId ?? null);
    if (boilerChanged || d.enabled === false) put('is_active', 0);

    let configChanged = false;
    if (d.pollIntervalSec !== undefined) {
      put('poll_interval_sec', d.pollIntervalSec);
      configChanged = true;
    }
    if (d.modbus) {
      put('modbus_host', d.modbus.host);
      put('modbus_port', d.modbus.port);
      put('modbus_unit_id', d.modbus.unitId);
      put('modbus_function', d.modbus.function);
      configChanged = true;
    }
    if (d.registers !== undefined) {
      put('registers_json', d.registers ? JSON.stringify(d.registers) : null);
      configChanged = true;
    }
    if (configChanged) sets.push('config_version = config_version + 1');
    if (sets.length === 0) {
      res.json({ ok: true });
      return;
    }
    put('updated_at', new Date().toISOString());

    const stmts: InStatement[] = [{ sql: `UPDATE routers SET ${sets.join(', ')} WHERE id = ?`, args: [...args, id] }];
    const newBoiler = boilerChanged ? d.boilerId ?? null : oldBoiler;
    if (newBoiler && d.enabled !== false && (boilerChanged || d.enabled === true)) {
      stmts.push({
        sql: `UPDATE routers SET is_active = 1 WHERE id = ? AND enabled = 1
              AND NOT EXISTS (SELECT 1 FROM routers WHERE boiler_id = ? AND is_active = 1)`,
        args: [id, newBoiler],
      });
    }
    await db.batch(stmts, 'write');
    await writeAudit(req.user!.fullName, req.user!.role, 'UPDATE_ROUTER', String(cur.name), `Cập nhật: ${Object.keys(d).join(', ')}`);
    for (const b of new Set([oldBoiler, newBoiler])) if (b) void checkAndRaiseAlerts(b);
    res.json({ ok: true });
  });

  // Chọn router đang kết nối cho lò (các router khác của lò chuyển sang dự phòng)
  app.post('/api/routers/:id/activate', requireRole(['ADMIN', 'OPERATOR']), async (req: AuthedRequest, res: Response) => {
    const db = getDb();
    const id = req.params.id;
    const r = await loadOne(id);
    if (!r) {
      res.status(404).json({ error: 'Không tìm thấy router.' });
      return;
    }
    if (!r.boiler_id) {
      res.status(400).json({ error: 'Router chưa được gán cho lò hơi. Gán lò trước khi chọn kết nối.' });
      return;
    }
    if (Number(r.enabled) !== 1) {
      res.status(400).json({ error: 'Router đang bị vô hiệu hóa. Bật lại trước khi chọn kết nối.' });
      return;
    }
    const boilerId = String(r.boiler_id);
    const lastSeen = r.last_seen_at ? Date.parse(String(r.last_seen_at)) : NaN;
    const alive = Number.isFinite(lastSeen) && Date.now() - lastSeen <= ROUTER_ALIVE_MS;
    const prev = await db.execute({ sql: 'SELECT name FROM routers WHERE boiler_id = ? AND is_active = 1 AND id != ?', args: [boilerId, id] });

    await db.batch(
      [
        { sql: `UPDATE routers SET is_active = 0 WHERE boiler_id = ? AND id != ?`, args: [boilerId, id] },
        { sql: `UPDATE routers SET is_active = 1, updated_at = ? WHERE id = ?`, args: [new Date().toISOString(), id] },
        // Trạng thái liên lạc của lò chuyển theo router mới: nếu router mới chưa liên lạc thì cảnh báo mất kết nối sẽ phát
        {
          sql: `UPDATE boilers SET router_5g_connected = ?, last_seen_at = COALESCE(?, last_seen_at) WHERE id = ?`,
          args: [alive ? 1 : 0, r.last_seen_at ? String(r.last_seen_at) : null, boilerId],
        },
      ],
      'write'
    );
    await writeAudit(
      req.user!.fullName, req.user!.role, 'SWITCH_ROUTER', String(r.name),
      `Chuyển kết nối lò ${boilerId} sang router ${String(r.name)}${prev.rows[0] ? ` (thay ${String(prev.rows[0].name)})` : ''}`
    );
    void checkAndRaiseAlerts(boilerId);
    res.json({ ok: true, routerOnline: alive });
  });

  app.post('/api/routers/:id/rotate-key', requireRole(['ADMIN']), async (req: AuthedRequest, res: Response) => {
    const cur = await loadOne(req.params.id);
    if (!cur) {
      res.status(404).json({ error: 'Không tìm thấy router.' });
      return;
    }
    const k = generateRouterKey();
    await getDb().execute({
      sql: `UPDATE routers SET api_key_hash = ?, key_prefix = ?, updated_at = ? WHERE id = ?`,
      args: [k.hash, k.prefix, new Date().toISOString(), req.params.id],
    });
    await writeAudit(req.user!.fullName, req.user!.role, 'ROTATE_ROUTER_KEY', String(cur.name), 'Cấp lại khóa API (khóa cũ mất hiệu lực ngay)');
    res.json({ ok: true, apiKey: k.key });
  });

  app.delete('/api/routers/:id', requireRole(['ADMIN']), async (req: AuthedRequest, res: Response) => {
    const cur = await loadOne(req.params.id);
    if (!cur) {
      res.status(404).json({ error: 'Không tìm thấy router.' });
      return;
    }
    await getDb().execute({ sql: 'DELETE FROM routers WHERE id = ?', args: [req.params.id] });
    await writeAudit(req.user!.fullName, req.user!.role, 'DELETE_ROUTER', String(cur.name), 'Xóa router');
    if (cur.boiler_id) void checkAndRaiseAlerts(String(cur.boiler_id));
    res.json({ ok: true });
  });
}
