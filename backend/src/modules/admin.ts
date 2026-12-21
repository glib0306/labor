import os from 'os';
import { Router } from 'express';
import { ah, input, badRequest, notFound, conflict, forbidden, paging, pageResult } from '../core/http';
import { requirePerm, orgOf, isGlobal, can } from '../core/auth';
import { hashPassword, passwordPolicyError } from '../core/crypto';
import { audit } from '../core/audit';
import { camelRows, toCamel } from '../core/crud';
import { query, queryOne, execute, nowSql, withTransaction } from '../db/pool';
import { callEngine } from './ai';

export const adminRouter = Router();

async function userView(id: number) {
  const u = await queryOne<any>(
    `SELECT u.id, u.username, u.display_name, u.email, u.employee_id, u.status, u.failed_attempts, u.locked_until, u.must_change_password,
            u.mfa_enabled, u.mfa_enabled_at, u.last_login_at, u.created_at, e.employee_no FROM users u LEFT JOIN employees e ON e.id = u.employee_id WHERE u.id = ?`, [id]);
  if (!u) return null;
  const roles = await query<any>('SELECT r.code FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ?', [id]);
  const scopes = await query<any>(
    `SELECT s.organization_id, o.name AS organization_name, s.department_id, d.name AS department_name FROM user_scope_assignments s
       LEFT JOIN organizations o ON o.id = s.organization_id LEFT JOIN departments d ON d.id = s.department_id WHERE s.user_id = ?`, [id]);
  return { ...toCamel(u), mfaEnabled: !!u.mfa_enabled, roles: roles.map((r) => r.code), scopes: camelRows(scopes) };
}

/** A non-global admin can only manage users inside their own organizations and cannot grant global scope or system roles. */
async function assertCanManageUser(req: any, userId: number) {
  if (isGlobal(req.auth)) return;
  const orgId = orgOf(req);
  const scopes = await query<any>('SELECT organization_id FROM user_scope_assignments WHERE user_id = ?', [userId]);
  if (!scopes.length || scopes.some((s) => s.organization_id !== orgId)) throw forbidden('User belongs to another organization');
}

async function setRolesAndScopes(conn: any, req: any, userId: number, body: any) {
  if (body.roles !== undefined) {
    if (!Array.isArray(body.roles)) throw badRequest('roles must be a list of role codes');
    const roles = await query<any>(`SELECT id, code FROM roles WHERE code IN (${body.roles.map(() => '?').join(',') || 'NULL'})`, body.roles, conn);
    if (roles.length !== body.roles.length) throw badRequest('Unknown role in roles');
    if (!isGlobal(req.auth) && roles.some((r) => r.code === 'SYSTEM_ADMIN')) throw forbidden('Only system administrators can grant SYSTEM_ADMIN');
    await execute('DELETE FROM user_roles WHERE user_id = ?', [userId], conn);
    for (const r of roles) await execute('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)', [userId, r.id], conn);
  }
  if (body.scopes !== undefined) {
    if (!Array.isArray(body.scopes) || !body.scopes.length) throw badRequest('scopes must list at least one {organizationId, departmentId?}');
    await execute('DELETE FROM user_scope_assignments WHERE user_id = ?', [userId], conn);
    for (const s of body.scopes) {
      const si = input(s);
      const org = si.optInt('organizationId');
      const dept = si.optInt('departmentId');
      if (!org && !isGlobal(req.auth)) throw forbidden('Only system administrators can grant access to all organizations');
      if (org && !isGlobal(req.auth) && org !== orgOf(req)) throw forbidden('Scope outside your organization');
      if (dept) {
        const d = await queryOne('SELECT id FROM departments WHERE id = ? AND organization_id = ?', [dept, org], conn);
        if (!d) throw badRequest('departmentId does not belong to organizationId');
      }
      await execute('INSERT INTO user_scope_assignments (user_id, organization_id, department_id) VALUES (?, ?, ?)', [userId, org || null, dept || null], conn);
    }
  }
}

