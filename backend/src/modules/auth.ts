import { Router, Request, Response } from 'express';
import { config } from '../config';
import { ah, input, unauthorized, AppError, badRequest } from '../core/http';
import { authenticate, signAccessToken, loadAuthContext, AuthContext } from '../core/auth';
import { hashPassword, verifyPassword, passwordPolicyError, sha256, randomToken, encryptField, decryptField } from '../core/crypto';
import { newTotpSecret, otpauthUri, verifyTotp, newRecoveryCode, normalizeRecoveryCode } from '../core/totp';
import { audit, clientIp } from '../core/audit';
import { query, queryOne, execute, nowSql } from '../db/pool';

const COOKIE = 'ilwms_rt';
const MFA_CHALLENGE_SEC = 300;
const MFA_CHALLENGE_ATTEMPTS = 5;
const MFA_SETUP_MINUTES = 15;
const RECOVERY_CODE_COUNT = 10;
const COOKIE_PATH = '/api/v1/auth';
// Verifying against a fixed hash for unknown usernames keeps response time similar.
let dummyHash: Promise<string> | null = null;

function setRefreshCookie(res: Response, token: string): void {
  res.cookie(COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.COOKIE_SECURE === 'true',
    path: COOKIE_PATH,
    maxAge: config.auth.refreshTokenTtlSec * 1000,
  });
}

export function publicUser(ctx: AuthContext, extra: Record<string, unknown> = {}) {
  return {
    id: ctx.userId,
    username: ctx.username,
    displayName: ctx.displayName,
    employeeId: ctx.employeeId,
    roles: ctx.roles,
    permissions: Array.from(ctx.permissions).sort(),
    scopes: ctx.scopes,
    ...extra,
  };
}

async function recordLogin(req: Request, username: string, userId: number | null, success: boolean, reason: string | null) {
  await execute(
    'INSERT INTO login_history (user_id, username, success, reason, ip, user_agent, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [userId, username.slice(0, 64), success ? 1 : 0, reason, clientIp(req), (req.header('user-agent') || '').slice(0, 255), nowSql()],
  );
}

/** Counts a failed sign-in step and locks the account after too many in a row. */
async function registerFailure(req: Request, user: any, reason: string) {
  const attempts = user.failed_attempts + 1;
  const lock = attempts >= config.auth.maxFailedAttempts;
  await execute('UPDATE users SET failed_attempts = ?, locked_until = ? WHERE id = ?', [
    lock ? 0 : attempts,
    lock ? nowSql(new Date(Date.now() + config.auth.lockoutMinutes * 60000)) : null,
    user.id,
  ]);
  await recordLogin(req, user.username, user.id, false, lock ? `${reason}_LOCKED` : reason);
  if (lock) await audit(req, { action: 'ACCOUNT_LOCKED', entityType: 'user', entityId: user.id, userId: user.id });
}

const isLocked = (user: any) => !!user.locked_until && new Date(`${user.locked_until}Z`) > new Date();

/**
 * Checks a second-factor code: a 6-digit code from the authenticator app, or an unused
 * recovery code. Each is consumed atomically, so the same code cannot be used twice.
 */
async function consumeSecondFactor(user: any, raw: string): Promise<'TOTP' | 'RECOVERY' | null> {
  const code = raw.replace(/\s/g, '');
  if (/^\d{6}$/.test(code)) {
    if (!user.mfa_secret_enc) return null;
    const lastStep = user.mfa_last_step === null || user.mfa_last_step === undefined ? null : Number(user.mfa_last_step);
    const step = verifyTotp(decryptField(user.mfa_secret_enc)!, code, lastStep);
    if (step === null) return null;
    const r = await execute('UPDATE users SET mfa_last_step = ? WHERE id = ? AND (mfa_last_step IS NULL OR mfa_last_step < ?)', [step, user.id, step]);
    return r.affectedRows ? 'TOTP' : null;
  }
  const norm = normalizeRecoveryCode(code);
  if (norm.length !== 10) return null;
  const row = await queryOne<any>('SELECT id FROM mfa_recovery_codes WHERE user_id = ? AND code_hash = ? AND used_at IS NULL', [user.id, sha256(norm)]);
  if (!row) return null;
  const r = await execute('UPDATE mfa_recovery_codes SET used_at = ? WHERE id = ? AND used_at IS NULL', [nowSql(), row.id]);
  return r.affectedRows ? 'RECOVERY' : null;
}

