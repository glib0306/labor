import http from 'http';
import WebSocket from 'ws';
import { verifyAccessToken, loadAuthContext } from './auth';
import { execute, nowSql, query, Db, getPool } from '../db/pool';

/** user id -> open sockets */
const sockets = new Map<number, Set<WebSocket>>();

/**
 * WebSocket endpoint at /ws. The client sends {"type":"auth","token":"<access token>"}
 * as its first message; tokens are not put in the URL so they stay out of access logs.
 */
export function attachRealtime(server: http.Server): WebSocket.Server {
  const wss = new WebSocket.Server({ server, path: '/ws' });
  wss.on('connection', (ws) => {
    let userId: number | null = null;
    const authTimer = setTimeout(() => ws.close(4001, 'auth timeout'), 10000);
    ws.on('message', async (raw) => {
      if (userId !== null) return; // clients only send the auth message
      try {
        const msg = JSON.parse(String(raw));
        if (msg.type !== 'auth') throw new Error('expected auth');
        const claims = verifyAccessToken(msg.token);
        const ctx = await loadAuthContext(claims.userId, claims.sessionId);
        if (!ctx) throw new Error('invalid session');
        userId = ctx.userId;
        clearTimeout(authTimer);
        if (!sockets.has(userId)) sockets.set(userId, new Set());
        sockets.get(userId)!.add(ws);
        ws.send(JSON.stringify({ type: 'ready' }));
      } catch {
        ws.close(4001, 'unauthorized');
      }
    });
    ws.on('close', () => {
      clearTimeout(authTimer);
      if (userId !== null) {
        const set = sockets.get(userId);
        if (set) {
          set.delete(ws);
          if (!set.size) sockets.delete(userId);
        }
      }
    });
  });
  return wss;
}

export function pushToUser(userId: number, payload: unknown): void {
  const set = sockets.get(userId);
  if (!set) return;
  const data = JSON.stringify(payload);
  set.forEach((ws) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(data);
  });
}

/** Stores a notification (history, FR-COM-007) and pushes it to connected sessions. */
export async function notify(
  userIds: number[],
  n: { organizationId: number | null; category: string; title: string; body?: string; link?: string },
  db: Db = getPool(),
): Promise<void> {
  const unique = Array.from(new Set(userIds.filter((x) => x)));
  for (const uid of unique) {
    const res = await execute(
      `INSERT INTO notifications (organization_id, user_id, category, title, body, link, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [n.organizationId, uid, n.category, n.title, n.body || null, n.link || null, nowSql()],
      db,
    );
    pushToUser(uid, { type: 'notification', id: res.insertId, ...n });
  }
}

/** Users holding a permission within an organization, e.g. everyone who can approve leave. */
export async function usersWithPermission(orgId: number, perm: string, departmentId?: number | null): Promise<number[]> {
  const rows = await query<{ id: number }>(
    `SELECT DISTINCT u.id FROM users u
       JOIN user_roles ur ON ur.user_id = u.id
       JOIN role_permissions rp ON rp.role_id = ur.role_id
       JOIN permissions p ON p.id = rp.permission_id AND p.code = ?
       JOIN user_scope_assignments s ON s.user_id = u.id
      WHERE u.status = 'ACTIVE'
        AND (s.organization_id IS NULL OR s.organization_id = ?)
        AND (s.department_id IS NULL OR s.department_id = ?)`,
    [perm, orgId, departmentId === undefined ? null : departmentId],
  );
  return rows.map((r) => r.id);
}