adminRouter.get(
  '/users',
  requirePerm('user.manage'),
  ah(async (req, res) => {
    const p = paging(req.query);
    const params: any[] = [];
    let where = 'WHERE 1 = 1';
    if (!isGlobal(req.auth!)) {
      where += ' AND u.id IN (SELECT user_id FROM user_scope_assignments WHERE organization_id = ?)';
      params.push(orgOf(req));
    }
    if (req.query.q) {
      where += ' AND (u.username LIKE ? OR u.display_name LIKE ?)';
      params.push(`%${req.query.q}%`, `%${req.query.q}%`);
    }
    const total = (await queryOne<any>(`SELECT COUNT(*) AS n FROM users u ${where}`, params))!.n;
    const rows = await query<any>(
      `SELECT u.id, u.username, u.display_name, u.email, u.status, u.locked_until, u.last_login_at, u.employee_id, u.mfa_enabled,
              (SELECT GROUP_CONCAT(r.code ORDER BY r.code) FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id) AS roles
         FROM users u ${where} ORDER BY u.username LIMIT ? OFFSET ?`,
      [...params, p.pageSize, p.offset],
    );
    res.json(pageResult(rows.map((r) => ({ ...toCamel(r), mfaEnabled: !!r.mfa_enabled, roles: r.roles ? r.roles.split(',') : [] })), Number(total), p));
  }),
);

adminRouter.get('/users/:id', requirePerm('user.manage'), ah(async (req, res) => {
  await assertCanManageUser(req, Number(req.params.id));
  const u = await userView(Number(req.params.id));
  if (!u) throw notFound('User');
  res.json(u);
}));

adminRouter.post(
  '/users',
  requirePerm('user.manage'),
  ah(async (req, res) => {
    const i = input(req.body);
    const username = i.str('username', { max: 64, min: 3, pattern: /^[A-Za-z0-9._-]+$/ });
    const password = i.str('password', { max: 128 });
    const policy = passwordPolicyError(password);
    if (policy) throw badRequest(policy);
    const employeeId = i.optInt('employeeId') || null;
    if (employeeId) {
      const emp = await queryOne<any>('SELECT organization_id FROM employees WHERE id = ?', [employeeId]);
      if (!emp) throw badRequest('employeeId does not exist');
      if (!isGlobal(req.auth!) && emp.organization_id !== orgOf(req)) throw forbidden('Employee belongs to another organization');
      const taken = await queryOne('SELECT id FROM users WHERE employee_id = ?', [employeeId]);
      if (taken) throw conflict('That employee already has a user account');
    }
    const hash = await hashPassword(password);
    const id = await withTransaction(async (conn) => {
      const now = nowSql();
      const r = await execute(
        `INSERT INTO users (username, display_name, email, password_hash, employee_id, status, must_change_password, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'ACTIVE', 1, ?, ?)`,
        [username, i.str('displayName', { max: 191 }), i.optStr('email', { max: 191 }) || null, hash, employeeId, now, now], conn);
      await setRolesAndScopes(conn, req, r.insertId, { roles: req.body.roles || [], scopes: req.body.scopes || [{ organizationId: orgOf(req) }] });
      await audit(req, { action: 'USER_CREATE', entityType: 'user', entityId: r.insertId, after: { username, roles: req.body.roles, scopes: req.body.scopes } }, conn);
      return r.insertId;
    });
    res.status(201).json(await userView(id));
  }),
);

