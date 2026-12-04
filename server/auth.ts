import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import { decryptText, encryptText, getJwtSecret, sha256 } from './crypto.ts';
import { db, getAppSetting, setAppSetting } from './db.ts';

export interface AuthPrincipal {
  role: 'user' | 'admin';
  subjectId: string;
  label: string;
  deviceHash: string;
}

export interface AuthenticatedRequest extends Request {
  principal?: AuthPrincipal;
}

const ACCESS_TTL_SEC = 15 * 60;
const REFRESH_TTL_DAYS = 7;
const MAX_FAILED_ATTEMPTS = 5;
const LOCK_MINUTES = 15;

export const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 25,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: 'محاولات دخول كثيرة جداً. تم تقييد الطلبات مؤقتاً، حاول بعد 15 دقيقة.',
  },
});

export function logAuditEvent(params: {
  eventType: string;
  codePrefix?: string;
  label?: string;
  ipAddress?: string;
  deviceInfo?: string;
  status: 'success' | 'failed' | 'locked' | 'revoked';
  reason?: string;
}): void {
  db.prepare(
    `INSERT INTO login_audit_logs (id, event_type, code_prefix, label, ip_address, device_info, status, reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    crypto.randomUUID(),
    params.eventType,
    params.codePrefix ?? null,
    params.label ?? null,
    params.ipAddress ?? null,
    params.deviceInfo ?? null,
    params.status,
    params.reason ?? null,
    new Date().toISOString(),
  );
}

export function isAdminConfigured(): {
  hasEnvPasscode: boolean;
  hasClaimedPasscode: boolean;
  isConfigured: boolean;
} {
  const hasEnvPasscode = Boolean(process.env.ADMIN_PASSCODE?.trim());
  const hasClaimedPasscode = Boolean(getAppSetting('admin_passcode_hash'));
  return {
    hasEnvPasscode,
    hasClaimedPasscode,
    isConfigured: hasEnvPasscode || hasClaimedPasscode,
  };
}

export async function claimInitialAdminPasscode(passcode: string): Promise<boolean> {
  const state = isAdminConfigured();
  if (state.isConfigured) {
    return false;
  }
  const hash = await bcrypt.hash(passcode, 12);
  setAppSetting('admin_passcode_hash', hash);
  return true;
}

export async function verifyAdminPasscode(passcode: string): Promise<boolean> {
  const envPasscode = process.env.ADMIN_PASSCODE?.trim();
  if (envPasscode) {
    // Timing-safe comparison against configured ADMIN_PASSCODE
    const a = Buffer.from(sha256(passcode), 'hex');
    const b = Buffer.from(sha256(envPasscode), 'hex');
    return crypto.timingSafeEqual(a, b);
  }
  const claimedHash = getAppSetting('admin_passcode_hash');
  if (!claimedHash) {
    return false;
  }
  return bcrypt.compare(passcode, claimedHash);
}

function issueAccessToken(principal: AuthPrincipal): string {
  return jwt.sign(principal, getJwtSecret(), { expiresIn: ACCESS_TTL_SEC });
}

function issueAndStoreRefreshToken(principal: AuthPrincipal): string {
  const rawToken = crypto.randomBytes(40).toString('hex');
  const tokenHash = sha256(rawToken);
  const expiresAt = new Date(
    Date.now() + REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();

  db.prepare(
    `INSERT INTO refresh_tokens (id, subject_type, subject_id, token_hash, device_hash, expires_at, revoked, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
  ).run(
    crypto.randomUUID(),
    principal.role,
    principal.subjectId,
    tokenHash,
    principal.deviceHash,
    expiresAt,
    new Date().toISOString(),
  );

  return rawToken;
}

export function setRefreshCookie(res: Response, refreshToken: string): void {
  res.cookie('dv_refresh', refreshToken, {
    httpOnly: true,
    secure: true,
    sameSite: 'none',
    partitioned: true,
    maxAge: REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000,
    path: '/',
  });
}

export function clearRefreshCookie(res: Response): void {
  res.clearCookie('dv_refresh', {
    httpOnly: true,
    secure: true,
    sameSite: 'none',
    partitioned: true,
    path: '/',
  });
}

export function verifyCookieCsrf(req: Request): boolean {
  const xRequestedWith = req.headers['x-requested-with'];
  if (xRequestedWith === 'XMLHttpRequest') {
    return true;
  }
  const origin = req.headers.origin;
  const host = (req.headers['x-forwarded-host'] || req.headers.host) as
    | string
    | undefined;
  if (origin && host) {
    try {
      const originHost = new URL(origin).host;
      return originHost === host;
    } catch {
      return false;
    }
  }
  return false;
}

export function authenticateMiddleware(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): void {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'مطلوب تسجيل الدخول بكود التفعيل.' });
    return;
  }

  const token = authHeader.slice(7).trim();
  try {
    const decoded = jwt.verify(token, getJwtSecret()) as AuthPrincipal;
    if (decoded.role === 'user') {
      const codeRow = db
        .prepare(
          'SELECT id, is_active, expires_at, device_fingerprint_hash FROM activation_codes WHERE id = ?',
        )
        .get(decoded.subjectId) as
        | {
            id: string;
            is_active: number;
            expires_at: string | null;
            device_fingerprint_hash: string | null;
          }
        | undefined;

      if (!codeRow || codeRow.is_active !== 1) {
        res.status(403).json({ error: 'تم إيقاف كود التفعيل بواسطة المالك.' });
        return;
      }
      if (codeRow.expires_at && new Date(codeRow.expires_at).getTime() < Date.now()) {
        res.status(403).json({ error: 'انتهت صلاحية كود التفعيل.' });
        return;
      }
      if (
        codeRow.device_fingerprint_hash &&
        codeRow.device_fingerprint_hash !== decoded.deviceHash
      ) {
        res.status(403).json({ error: 'هذا الكود مرتبط بجهاز آخر.' });
        return;
      }
    }
    req.principal = decoded;
    next();
  } catch {
    res.status(401).json({ error: 'انتهت الجلسة، جاري إعادة التحقق...' });
  }
}

