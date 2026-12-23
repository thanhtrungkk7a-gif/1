import crypto from 'node:crypto';
import type { UserRole } from '../src/lib/types';

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${hash}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  if (!storedHash || !storedHash.startsWith('scrypt:')) return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3) return false;
  const [, salt, originalHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const original = Buffer.from(originalHex, 'hex');
  if (derived.length !== original.length) return false;
  return crypto.timingSafeEqual(derived, original);
}

export function generateSessionToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function verifyEnvAdminPasscode(input: string): boolean {
  const envPass = process.env.ADMIN_PASSCODE?.trim();
  if (!envPass) return false;
  const a = Buffer.from(input);
  const b = Buffer.from(envPass);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function roleAllows(userRole: UserRole, required: UserRole[]): boolean {
  return required.includes(userRole);
}

/**
 * Giới hạn đăng nhập:
 * - Tối đa 5 lần đăng nhập thất bại.
 * - Khóa đăng nhập trong cửa sổ 15 phút.
 * - Đếm riêng theo từng key (IP hoặc tài khoản).
 */
const LOGIN_MAX_FAILURES = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

interface LoginFailureRecord {
  count: number;
  windowStart: number;
}

const loginFailures = new Map<string, LoginFailureRecord>();

export function isLoginLimited(key: string): boolean {
  const record = loginFailures.get(key);

  if (!record) return false;

  const now = Date.now();

  // Hết thời gian giới hạn: xóa bộ đếm.
  if (now - record.windowStart >= LOGIN_WINDOW_MS) {
    loginFailures.delete(key);
    return false;
  }

  return record.count >= LOGIN_MAX_FAILURES;
}

export function recordLoginFailure(key: string): void {
  const now = Date.now();
  const record = loginFailures.get(key);

  if (!record || now - record.windowStart >= LOGIN_WINDOW_MS) {
    loginFailures.set(key, {
      count: 1,
      windowStart: now,
    });
    return;
  }

  record.count += 1;
}

export function clearLoginFailures(key: string): void {
  loginFailures.delete(key);
}