adminRouter.put(
  '/users/:id',
  requirePerm('user.manage'),
  ah(async (req, res) => {
    const id = Number(req.params.id);
    await assertCanManageUser(req, id);
    const before = await userView(id);
    if (!before) throw notFound('User');
    if (id === req.auth!.userId && (req.body.roles !== undefined || req.body.status === 'DISABLED')) {
      throw forbidden('You cannot change your own roles or disable your own account');
    }
    if (req.body.roles !== undefined && !can(req, 'role.manage') && !can(req, 'user.manage')) throw forbidden();
    const i = input(req.body);
    await withTransaction(async (conn) => {
      const sets: Record<string, unknown> = {};
      const dn = i.optStr('displayName', { max: 191 });
      if (dn) sets.display_name = dn;
      const em = i.optStr('email', { max: 191 });
      if (em !== undefined) sets.email = em;
      const st = i.optOneOf('status', ['ACTIVE', 'DISABLED'] as const);
      if (st) sets.status = st;
      if (Object.keys(sets).length) {
        sets.updated_at = nowSql();
        const cols = Object.keys(sets);
        await execute(`UPDATE users SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => sets[c]), id], conn);
      }
      if (st === 'DISABLED') await execute('UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', [nowSql(), id], conn);
      await setRolesAndScopes(conn, req, id, { roles: req.body.roles, scopes: req.body.scopes });
    });
    const after = await userView(id);
    await audit(req, { action: req.body.roles !== undefined || req.body.scopes !== undefined ? 'PERMISSION_CHANGE' : 'USER_UPDATE', entityType: 'user', entityId: id, before, after });
    res.json(after);
  }),
);

/** Administrator account recovery (SRS 3.2): set a temporary password and unlock. */
adminRouter.post(
  '/users/:id/reset-password',
  requirePerm('user.manage'),
  ah(async (req, res) => {
    const id = Number(req.params.id);
    await assertCanManageUser(req, id);
    const pw = input(req.body).str('password', { max: 128 });
    const policy = passwordPolicyError(pw);
    if (policy) throw badRequest(policy);
    const r = await execute(
      'UPDATE users SET password_hash = ?, must_change_password = 1, failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?',
      [await hashPassword(pw), nowSql(), id]);
    if (!r.affectedRows) throw notFound('User');
    await execute('UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', [nowSql(), id]);
    await audit(req, { action: 'PASSWORD_RESET', entityType: 'user', entityId: id });
    res.json({ ok: true });
  }),
);

/**
 * Turns off two-step sign-in for a user who lost their phone and recovery codes.
 * Administrators reset other accounts only; their own goes through the normal flow.
 */
adminRouter.post(
  '/users/:id/reset-mfa',
  requirePerm('user.manage'),
  ah(async (req, res) => {
    const id = Number(req.params.id);
    if (id === req.auth!.userId) throw forbidden('Turn off your own two-step sign-in from your account menu');
    await assertCanManageUser(req, id);
    const u = await queryOne<any>('SELECT id, mfa_enabled FROM users WHERE id = ?', [id]);
    if (!u) throw notFound('User');
    if (!u.mfa_enabled) throw conflict('Two-step sign-in is not turned on for this user');
    await execute(`UPDATE users SET mfa_enabled = 0, mfa_secret_enc = NULL, mfa_pending_secret_enc = NULL, mfa_pending_at = NULL,
                     mfa_enabled_at = NULL, mfa_last_step = NULL, updated_at = ? WHERE id = ?`, [nowSql(), id]);
    await execute('DELETE FROM mfa_recovery_codes WHERE user_id = ?', [id]);
    await execute('UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', [nowSql(), id]);
    await audit(req, { action: 'MFA_RESET', entityType: 'user', entityId: id });
    res.json({ ok: true });
  }),
);

adminRouter.get('/roles', requirePerm('user.manage', 'role.manage'), ah(async (_req, res) => {
  const roles = await query<any>('SELECT * FROM roles ORDER BY name');
  const grants = await query<any>('SELECT rp.role_id, p.code FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id');
  res.json({ data: roles.map((r) => ({ ...toCamel(r), permissions: grants.filter((g) => g.role_id === r.id).map((g) => g.code).sort() })) });
}));

adminRouter.get('/permissions', requirePerm('role.manage', 'user.manage'), ah(async (_req, res) => {
  res.json({ data: camelRows(await query('SELECT * FROM permissions ORDER BY code')) });
}));

adminRouter.put(
  '/roles/:id/permissions',
  requirePerm('role.manage'),
  ah(async (req, res) => {
    const role = await queryOne<any>('SELECT * FROM roles WHERE id = ?', [req.params.id]);
    if (!role) throw notFound('Role');
    if (role.code === 'SYSTEM_ADMIN') throw forbidden('The system administrator role always has every permission');
    const codes = req.body && req.body.permissions;
    if (!Array.isArray(codes)) throw badRequest('permissions must be a list of permission codes');
    const before = (await query<any>('SELECT p.code FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id WHERE rp.role_id = ?', [role.id])).map((p) => p.code);
    await withTransaction(async (conn) => {
      const perms = codes.length ? await query<any>(`SELECT id FROM permissions WHERE code IN (${codes.map(() => '?').join(',')})`, codes, conn) : [];
      if (perms.length !== codes.length) throw badRequest('Unknown permission code');
      await execute('DELETE FROM role_permissions WHERE role_id = ?', [role.id], conn);
      for (const p of perms) await execute('INSERT INTO role_permissions (role_id, permission_id) VALUES (?, ?)', [role.id, p.id], conn);
      await audit(req, { action: 'PERMISSION_CHANGE', entityType: 'role', entityId: role.id, before, after: codes }, conn);
    });
    res.json({ ok: true });
  }),
);

// ------------------------------------------------------------ logs (FR-ADM-010/011)
adminRouter.get(
  '/audit-logs',
  requirePerm('audit.read'),
  ah(async (req, res) => {
    const p = paging(req.query, 500);
    const params: any[] = [];
    let where = 'WHERE 1 = 1';
    if (!isGlobal(req.auth!)) { where += ' AND a.organization_id = ?'; params.push(orgOf(req)); }
    for (const [key, col] of [['entityType', 'a.entity_type'], ['entityId', 'a.entity_id'], ['action', 'a.action'], ['userId', 'a.user_id']] as const) {
      if (req.query[key]) { where += ` AND ${col} = ?`; params.push(String(req.query[key])); }
    }
    if (req.query.from) { where += ' AND a.created_at >= ?'; params.push(`${req.query.from} 00:00:00`); }
    if (req.query.to) { where += ' AND a.created_at <= ?'; params.push(`${req.query.to} 23:59:59`); }
    const total = (await queryOne<any>(`SELECT COUNT(*) AS n FROM audit_logs a ${where}`, params))!.n;
    const rows = await query(
      `SELECT a.*, u.username FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id ${where} ORDER BY a.id DESC LIMIT ? OFFSET ?`,
      [...params, p.pageSize, p.offset]);
    res.json(pageResult(camelRows(rows), Number(total), p));
  }),
);

adminRouter.get(
  '/login-history',
  requirePerm('audit.read'),
  ah(async (req, res) => {
    const p = paging(req.query, 500);
    const params: any[] = [];
    let where = 'WHERE 1 = 1';
    if (req.query.success === 'false') where += ' AND success = 0';
    if (req.query.username) { where += ' AND username = ?'; params.push(String(req.query.username)); }
    const total = (await queryOne<any>(`SELECT COUNT(*) AS n FROM login_history ${where}`, params))!.n;
    const rows = await query(`SELECT * FROM login_history ${where} ORDER BY id DESC LIMIT ? OFFSET ?`, [...params, p.pageSize, p.offset]);
    res.json(pageResult(camelRows(rows), Number(total), p));
  }),
);

adminRouter.get(
  '/workflow-actions',
  requirePerm('audit.read'),
  ah(async (req, res) => {
    const rows = await query(
      `SELECT w.*, u.display_name AS approver_name, r.display_name AS requester_name FROM workflow_actions w
         LEFT JOIN users u ON u.id = w.approver_id LEFT JOIN users r ON r.id = w.requester_id
        WHERE w.organization_id = ? ORDER BY w.id DESC LIMIT 500`, [orgOf(req)]);
    res.json({ data: camelRows(rows) });
  }),
);

/** FR-ADM-013 */
adminRouter.get(
  '/system/status',
  requirePerm('system.admin'),
  ah(async (_req, res) => {
    const db = await queryOne<any>('SELECT VERSION() AS version');
    const migrations = await query<any>('SELECT version, applied_at FROM schema_migrations ORDER BY version');
    const counts = await queryOne<any>(`SELECT (SELECT COUNT(*) FROM employees) AS employees, (SELECT COUNT(*) FROM users) AS users,
      (SELECT COUNT(*) FROM attendance_events) AS attendance_events, (SELECT COUNT(*) FROM audit_logs) AS audit_logs`);
    let ai: any = null;
    try { ai = await callEngine('/health'); } catch { ai = null; }
    const lastBackup = await queryOne<any>("SELECT * FROM backup_logs WHERE operation = 'BACKUP' ORDER BY id DESC LIMIT 1");
    res.json({
      server: { node: process.version, platform: `${os.platform()} ${os.release()}`, uptimeSec: Math.round(process.uptime()),
        memoryMb: Math.round(process.memoryUsage().rss / 1048576), loadAvg: os.loadavg(), freeMemMb: Math.round(os.freemem() / 1048576) },
      database: { version: db!.version, migrations: camelRows(migrations), counts },
      aiEngine: ai ? { online: true, ...ai } : { online: false },
      lastBackup: lastBackup ? toCamel(lastBackup) : null,
    });
  }),
);

adminRouter.get('/system/backups', requirePerm('system.admin'), ah(async (_req, res) => {
  res.json({ data: camelRows(await query('SELECT * FROM backup_logs ORDER BY id DESC LIMIT 200')) });
}));