async function issueRecoveryCodes(userId: number): Promise<string[]> {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, newRecoveryCode);
  await execute('DELETE FROM mfa_recovery_codes WHERE user_id = ?', [userId]);
  for (const c of codes) {
    await execute('INSERT INTO mfa_recovery_codes (user_id, code_hash, created_at) VALUES (?, ?, ?)', [userId, sha256(normalizeRecoveryCode(c)), nowSql()]);
  }
  return codes;
}

const recoveryCodesLeft = async (userId: number) =>
  Number((await queryOne<any>('SELECT COUNT(*) AS n FROM mfa_recovery_codes WHERE user_id = ? AND used_at IS NULL', [userId]))!.n);

async function startSession(req: Request, res: Response, userId: number) {
  const refresh = randomToken();
  const expires = new Date(Date.now() + config.auth.refreshTokenTtlSec * 1000);
  const r = await execute(
    'INSERT INTO user_sessions (user_id, token_hash, ip, user_agent, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    [userId, sha256(refresh), clientIp(req), (req.header('user-agent') || '').slice(0, 255), nowSql(), nowSql(expires)],
  );
  setRefreshCookie(res, refresh);
  return { accessToken: signAccessToken(userId, r.insertId), expiresIn: config.auth.accessTokenTtlSec };
}

export const authRouter = Router();

authRouter.post(
  '/login',
  ah(async (req, res) => {
    const i = input(req.body);
    const username = i.str('username', { max: 64 });
    const password = i.str('password', { max: 128 });
    const user = await queryOne<any>('SELECT * FROM users WHERE username = ?', [username]);
    const fail = () => new AppError(401, 'INVALID_CREDENTIALS', 'Invalid username or password');

    if (!user) {
      if (!dummyHash) dummyHash = hashPassword('dummy-password-0');
      await verifyPassword(password, await dummyHash);
      await recordLogin(req, username, null, false, 'UNKNOWN_USER');
      throw fail();
    }
    if (user.status !== 'ACTIVE') {
      await recordLogin(req, username, user.id, false, 'DISABLED');
      throw fail();
    }
    if (isLocked(user)) {
      await recordLogin(req, username, user.id, false, 'LOCKED');
      throw new AppError(423, 'ACCOUNT_LOCKED', 'Account is temporarily locked after repeated failed sign-ins');
    }
    if (!(await verifyPassword(password, user.password_hash))) {
      await registerFailure(req, user, 'BAD_PASSWORD');
      throw fail();
    }
    if (user.mfa_enabled) {
      // The password was right; the session starts only after the second step.
      const token = randomToken();
      await execute('INSERT INTO mfa_challenges (user_id, token_hash, attempts, created_at, expires_at) VALUES (?, ?, 0, ?, ?)', [
        user.id, sha256(token), nowSql(), nowSql(new Date(Date.now() + MFA_CHALLENGE_SEC * 1000)),
      ]);
      res.json({ mfaRequired: true, mfaToken: token, expiresIn: MFA_CHALLENGE_SEC });
      return;
    }
    await execute('UPDATE users SET failed_attempts = 0, locked_until = NULL, last_login_at = ? WHERE id = ?', [nowSql(), user.id]);
    await recordLogin(req, username, user.id, true, null);
    const tokens = await startSession(req, res, user.id);
    const ctx = (await loadAuthContext(user.id))!;
    res.json({ ...tokens, user: publicUser(ctx, { mustChangePassword: !!user.must_change_password, mfaEnabled: false }) });
  }),
);