export function requireAdminMiddleware(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): void {
  if (!req.principal || req.principal.role !== 'admin') {
    res.status(403).json({ error: 'هذه الصلاحية مخصصة للمالك (الأدمن) فقط.' });
    return;
  }
  next();
}

export async function loginWithActivationCode(params: {
  rawCode: string;
  deviceFingerprint: string;
  deviceLabel: string;
  ipAddress: string;
}): Promise<
  | {
      ok: true;
      accessToken: string;
      refreshToken: string;
      user: {
        id: string;
        label: string;
        maxCredits: number;
        usedCredits: number;
        remainingCredits: number;
        expiresAt: string | null;
      };
    }
  | { ok: false; statusCode: number; error: string }
> {
  const normalizedCode = params.rawCode.trim().toUpperCase();
  if (normalizedCode.length < 8) {
    return { ok: false, statusCode: 400, error: 'صيغة كود التفعيل غير صحيحة.' };
  }
  const prefix = normalizedCode.slice(0, 6);
  const deviceHash = sha256(params.deviceFingerprint || 'unknown-device');

  const candidates = db
    .prepare('SELECT * FROM activation_codes WHERE code_prefix = ?')
    .all(prefix) as Array<{
    id: string;
    code_prefix: string;
    code_hash: string;
    label: string;
    is_active: number;
    expires_at: string | null;
    max_credits: number;
    used_credits: number;
    device_fingerprint_hash: string | null;
    failed_attempts: number;
    locked_until: string | null;
  }>;

  let matched: (typeof candidates)[0] | null = null;
  for (const row of candidates) {
    const isMatch = await bcrypt.compare(normalizedCode, row.code_hash);
    if (isMatch) {
      matched = row;
      break;
    }
  }

  if (!matched) {
    logAuditEvent({
      eventType: 'user_login',
      codePrefix: prefix,
      ipAddress: params.ipAddress,
      deviceInfo: params.deviceLabel,
      status: 'failed',
      reason: 'كود غير موجود أو خاطئ',
    });
    return { ok: false, statusCode: 401, error: 'كود التفعيل غير صحيح.' };
  }

  if (matched.locked_until && new Date(matched.locked_until).getTime() > Date.now()) {
    logAuditEvent({
      eventType: 'user_login',
      codePrefix: matched.code_prefix,
      label: matched.label,
      ipAddress: params.ipAddress,
      deviceInfo: params.deviceLabel,
      status: 'locked',
      reason: 'الكود مقفول مؤقتاً بسبب محاولات متكررة',
    });
    return {
      ok: false,
      statusCode: 423,
      error: 'تم قفل الكود مؤقتاً للحماية بعد عدة محاولات خاطئة. حاول بعد 15 دقيقة.',
    };
  }

  if (matched.is_active !== 1) {
    logAuditEvent({
      eventType: 'user_login',
      codePrefix: matched.code_prefix,
      label: matched.label,
      ipAddress: params.ipAddress,
      deviceInfo: params.deviceLabel,
      status: 'revoked',
      reason: 'الكود موقوف من الإدارة',
    });
    return { ok: false, statusCode: 403, error: 'هذا الكود تم إيقافه من قبل المالك.' };
  }

  if (matched.expires_at && new Date(matched.expires_at).getTime() < Date.now()) {
    logAuditEvent({
      eventType: 'user_login',
      codePrefix: matched.code_prefix,
      label: matched.label,
      ipAddress: params.ipAddress,
      deviceInfo: params.deviceLabel,
      status: 'failed',
      reason: 'انتهت صلاحية الكود',
    });
    return { ok: false, statusCode: 403, error: 'انتهت مدة صلاحية كود التفعيل.' };
  }

  if (
    matched.device_fingerprint_hash &&
    matched.device_fingerprint_hash !== deviceHash
  ) {
    const newAttempts = (matched.failed_attempts || 0) + 1;
    const lockedUntil =
      newAttempts >= MAX_FAILED_ATTEMPTS
        ? new Date(Date.now() + LOCK_MINUTES * 60 * 1000).toISOString()
        : null;

    db.prepare(
      'UPDATE activation_codes SET failed_attempts = ?, locked_until = ? WHERE id = ?',
    ).run(newAttempts, lockedUntil, matched.id);

    logAuditEvent({
      eventType: 'user_login',
      codePrefix: matched.code_prefix,
      label: matched.label,
      ipAddress: params.ipAddress,
      deviceInfo: params.deviceLabel,
      status: 'failed',
      reason: 'محاولة دخول من جهاز غير مصرح به',
    });
    return {
      ok: false,
      statusCode: 403,
      error:
        'هذا الكود مفعّل على جهاز آخر بالفعل. تواصل مع المالك لفك ربط الجهاز إذا بدّلت جهازك.',
    };
  }

  const now = new Date().toISOString();
  db.prepare(
    `UPDATE activation_codes
     SET device_fingerprint_hash = COALESCE(device_fingerprint_hash, ?),
         device_label = ?,
         failed_attempts = 0,
         locked_until = NULL,
         last_login_at = ?
     WHERE id = ?`,
  ).run(deviceHash, params.deviceLabel.slice(0, 120), now, matched.id);

  logAuditEvent({
    eventType: 'user_login',
    codePrefix: matched.code_prefix,
    label: matched.label,
    ipAddress: params.ipAddress,
    deviceInfo: params.deviceLabel,
    status: 'success',
  });

  const principal: AuthPrincipal = {
    role: 'user',
    subjectId: matched.id,
    label: matched.label,
    deviceHash,
  };

  return {
    ok: true,
    accessToken: issueAccessToken(principal),
    refreshToken: issueAndStoreRefreshToken(principal),
    user: {
      id: matched.id,
      label: matched.label,
      maxCredits: matched.max_credits,
      usedCredits: matched.used_credits,
      remainingCredits: Math.max(0, matched.max_credits - matched.used_credits),
      expiresAt: matched.expires_at,
    },
  };
}

