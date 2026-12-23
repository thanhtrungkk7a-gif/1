import { createClient, type Client, type InStatement } from '@libsql/client';
import fs from 'node:fs';
import path from 'node:path';

export type DbMode = 'TURSO_REMOTE' | 'LOCAL_SQLITE';

let client: Client | null = null;
let mode: DbMode = 'LOCAL_SQLITE';

/**
 * libsql:// dùng WebSocket và có thể bị đóng khi idle trên hạ tầng free.
 * Chuyển sang https:// (HTTP) ổn định hơn cho Render. Đặt TURSO_USE_WS=true để giữ nguyên URL.
 */
function resolveRemoteUrl(raw: string): string {
  if (process.env.TURSO_USE_WS === 'true') return raw;
  return raw.replace(/^libsql:\/\//i, 'https://');
}

export function getDb(): Client {
  if (client) return client;
  const url = process.env.TURSO_DATABASE_URL?.trim();
  if (url) {
    client = createClient({
      url: resolveRemoteUrl(url),
      authToken: process.env.TURSO_AUTH_TOKEN?.trim() || undefined,
    });
    mode = 'TURSO_REMOTE';
  } else {
    const file = path.resolve(process.cwd(), 'data', 'emissions.db');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    client = createClient({ url: `file:${file}` });
    mode = 'LOCAL_SQLITE';
    if (process.env.NODE_ENV === 'production') {
      console.warn(
        '[db] CẢNH BÁO: đang dùng SQLite cục bộ trong môi trường production. ' +
          'Ổ đĩa của Render là tạm thời nên dữ liệu sẽ MẤT khi redeploy/restart. Hãy đặt TURSO_DATABASE_URL và TURSO_AUTH_TOKEN.'
      );
    }
  }
  return client;
}

export function getDbMode(): DbMode {
  getDb();
  return mode;
}

// ---------------------------------------------------------------------------
// Schema (migrations). Thêm migration mới vào CUỐI mảng, không sửa migration đã chạy.
// Mọi thời điểm lưu dạng ISO-8601 UTC (TEXT) để so sánh chuỗi trùng với so sánh thời gian.
// ---------------------------------------------------------------------------
interface Migration {
  version: number;
  name: string;
  statements: string[];
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial_schema',
    statements: [
      `CREATE TABLE users (
        id TEXT PRIMARY KEY,
        full_name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE COLLATE NOCASE,
        role TEXT NOT NULL CHECK (role IN ('ADMIN','OPERATOR','VIEWER')),
        password_hash TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        last_login_at TEXT
      )`,
      `CREATE TABLE sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX idx_sessions_user ON sessions(user_id)`,
      `CREATE INDEX idx_sessions_expires ON sessions(expires_at)`,
      `CREATE TABLE audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        actor_name TEXT NOT NULL,
        actor_role TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX idx_audit_created ON audit_logs(created_at DESC)`,

      `CREATE TABLE boilers (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        location TEXT NOT NULL DEFAULT '',
        fuel_type TEXT NOT NULL DEFAULT '',
        capacity_label TEXT NOT NULL DEFAULT '',
        ref_o2_pct REAL NOT NULL DEFAULT 3,
        online INTEGER NOT NULL DEFAULT 0,
        firing_status TEXT NOT NULL DEFAULT 'STANDBY' CHECK (firing_status IN ('FIRING','STANDBY','LOCKOUT')),
        burner_load_pct REAL NOT NULL DEFAULT 0,
        fuel_servo_pct REAL NOT NULL DEFAULT 0,
        air_servo_pct REAL NOT NULL DEFAULT 0,
        error_code TEXT NOT NULL DEFAULT '00',
        lockout_status INTEGER NOT NULL DEFAULT 0,
        lockout_reason TEXT NOT NULL DEFAULT '',
        dti_connected INTEGER NOT NULL DEFAULT 0,
        router_5g_connected INTEGER NOT NULL DEFAULT 0,
        sim_mode TEXT NOT NULL DEFAULT 'NORMAL',
        last_updated_at TEXT NOT NULL,
        last_seen_at TEXT,
        created_at TEXT NOT NULL
      )`,

      `CREATE TABLE thresholds (
        boiler_id TEXT PRIMARY KEY REFERENCES boilers(id) ON DELETE CASCADE,
        o2_min REAL NOT NULL, o2_max REAL NOT NULL,
        co_warn REAL NOT NULL, co_crit REAL NOT NULL,
        nox_warn REAL NOT NULL, nox_crit REAL NOT NULL,
        so2_warn REAL NOT NULL, so2_crit REAL NOT NULL,
        temp_warn REAL NOT NULL, temp_crit REAL NOT NULL,
        stale_timeout_sec INTEGER NOT NULL DEFAULT 60,
        flatline_minutes INTEGER NOT NULL DEFAULT 10,
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL DEFAULT 'Hệ thống'
      )`,

      // Khóa chính (boiler_id, ts) vừa là chỉ mục truy vấn, vừa chống ghi trùng khi collector gửi lại (store-and-forward).
      `CREATE TABLE telemetry (
        boiler_id TEXT NOT NULL REFERENCES boilers(id) ON DELETE CASCADE,
        ts TEXT NOT NULL,
        o2_pct REAL NOT NULL,
        co_ppm REAL NOT NULL,
        nox_ppm REAL NOT NULL,
        so2_ppm REAL NOT NULL,
        flue_temp_c REAL NOT NULL,
        efficiency_pct REAL NOT NULL,
        load_pct REAL NOT NULL,
        fuel_servo_pct REAL NOT NULL,
        air_servo_pct REAL NOT NULL,
        PRIMARY KEY (boiler_id, ts)
      ) WITHOUT ROWID`,

      `CREATE TABLE alerts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        boiler_id TEXT NOT NULL REFERENCES boilers(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        severity TEXT NOT NULL CHECK (severity IN ('INFO','WARNING','CRITICAL')),
        parameter TEXT NOT NULL,
        message TEXT NOT NULL,
        value_text TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','ACKNOWLEDGED','CLOSED')),
        created_at TEXT NOT NULL,
        acked_at TEXT,
        acked_by TEXT,
        ack_note TEXT,
        closed_at TEXT
      )`,
      `CREATE INDEX idx_alerts_status_created ON alerts(status, created_at DESC)`,
      // Tối đa một cảnh báo đang mở cho mỗi (lò, loại, thông số): chống trùng khi nhiều tiến trình kiểm tra cùng lúc.
      `CREATE UNIQUE INDEX uq_alerts_open ON alerts(boiler_id, type, parameter) WHERE status != 'CLOSED'`,

      `CREATE TABLE webhook_configs (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL CHECK (channel IN ('EMAIL','TELEGRAM','ZALO_OA')),
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0,
        endpoint_url TEXT NOT NULL DEFAULT '',
        recipient TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      )`,

      `CREATE TABLE devices (
        id TEXT PRIMARY KEY,
        boiler_id TEXT NOT NULL REFERENCES boilers(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        model TEXT NOT NULL,
        serial_no TEXT NOT NULL DEFAULT '',
        firmware TEXT NOT NULL DEFAULT '',
        ip_vpn TEXT NOT NULL DEFAULT '',
        protocol TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'UNKNOWN',
        rssi_dbm REAL,
        signal_label TEXT NOT NULL DEFAULT '',
        last_seen_at TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT ''
      )`,
      `CREATE INDEX idx_devices_boiler ON devices(boiler_id)`,

      `CREATE TABLE sensor_cells (
        id TEXT PRIMARY KEY,
        boiler_id TEXT NOT NULL REFERENCES boilers(id) ON DELETE CASCADE,
        gas_type TEXT NOT NULL,
        serial_no TEXT NOT NULL DEFAULT '',
        installed_at TEXT NOT NULL,
        calibrated_at TEXT NOT NULL,
        next_cal_at TEXT NOT NULL,
        replace_due_at TEXT NOT NULL,
        health_pct REAL NOT NULL DEFAULT 100,
        status TEXT NOT NULL DEFAULT 'OK'
      )`,

      `CREATE TABLE maintenance_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        boiler_id TEXT NOT NULL REFERENCES boilers(id) ON DELETE CASCADE,
        device_id TEXT NOT NULL,
        action_type TEXT NOT NULL CHECK (action_type IN ('CALIBRATION','CELL_REPLACE','PREVENTIVE','REPAIR')),
        performed_at TEXT NOT NULL,
        performed_by TEXT NOT NULL,
        summary TEXT NOT NULL,
        certificate_no TEXT NOT NULL DEFAULT '',
        next_due_at TEXT
      )`,
      `CREATE INDEX idx_maint_performed ON maintenance_logs(performed_at DESC)`,
    ],
  },
  {
    version: 2,
    name: 'routers_registry',
    statements: [
      // Router/collector là đối tượng quản lý được: mỗi router có khóa API riêng, gán cho một lò,
      // và mỗi lò có đúng MỘT router đang kết nối (is_active=1); các router còn lại là dự phòng.
      `CREATE TABLE routers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        vendor TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        serial_no TEXT NOT NULL DEFAULT '',
        boiler_id TEXT REFERENCES boilers(id) ON DELETE SET NULL,
        is_active INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        api_key_hash TEXT NOT NULL UNIQUE,
        key_prefix TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'UNKNOWN',
        last_seen_at TEXT,
        rssi_dbm REAL,
        signal_label TEXT NOT NULL DEFAULT '',
        collector_version TEXT NOT NULL DEFAULT '',
        vpn_ip TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        modbus_host TEXT NOT NULL DEFAULT '',
        modbus_port INTEGER NOT NULL DEFAULT 502,
        modbus_unit_id INTEGER NOT NULL DEFAULT 1,
        modbus_function INTEGER NOT NULL DEFAULT 3,
        poll_interval_sec INTEGER NOT NULL DEFAULT 20,
        registers_json TEXT,
        config_version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX idx_routers_boiler ON routers(boiler_id)`,
      // Tối đa một router đang kết nối cho mỗi lò
      `CREATE UNIQUE INDEX uq_routers_active ON routers(boiler_id) WHERE is_active = 1`,
      // Chuyển router đã seed ở bản cũ (devices.role = 'ROUTER') sang bảng mới. 'UNSET:' không thể trùng bản băm SHA-256
      // nên chưa có khóa riêng cho tới khi Admin cấp; khóa chung INGEST_API_KEY vẫn hoạt động như trước.
      `INSERT INTO routers (id, name, vendor, model, serial_no, boiler_id, is_active, enabled, api_key_hash, key_prefix,
                            status, last_seen_at, rssi_dbm, signal_label, vpn_ip, notes, created_at, updated_at)
       SELECT replace(d.id, 'dev-', 'rt-'),
              'Router ' || COALESCE((SELECT code FROM boilers WHERE id = d.boiler_id), ''),
              'GL.iNet', d.model, d.serial_no, d.boiler_id, 1, 1, 'UNSET:' || d.id, '',
              d.status, d.last_seen_at, d.rssi_dbm, d.signal_label, d.ip_vpn, d.notes, d.last_seen_at, d.last_seen_at
       FROM devices d WHERE d.role = 'ROUTER'`,
      `DELETE FROM devices WHERE role IN ('ROUTER','COLLECTOR')`,
    ],
  },
];