/** Second sign-in step: the code from the authenticator app, or a recovery code. */
authRouter.post(
  '/mfa/verify',
  ah(async (req, res) => {
    const i = input(req.body);
    const token = i.str('mfaToken', { max: 128 });
    const code = i.str('code', { max: 32 });
    const expired = () => new AppError(401, 'MFA_EXPIRED', 'This sign-in has expired. Enter your username and password again.');
    const ch = await queryOne<any>('SELECT * FROM mfa_challenges WHERE token_hash = ? AND used_at IS NULL AND expires_at > UTC_TIMESTAMP()', [sha256(token)]);
    if (!ch) throw expired();
    const user = await queryOne<any>('SELECT * FROM users WHERE id = ?', [ch.user_id]);
    if (!user || user.status !== 'ACTIVE' || !user.mfa_enabled) throw expired();
    if (isLocked(user)) {
      await recordLogin(req, user.username, user.id, false, 'LOCKED');
      throw new AppError(423, 'ACCOUNT_LOCKED', 'Account is temporarily locked after repeated failed sign-ins');
    }
    const method = await consumeSecondFactor(user, code);
    if (!method) {
      const attempts = ch.attempts + 1;
      // A challenge allows a few tries; after that the password has to be entered again.
      await execute('UPDATE mfa_challenges SET attempts = ?, used_at = ? WHERE id = ?', [attempts, attempts >= MFA_CHALLENGE_ATTEMPTS ? nowSql() : null, ch.id]);
      await registerFailure(req, user, 'BAD_MFA_CODE');
      if (attempts >= MFA_CHALLENGE_ATTEMPTS) throw expired();
      throw new AppError(401, 'INVALID_MFA_CODE', 'That code is not correct. Use the current code from your authenticator app, or a recovery code.');
    }
    const used = await execute('UPDATE mfa_challenges SET used_at = ? WHERE id = ? AND used_at IS NULL', [nowSql(), ch.id]);
    if (!used.affectedRows) throw expired();
    await execute('UPDATE users SET failed_attempts = 0, locked_until = NULL, last_login_at = ? WHERE id = ?', [nowSql(), user.id]);
    await recordLogin(req, user.username, user.id, true, method === 'RECOVERY' ? 'MFA_RECOVERY_CODE' : null);
    const left = await recoveryCodesLeft(user.id);
    if (method === 'RECOVERY') await audit(req, { action: 'MFA_RECOVERY_CODE_USED', entityType: 'user', entityId: user.id, userId: user.id, after: { recoveryCodesLeft: left } });
    const tokens = await startSession(req, res, user.id);
    const ctx = (await loadAuthContext(user.id))!;
    res.json({ ...tokens, user: publicUser(ctx, { mustChangePassword: !!user.must_change_password, mfaEnabled: true }), recoveryCodesLeft: left });
  }),
);

authRouter.post(
  '/refresh',
  ah(async (req, res) => {
    const token = req.cookies && req.cookies[COOKIE];
    if (!token) throw unauthorized('No session');
    const s = await queryOne<any>(
      'SELECT * FROM user_sessions WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > UTC_TIMESTAMP()',
      [sha256(token)],
    );
    if (!s) throw unauthorized('Session expired');
    const ctx = await loadAuthContext(s.user_id);
    if (!ctx) throw unauthorized('Account is not active');
    // Rotate the refresh token on every use.
    const next = randomToken();
    await execute('UPDATE user_sessions SET token_hash = ? WHERE id = ?', [sha256(next), s.id]);
    setRefreshCookie(res, next);
    const u = await queryOne<any>('SELECT must_change_password, mfa_enabled FROM users WHERE id = ?', [s.user_id]);
    res.json({
      accessToken: signAccessToken(s.user_id, s.id),
      expiresIn: config.auth.accessTokenTtlSec,
      user: publicUser(ctx, { mustChangePassword: !!(u && u.must_change_password), mfaEnabled: !!(u && u.mfa_enabled) }),
    });
  }),
);

