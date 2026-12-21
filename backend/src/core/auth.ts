import { Request, Response, NextFunction, RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { query, queryOne } from '../db/pool';
import { forbidden, unauthorized, badRequest, ah } from './http';

export interface Scope {
  organizationId: number | null; // null = every organization (system administrators)
  departmentId: number | null; // null = whole organization
}

export interface AuthContext {
  userId: number;
  username: string;
  displayName: string;
  employeeId: number | null;
  permissions: Set<string>;
  roles: string[];
  scopes: Scope[];
  sessionId?: number;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

export function signAccessToken(userId: number, sessionId: number): string {
  return jwt.sign({ sub: String(userId), sid: sessionId }, config.jwtKey, {
    algorithm: 'HS256',
    expiresIn: config.auth.accessTokenTtlSec,
    issuer: 'ilwms',
  });
}

export function verifyAccessToken(token: string): { userId: number; sessionId: number } {
  const p = jwt.verify(token, config.jwtKey, { algorithms: ['HS256'], issuer: 'ilwms' }) as any;
  return { userId: Number(p.sub), sessionId: Number(p.sid) };
}

/** Loads the live user, roles, permissions and scopes; a disabled user or revoked session fails here. */
export async function loadAuthContext(userId: number, sessionId?: number): Promise<AuthContext | null> {
  const user = await queryOne<any>('SELECT id, username, display_name, employee_id, status FROM users WHERE id = ?', [userId]);
  if (!user || user.status !== 'ACTIVE') return null;
  if (sessionId !== undefined) {
    const s = await queryOne<any>(
      'SELECT id FROM user_sessions WHERE id = ? AND user_id = ? AND revoked_at IS NULL AND expires_at > UTC_TIMESTAMP()',
      [sessionId, userId],
    );
    if (!s) return null;
  }
  const perms = await query<{ code: string; role: string }>(
    `SELECT DISTINCT p.code, r.code AS role FROM user_roles ur
       JOIN roles r ON r.id = ur.role_id
       LEFT JOIN role_permissions rp ON rp.role_id = r.id
       LEFT JOIN permissions p ON p.id = rp.permission_id
      WHERE ur.user_id = ?`,
    [userId],
  );
  const scopes = await query<any>(
    'SELECT organization_id, department_id FROM user_scope_assignments WHERE user_id = ?',
    [userId],
  );
  return {
    userId: user.id,
    username: user.username,
    displayName: user.display_name,
    employeeId: user.employee_id,
    permissions: new Set(perms.map((p) => p.code).filter(Boolean)),
    roles: Array.from(new Set(perms.map((p) => p.role))),
    scopes: scopes.map((s) => ({ organizationId: s.organization_id, departmentId: s.department_id })),
  };
}

export const authenticate: RequestHandler = ah(async (req, _res, next) => {
  const header = req.headers.authorization || '';
  const m = /^Bearer (.+)$/.exec(header);
  if (!m) throw unauthorized();
  let claims;
  try {
    claims = verifyAccessToken(m[1]);
  } catch {
    throw unauthorized('Session expired or invalid');
  }
  const ctx = await loadAuthContext(claims.userId, claims.sessionId);
  if (!ctx) throw unauthorized('Session is no longer valid');
  ctx.sessionId = claims.sessionId;
  req.auth = ctx;
  next();
});

export function can(req: Request, perm: string): boolean {
  return !!req.auth && req.auth.permissions.has(perm);
}

/** Route guard: the user needs at least one of the listed permissions. */
export function requirePerm(...perms: string[]): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.auth) return next(unauthorized());
    if (!perms.some((p) => req.auth!.permissions.has(p))) return next(forbidden());
    next();
  };
}

export function isGlobal(auth: AuthContext): boolean {
  return auth.scopes.some((s) => s.organizationId === null);
}

export function canAccessOrg(auth: AuthContext, orgId: number): boolean {
  return auth.scopes.some((s) => s.organizationId === null || s.organizationId === orgId);
}

/**
 * The organization a request acts on (BR-016). Taken from the X-Org-Id header or
 * organizationId query/body field; without one, the user's only organization scope.
 */
export function orgOf(req: Request): number {
  const auth = req.auth!;
  const raw = req.header('x-org-id') || (req.query.organizationId as string) || (req.body && req.body.organizationId);
  if (raw !== undefined && raw !== null && raw !== '') {
    const id = Number(raw);
    if (!Number.isInteger(id) || id < 1) throw badRequest('organizationId must be a positive integer');
    if (!canAccessOrg(auth, id)) throw forbidden('You do not have access to this organization');
    return id;
  }
  const orgs = Array.from(new Set(auth.scopes.map((s) => s.organizationId).filter((x) => x !== null)));
  if (orgs.length === 1 && !isGlobal(auth)) return orgs[0] as number;
  throw badRequest('Select an organization (X-Org-Id header)');
}

/**
 * Department restriction inside an organization: null when the user sees the whole
 * organization, else the list of departments the user is limited to.
 */
export function deptScope(auth: AuthContext, orgId: number): number[] | null {
  const rows = auth.scopes.filter((s) => s.organizationId === null || s.organizationId === orgId);
  if (rows.some((s) => s.departmentId === null)) return null;
  return rows.map((s) => s.departmentId as number);
}

/** SQL fragment restricting an employee alias to the user's departments. */
export function deptFilterSql(auth: AuthContext, orgId: number, alias = 'e'): { sql: string; params: any[] } {
  const depts = deptScope(auth, orgId);
  if (depts === null) return { sql: '', params: [] };
  if (!depts.length) return { sql: ' AND 1 = 0', params: [] };
  return { sql: ` AND ${alias}.department_id IN (${depts.map(() => '?').join(',')})`, params: depts };
}

/** Throws unless the employee is in the org and within the user's department scope. */
export async function assertEmployeeInScope(req: Request, orgId: number, employeeId: number): Promise<any> {
  const emp = await queryOne<any>('SELECT * FROM employees WHERE id = ? AND organization_id = ?', [employeeId, orgId]);
  if (!emp) throw forbidden('Employee is not in your organization scope');
  const depts = deptScope(req.auth!, orgId);
  if (depts !== null && !depts.includes(emp.department_id)) throw forbidden('Employee is outside your department scope');
  return emp;
}

/**
 * Self-service rule: users with `fullPerm` act on anyone in scope; users with only
 * self.service act on their own employee record.
 */
export async function assertActOnEmployee(req: Request, orgId: number, employeeId: number, fullPerm: string): Promise<any> {
  if (can(req, fullPerm)) return assertEmployeeInScope(req, orgId, employeeId);
  if (can(req, 'self.service') && req.auth!.employeeId === employeeId) {
    const emp = await queryOne<any>('SELECT * FROM employees WHERE id = ? AND organization_id = ?', [employeeId, orgId]);
    if (emp) return emp;
  }
  throw forbidden();
}
