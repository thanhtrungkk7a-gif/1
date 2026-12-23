import type { Row } from '@libsql/client';
import type { Request, Response } from 'express';
import crypto from 'node:crypto';
import { getDb } from './db';

/** Router coi là "đang sống" nếu có liên lạc trong khoảng này (heartbeat mỗi 60 s, chừa dư địa cho mạng chập chờn). */
export const ROUTER_ALIVE_MS = 150_000;

export const hashKey = (key: string): string => crypto.createHash('sha256').update(key).digest('hex');

/** Khóa hiển thị đúng một lần khi cấp; DB chỉ lưu bản băm SHA-256. */
export function generateRouterKey(): { key: string; hash: string; prefix: string } {
  const key = `rtk_${crypto.randomBytes(24).toString('base64url')}`;
  return { key, hash: hashKey(key), prefix: key.slice(0, 10) };
}

export interface RouterRow {
  id: string;
  name: string;
  boilerId: string | null;
  isActive: boolean;
  enabled: boolean;
  hasKey: boolean;
  configVersion: number;
  pollIntervalSec: number;
  modbusHost: string;
  modbusPort: number;
  modbusUnitId: number;
  modbusFunction: number;
  registersJson: string | null;
}

export function rowToRouter(r: Row): RouterRow {
  return {
    id: String(r.id),
    name: String(r.name),
    boilerId: r.boiler_id ? String(r.boiler_id) : null,
    isActive: Number(r.is_active) === 1,
    enabled: Number(r.enabled) === 1,
    hasKey: !String(r.api_key_hash).startsWith('UNSET:'),
    configVersion: Number(r.config_version),
    pollIntervalSec: Number(r.poll_interval_sec),
    modbusHost: String(r.modbus_host),
    modbusPort: Number(r.modbus_port),
    modbusUnitId: Number(r.modbus_unit_id),
    modbusFunction: Number(r.modbus_function),
    registersJson: r.registers_json ? String(r.registers_json) : null,
  };
}

export type CollectorAuth = { kind: 'router'; router: RouterRow } | { kind: 'legacy' };

/**
 * Xác thực yêu cầu từ collector bằng khóa của từng router. Khóa chung INGEST_API_KEY (cũ) vẫn dùng được
 * để các router đã triển khai không bị gián đoạn; nên chuyển dần sang khóa riêng của từng router.
 * Đã trả lỗi cho client khi trả về null.
 */
export async function authenticateCollector(req: Request, res: Response): Promise<CollectorAuth | null> {
  const header = req.headers.authorization || '';
  const presented = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!presented) {
    res.status(401).json({ error: 'Thiếu khóa API (header Authorization: Bearer ...).' });
    return null;
  }

  const found = await getDb().execute({ sql: 'SELECT * FROM routers WHERE api_key_hash = ?', args: [hashKey(presented)] });
  if (found.rows[0]) {
    const router = rowToRouter(found.rows[0]);
    if (!router.enabled) {
      res.status(403).json({ error: 'Router đã bị vô hiệu hóa trên máy chủ.' });
      return null;
    }
    return { kind: 'router', router };
  }

  const legacy = process.env.INGEST_API_KEY?.trim();
  if (legacy) {
    const a = crypto.createHash('sha256').update(presented).digest();
    const b = crypto.createHash('sha256').update(legacy).digest();
    if (crypto.timingSafeEqual(a, b)) return { kind: 'legacy' };
  }
  res.status(401).json({ error: 'Khóa API không hợp lệ. Cấp lại khóa cho router trong Thiết bị & hiệu chuẩn.' });
  return null;
}