authRouter.post(
  '/logout',
  ah(async (req, res) => {
    const token = req.cookies && req.cookies[COOKIE];
    if (token) await execute('UPDATE user_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL', [nowSql(), sha256(token)]);
    res.clearCookie(COOKIE, { path: COOKIE_PATH });
    res.json({ ok: true });
  }),
);

authRouter.get(
  '/me',
  authenticate,
  ah(async (req, res) => {
    const u = await queryOne<any>('SELECT must_change_password, mfa_enabled FROM users WHERE id = ?', [req.auth!.userId]);
    const orgs = await query<any>(
      req.auth!.scopes.some((s) => s.organizationId === null)
        ? 'SELECT id, code, name, currency, timezone FROM organizations ORDER BY name'
        : `SELECT DISTINCT o.id, o.code, o.name, o.currency, o.timezone FROM organizations o
             JOIN user_scope_assignments s ON s.organization_id = o.id WHERE s.user_id = ? ORDER BY o.name`,
      [req.auth!.userId],
    );
    res.json({ user: publicUser(req.auth!, { mustChangePassword: !!(u && u.must_change_password), mfaEnabled: !!(u && u.mfa_enabled) }), organizations: orgs });
  }),
);

authRouter.post(
  '/change-password',
  authenticate,
  ah(async (req, res) => {
    const i = input(req.body);
    const current = i.str('currentPassword', { max: 128 });
    const next = i.str('newPassword', { max: 128 });
    const policy = passwordPolicyError(next);
    if (policy) throw badRequest(policy);
    if (next === current) throw badRequest('New password must differ from the current one');
    const user = await queryOne<any>('SELECT password_hash FROM users WHERE id = ?', [req.auth!.userId]);
    if (!user || !(await verifyPassword(current, user.password_hash))) throw new AppError(400, 'INVALID_CREDENTIALS', 'Current password is incorrect');
    await execute('UPDATE users SET password_hash = ?, must_change_password = 0, password_changed_at = ?, updated_at = ? WHERE id = ?', [
      await hashPassword(next), nowSql(), nowSql(), req.auth!.userId,
    ]);
    // Other sessions end when the password changes; the current one stays.
    await execute('UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND id <> ? AND revoked_at IS NULL', [
      nowSql(), req.auth!.userId, req.auth!.sessionId || 0,
    ]);
    await audit(req, { action: 'PASSWORD_CHANGED', entityType: 'user', entityId: req.auth!.userId });
    res.json({ ok: true });
  }),
);

// ---------------------------------------------------------------- two-step sign-in management

const requirePassword = async (userId: number, password: string) => {
  const u = await queryOne<any>('SELECT * FROM users WHERE id = ?', [userId]);
  if (!u || !(await verifyPassword(password, u.password_hash))) throw new AppError(400, 'INVALID_CREDENTIALS', 'Current password is incorrect');
  return u;
};

authRouter.get(
  '/mfa',
  authenticate,
  ah(async (req, res) => {
    const u = await queryOne<any>('SELECT mfa_enabled, mfa_enabled_at FROM users WHERE id = ?', [req.auth!.userId]);
    res.json({ enabled: !!u.mfa_enabled, enabledAt: u.mfa_enabled_at, recoveryCodesLeft: u.mfa_enabled ? await recoveryCodesLeft(req.auth!.userId) : 0 });
  }),
);

/** Step 1 of turning it on: a new secret to put in the authenticator app. Nothing changes until step 2. */
authRouter.post(
  '/mfa/setup',
  authenticate,
  ah(async (req, res) => {
    const u = await requirePassword(req.auth!.userId, input(req.body).str('password', { max: 128 }));
    if (u.mfa_enabled) throw new AppError(409, 'CONFLICT', 'Two-step sign-in is already on. Turn it off first to move it to another phone.');
    const secret = newTotpSecret();
    await execute('UPDATE users SET mfa_pending_secret_enc = ?, mfa_pending_at = ? WHERE id = ?', [encryptField(secret), nowSql(), u.id]);
    res.json({ secret, otpauthUri: otpauthUri('ILWMS', u.username, secret), expiresInMinutes: MFA_SETUP_MINUTES });
  }),
);