export async function loginAsAdmin(params: {
  passcode: string;
  deviceFingerprint: string;
  deviceLabel: string;
  ipAddress: string;
}): Promise<
  | { ok: true; accessToken: string; refreshToken: string }
  | { ok: false; statusCode: number; error: string }
> {
  const valid = await verifyAdminPasscode(params.passcode);
  if (!valid) {
    logAuditEvent({
      eventType: 'admin_login',
      codePrefix: 'ADMIN',
      label: 'المالك',
      ipAddress: params.ipAddress,
      deviceInfo: params.deviceLabel,
      status: 'failed',
      reason: 'رمز الأدمن غير صحيح',
    });
    return { ok: false, statusCode: 401, error: 'رمز الأدمن غير صحيح.' };
  }

  const deviceHash = sha256(params.deviceFingerprint || 'admin-device');
  const principal: AuthPrincipal = {
    role: 'admin',
    subjectId: 'owner-admin',
    label: 'المالك (Admin)',
    deviceHash,
  };

  logAuditEvent({
    eventType: 'admin_login',
    codePrefix: 'ADMIN',
    label: 'المالك',
    ipAddress: params.ipAddress,
    deviceInfo: params.deviceLabel,
    status: 'success',
  });

  return {
    ok: true,
    accessToken: issueAccessToken(principal),
    refreshToken: issueAndStoreRefreshToken(principal),
  };
}

