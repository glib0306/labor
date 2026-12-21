import { Request } from 'express';
import { execute, nowSql, Db, getPool } from '../db/pool';

const REDACT = new Set(['password', 'password_hash', 'national_id', 'national_id_enc', 'secret', 'secret_hash', 'token']);

function redact(obj: unknown): unknown {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(redact);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    out[k] = REDACT.has(k) ? (v === null || v === undefined ? v : '[REDACTED]') : redact(v);
  }
  return out;
}

export function clientIp(req?: Request): string | null {
  if (!req) return null;
  return (req.ip || (req.socket && req.socket.remoteAddress) || '').slice(0, 64) || null;
}

/**
 * Writes an audit record (SRS 10.3). Pass the transaction connection when the change
 * runs in a transaction, so the audit row commits or rolls back with it.
 */
export async function audit(
  req: Request | undefined,
  entry: {
    action: string;
    entityType: string;
    entityId?: string | number | null;
    organizationId?: number | null;
    before?: unknown;
    after?: unknown;
    userId?: number | null;
  },
  db: Db = getPool(),
): Promise<void> {
  await execute(
    `INSERT INTO audit_logs (organization_id, user_id, action, entity_type, entity_id, before_data, after_data, ip, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      entry.organizationId === undefined ? null : entry.organizationId,
      entry.userId !== undefined ? entry.userId : req && req.auth ? req.auth.userId : null,
      entry.action,
      entry.entityType,
      entry.entityId === undefined || entry.entityId === null ? null : String(entry.entityId),
      entry.before === undefined ? null : JSON.stringify(redact(entry.before)),
      entry.after === undefined ? null : JSON.stringify(redact(entry.after)),
      clientIp(req),
      nowSql(),
    ],
    db,
  );
}

/** Records an approval decision (SRS 4.15, BR-013). */
export async function recordWorkflowAction(
  db: Db,
  a: {
    organizationId: number;
    entityType: string;
    entityId: number;
    requesterId: number | null;
    approverId: number;
    decision: 'APPROVED' | 'REJECTED' | 'RETURNED' | 'FINALIZED';
    comments?: string | null;
    recordVersion: number;
    workflowStatus: string;
  },
): Promise<void> {
  await execute(
    `INSERT INTO workflow_actions (organization_id, entity_type, entity_id, requester_id, approver_id, decision, comments,
       record_version, workflow_status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [a.organizationId, a.entityType, a.entityId, a.requesterId, a.approverId, a.decision, a.comments || null,
      a.recordVersion, a.workflowStatus, nowSql()],
    db,
  );
}