/** Step 2: a code from the app proves it has the secret; recovery codes are shown once. */
authRouter.post(
  '/mfa/enable',
  authenticate,
  ah(async (req, res) => {
    const code = input(req.body).str('code', { max: 16 }).replace(/\s/g, '');
    const u = await queryOne<any>('SELECT * FROM users WHERE id = ?', [req.auth!.userId]);
    if (u.mfa_enabled) throw new AppError(409, 'CONFLICT', 'Two-step sign-in is already on');
    const fresh = u.mfa_pending_secret_enc && u.mfa_pending_at && Date.now() - new Date(`${u.mfa_pending_at}Z`).getTime() < MFA_SETUP_MINUTES * 60000;
    if (!fresh) throw badRequest('Setup has expired. Start again.');
    const secret = decryptField(u.mfa_pending_secret_enc)!;
    const step = verifyTotp(secret, code, null);
    if (step === null) throw new AppError(400, 'INVALID_MFA_CODE', 'That code is not correct. Check that the phone shows the right time and try the current code.');
    await execute(`UPDATE users SET mfa_enabled = 1, mfa_secret_enc = mfa_pending_secret_enc, mfa_pending_secret_enc = NULL, mfa_pending_at = NULL,
                     mfa_enabled_at = ?, mfa_last_step = ?, updated_at = ? WHERE id = ?`, [nowSql(), step, nowSql(), u.id]);
    const codes = await issueRecoveryCodes(u.id);
    // Other sessions were opened with the password alone; they end now.
    await execute('UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND id <> ? AND revoked_at IS NULL', [nowSql(), u.id, req.auth!.sessionId || 0]);
    await audit(req, { action: 'MFA_ENABLED', entityType: 'user', entityId: u.id });
    res.json({ ok: true, recoveryCodes: codes });
  }),
);

authRouter.post(
  '/mfa/disable',
  authenticate,
  ah(async (req, res) => {
    const i = input(req.body);
    const u = await requirePassword(req.auth!.userId, i.str('password', { max: 128 }));
    if (!u.mfa_enabled) throw new AppError(409, 'CONFLICT', 'Two-step sign-in is not on');
    if (!(await consumeSecondFactor(u, i.str('code', { max: 32 })))) throw new AppError(400, 'INVALID_MFA_CODE', 'That code is not correct');
    await execute(`UPDATE users SET mfa_enabled = 0, mfa_secret_enc = NULL, mfa_pending_secret_enc = NULL, mfa_pending_at = NULL,
                     mfa_enabled_at = NULL, mfa_last_step = NULL, updated_at = ? WHERE id = ?`, [nowSql(), u.id]);
    await execute('DELETE FROM mfa_recovery_codes WHERE user_id = ?', [u.id]);
    await audit(req, { action: 'MFA_DISABLED', entityType: 'user', entityId: u.id });
    res.json({ ok: true });
  }),
);

/** New recovery codes; the old ones stop working. */
authRouter.post(
  '/mfa/recovery-codes',
  authenticate,
  ah(async (req, res) => {
    const i = input(req.body);
    const u = await requirePassword(req.auth!.userId, i.str('password', { max: 128 }));
    if (!u.mfa_enabled) throw new AppError(409, 'CONFLICT', 'Two-step sign-in is not on');
    if (!(await consumeSecondFactor(u, i.str('code', { max: 32 })))) throw new AppError(400, 'INVALID_MFA_CODE', 'That code is not correct');
    const codes = await issueRecoveryCodes(u.id);
    await audit(req, { action: 'MFA_RECOVERY_CODES_RENEWED', entityType: 'user', entityId: u.id });
    res.json({ ok: true, recoveryCodes: codes });
  }),
);