export async function initDatabase(): Promise<void> {
  const db = getDb();
  if (mode === 'LOCAL_SQLITE') {
    await db.execute('PRAGMA journal_mode = WAL');
    await db.execute('PRAGMA busy_timeout = 5000');
  }

  await db.execute(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL
     )`
  );
  const applied = new Set((await db.execute('SELECT version FROM schema_migrations')).rows.map((r) => Number(r.version)));

  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    const stmts: InStatement[] = [
      ...m.statements,
      { sql: 'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)', args: [m.version, m.name, new Date().toISOString()] },
    ];
    await db.batch(stmts, 'write'); // một transaction: hoặc áp dụng đủ, hoặc không gì cả
    console.log(`[db] đã áp dụng migration ${m.version}: ${m.name}`);
  }

  await seedDefaults();
  console.log(`[db] sẵn sàng (${mode === 'TURSO_REMOTE' ? 'Turso remote' : 'SQLite cục bộ'})`);
}

// ---------------------------------------------------------------------------
// Dữ liệu khởi tạo cho 1 lò hơi LH-01. Các giá trị là MẶC ĐỊNH MẪU, cần chỉnh theo giấy phép môi trường thực tế.
// ---------------------------------------------------------------------------
async function seedDefaults(): Promise<void> {
  const db = getDb();
  const now = new Date();
  const nowIso = now.toISOString();
  const addMonths = (m: number) => {
    const d = new Date(now);
    d.setMonth(d.getMonth() + m);
    return d.toISOString();
  };
  const stmts: InStatement[] = [];

  const boilerCount = Number((await db.execute('SELECT COUNT(*) AS c FROM boilers')).rows[0]?.c ?? 0);
  if (boilerCount === 0) {
    stmts.push(
      {
        sql: `INSERT INTO boilers (id, code, name, location, fuel_type, capacity_label, ref_o2_pct, last_updated_at, created_at)
              VALUES ('b-lh01', 'LH-01', 'Lò hơi số 1', 'Khu vực lò hơi', 'Chưa cấu hình', 'Chưa cấu hình', 3, ?, ?)`,
        args: [nowIso, nowIso],
      },
      {
        sql: `INSERT INTO thresholds (boiler_id, o2_min, o2_max, co_warn, co_crit, nox_warn, nox_crit, so2_warn, so2_crit,
                                      temp_warn, temp_crit, stale_timeout_sec, flatline_minutes, updated_at, updated_by)
              VALUES ('b-lh01', 2.0, 6.0, 80, 150, 100, 150, 60, 100, 205, 240, 60, 10, ?, 'Hệ thống')`,
        args: [nowIso],
      }
    );

    const devices: Array<[string, string, string, string, string]> = [
      ['dev-lh01-dti', 'DTI', 'Autoflame DTI', 'Modbus', 'Giao diện truyền dữ liệu Mk8 + EGA'],
      ['dev-lh01-ega', 'ANALYSER', 'Autoflame EGA EVO', 'Qua DTI', 'Bộ phân tích khí thải O₂/CO/NOx/SO₂'],
      ['dev-lh01-mk8', 'BURNER', 'Autoflame Mk8', 'Qua DTI', 'Bộ điều khiển đầu đốt'],
    ];
    for (const [id, role, model, protocol, notes] of devices) {
      stmts.push({
        sql: `INSERT INTO devices (id, boiler_id, role, model, serial_no, protocol, status, last_seen_at, notes)
              VALUES (?, 'b-lh01', ?, ?, 'CHƯA NHẬP', ?, 'UNKNOWN', ?, ?)`,
        args: [id, role, model, protocol, nowIso, notes],
      });
    }

    // Router mặc định (chưa có khóa riêng: Admin cấp trong Thiết bị & hiệu chuẩn)
    stmts.push({
      sql: `INSERT INTO routers (id, name, vendor, model, boiler_id, is_active, enabled, api_key_hash, status, notes, created_at, updated_at)
            VALUES ('rt-lh01-router', 'Router LH-01', 'GL.iNet', 'GL-X3000 (Spitz AX) 5G', 'b-lh01', 1, 1, 'UNSET:rt-lh01-router',
                    'UNKNOWN', 'Router 5G chạy collector tại hiện trường', ?, ?)`,
      args: [nowIso, nowIso],
    });

    for (const gas of ['O2', 'CO', 'NOx', 'SO2']) {
      stmts.push({
        sql: `INSERT INTO sensor_cells (id, boiler_id, gas_type, serial_no, installed_at, calibrated_at, next_cal_at, replace_due_at, health_pct, status)
              VALUES (?, 'b-lh01', ?, 'CHƯA NHẬP', ?, ?, ?, ?, 100, 'OK')`,
        args: [`cell-lh01-${gas.toLowerCase()}`, gas, nowIso, nowIso, addMonths(6), addMonths(24)],
      });
    }
  }

  const whCount = Number((await db.execute('SELECT COUNT(*) AS c FROM webhook_configs')).rows[0]?.c ?? 0);
  if (whCount === 0) {
    for (const [id, channel, name] of [
      ['wh-email', 'EMAIL', 'Email'],
      ['wh-telegram', 'TELEGRAM', 'Telegram Bot'],
      ['wh-zalo', 'ZALO_OA', 'Zalo OA'],
    ]) {
      stmts.push({
        sql: `INSERT INTO webhook_configs (id, channel, name, enabled, endpoint_url, recipient, updated_at) VALUES (?, ?, ?, 0, '', '', ?)`,
        args: [id, channel, name, nowIso],
      });
    }
  }

  // Tài khoản Admin chưa có mật khẩu: người dùng đầu tiên bấm "Thiết lập Admin" (hoặc dùng ADMIN_PASSCODE).
  const adminCount = Number((await db.execute(`SELECT COUNT(*) AS c FROM users WHERE role = 'ADMIN'`)).rows[0]?.c ?? 0);
  if (adminCount === 0) {
    stmts.push({
      sql: `INSERT INTO users (id, full_name, email, role, password_hash, active, created_at)
            VALUES ('u-admin', ?, ?, 'ADMIN', NULL, 1, ?)`,
      args: [process.env.SEED_ADMIN_NAME?.trim() || 'Quản trị viên', process.env.SEED_ADMIN_EMAIL?.trim().toLowerCase() || 'admin@nhamay.vn', nowIso],
    });
  }

  if (stmts.length > 0) await db.batch(stmts, 'write');
}

// ---------------------------------------------------------------------------
// Dọn dữ liệu cũ để không vượt hạn mức lưu trữ của Turso.
// ---------------------------------------------------------------------------
export function startRetentionJob(): void {
  // Tối thiểu 35 ngày để báo cáo tháng (30 ngày) luôn đủ dữ liệu.
  const days = Math.max(35, Number(process.env.TELEMETRY_RETENTION_DAYS) || 90);
  const run = async () => {
    try {
      const db = getDb();
      const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
      const t = await db.execute({ sql: 'DELETE FROM telemetry WHERE ts < ?', args: [cutoff] });
      await db.execute({ sql: 'DELETE FROM sessions WHERE expires_at < ?', args: [new Date().toISOString()] });
      if (t.rowsAffected > 0) console.log(`[retention] đã xóa ${t.rowsAffected} mẫu đo cũ hơn ${days} ngày`);
    } catch (err) {
      console.error('[retention] lỗi:', err instanceof Error ? err.message : err);
    }
  };
  setTimeout(run, 60_000).unref();
  setInterval(run, 6 * 3600_000).unref();
}