export function rotateRefreshToken(rawToken: string, deviceFingerprint: string) {
  const tokenHash = sha256(rawToken);
  const deviceHash = sha256(deviceFingerprint || 'unknown-device');
  const row = db
    .prepare('SELECT * FROM refresh_tokens WHERE token_hash = ? AND revoked = 0')
    .get(tokenHash) as
    | {
        id: string;
        subject_type: 'user' | 'admin';
        subject_id: string;
        device_hash: string;
        expires_at: string;
      }
    | undefined;

  if (!row || new Date(row.expires_at).getTime() < Date.now()) {
    return null;
  }
  if (row.device_hash !== deviceHash) {
    return null;
  }

  db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE id = ?').run(row.id);

  let label = 'المالك (Admin)';
  let userProfile = null;
  if (row.subject_type === 'user') {
    const codeRow = db
      .prepare('SELECT * FROM activation_codes WHERE id = ?')
      .get(row.subject_id) as
      | {
          id: string;
          label: string;
          is_active: number;
          expires_at: string | null;
          max_credits: number;
          used_credits: number;
        }
      | undefined;
    if (!codeRow || codeRow.is_active !== 1) return null;
    if (codeRow.expires_at && new Date(codeRow.expires_at).getTime() < Date.now()) {
      return null;
    }
    label = codeRow.label;
    userProfile = {
      id: codeRow.id,
      label: codeRow.label,
      maxCredits: codeRow.max_credits,
      usedCredits: codeRow.used_credits,
      remainingCredits: Math.max(0, codeRow.max_credits - codeRow.used_credits),
      expiresAt: codeRow.expires_at,
    };
  }

  const principal: AuthPrincipal = {
    role: row.subject_type,
    subjectId: row.subject_id,
    label,
    deviceHash: row.device_hash,
  };

  return {
    role: row.subject_type,
    accessToken: issueAccessToken(principal),
    refreshToken: issueAndStoreRefreshToken(principal),
    user: userProfile,
  };
}

export async function generateActivationCodeRecord(params: {
  label: string;
  expiryDays: number;
  maxCredits: number;
}): Promise<{
  id: string;
  plainCode: string;
  prefix: string;
  label: string;
  expiresAt: string | null;
  maxCredits: number;
}> {
  const randomPart = () =>
    crypto.randomBytes(3).toString('hex').toUpperCase();
  const plainCode = `DVA-${randomPart().slice(0, 4)}-${randomPart().slice(0, 4)}-${randomPart().slice(0, 4)}`;
  const prefix = plainCode.slice(0, 6);
  const codeHash = await bcrypt.hash(plainCode, 10);
  const id = crypto.randomUUID();
  const expiresAt =
    params.expiryDays > 0
      ? new Date(Date.now() + params.expiryDays * 24 * 60 * 60 * 1000).toISOString()
      : null;

  db.prepare(
    `INSERT INTO activation_codes (id, code_prefix, code_hash, code_encrypted, label, is_active, expires_at, max_credits, used_credits, created_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, 0, ?)`,
  ).run(
    id,
    prefix,
    codeHash,
    encryptText(plainCode),
    params.label.trim(),
    expiresAt,
    params.maxCredits,
    new Date().toISOString(),
  );

  return {
    id,
    plainCode,
    prefix,
    label: params.label.trim(),
    expiresAt,
    maxCredits: params.maxCredits,
  };
}

/**
 * Decrypt a stored activation code for the ADMIN list (v1.2.10).
 * Returns null for legacy codes created before codes were stored
 * encrypted, or when the stored value cannot be decrypted (e.g. the
 * encryption key changed) — the admin UI then falls back to the
 * masked prefix for that row.
 */
export function revealActivationCode(
  codeEncrypted: string | null | undefined,
): string | null {
  if (!codeEncrypted) return null;
  try {
    return decryptText(codeEncrypted);
  } catch {
    return null;
  }
}
