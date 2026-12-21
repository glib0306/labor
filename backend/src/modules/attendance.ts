import { Router, Request, Response, NextFunction } from 'express';
import { ah, input, badRequest, notFound, conflict, forbidden, unauthorized, paging, pageResult } from '../core/http';
import { requirePerm, orgOf, can, deptFilterSql, assertEmployeeInScope, assertActOnEmployee } from '../core/auth';
import { audit, recordWorkflowAction } from '../core/audit';
import { notify, usersWithPermission } from '../core/realtime';
import { sha256, randomToken } from '../core/crypto';
import { camelRows, toCamel } from '../core/crud';
import { query, queryOne, execute, nowSql, withTransaction } from '../db/pool';
import { processAttendance } from './attendanceService';
import { addDays } from '../domain/time';

const EVENT_TYPES = ['IN', 'OUT', 'BREAK_START', 'BREAK_END'] as const;
const DEVICE_TYPES = ['RFID', 'QR', 'FINGERPRINT', 'FACE', 'WEB', 'MOBILE', 'OTHER'] as const;
const PROTOCOLS = ['HTTP', 'TCP', 'USB_SERIAL', 'SDK'] as const;

export const attendanceRouter = Router();
/** Device-facing routes; mounted before user authentication. */
export const deviceRouter = Router();

interface DeviceCtx {
  id: number;
  organizationId: number;
  deviceType: string;
}

function dedupeKey(employeeId: number, type: string, eventTime: string): string {
  // Events of one type for one employee within the same minute collapse to one row (BR-005).
  return sha256(`${employeeId}|${type}|${eventTime.slice(0, 16)}`);
}

/**
 * Stores one event. Returns duplicate=true instead of failing when the same event
 * (same minute, or same device sequence) was already received (FR-ATT-013).
 */
async function storeEvent(e: {
  organizationId: number;
  employeeId: number;
  eventType: string;
  eventTime: string;
  source: string;
  deviceId: number | null;
  deviceSequence: number | null;
  latitude?: string | null;
  longitude?: string | null;
  recordedBy: number | null;
}): Promise<{ id: number | null; duplicate: boolean }> {
  try {
    const r = await execute(
      `INSERT INTO attendance_events (organization_id, employee_id, event_type, event_time, source, device_id, device_sequence, dedupe_key,
         latitude, longitude, recorded_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [e.organizationId, e.employeeId, e.eventType, e.eventTime, e.source, e.deviceId, e.deviceSequence,
        dedupeKey(e.employeeId, e.eventType, e.eventTime), e.latitude || null, e.longitude || null, e.recordedBy, nowSql()],
    );
    return { id: r.insertId, duplicate: false };
  } catch (err: any) {
    if (err && err.code === 'ER_DUP_ENTRY') return { id: null, duplicate: true };
    throw err;
  }
}

async function resolveEmployee(orgId: number, body: any): Promise<any> {
  const i = input(body);
  if (body.employeeId !== undefined) {
    const emp = await queryOne<any>('SELECT * FROM employees WHERE id = ? AND organization_id = ?', [i.int('employeeId'), orgId]);
    if (!emp) throw notFound('Employee');
    return emp;
  }
  const no = i.str('employeeNo', { max: 32 });
  const emp = await queryOne<any>('SELECT * FROM employees WHERE employee_no = ? AND organization_id = ?', [no, orgId]);
  if (!emp) throw notFound('Employee');
  return emp;
}

// ------------------------------------------------------------ device ingest (SRS 6.2, BR-017)
async function deviceAuth(req: Request, _res: Response, next: NextFunction) {
  try {
    const code = req.header('x-device-code');
    const secret = req.header('x-device-secret');
    if (!code || !secret) throw unauthorized('Device credentials required');
    const dev = await queryOne<any>("SELECT * FROM attendance_devices WHERE device_code = ? AND status = 'ACTIVE'", [code]);
    if (!dev || dev.secret_hash !== sha256(secret)) throw unauthorized('Unknown or revoked device');
    (req as any).device = { id: dev.id, organizationId: dev.organization_id, deviceType: dev.device_type } as DeviceCtx;
    next();
  } catch (err) {
    next(err);
  }
}

async function ingestFromDevice(dev: DeviceCtx, body: any) {
  const i = input(body);
  const emp = await resolveEmployee(dev.organizationId, body);
  if (['TERMINATED', 'RETIRED'].includes(emp.status)) throw forbidden('Employee is not active');
  const seq = i.optInt('sequence', { min: 0 });
  const r = await storeEvent({
    organizationId: dev.organizationId,
    employeeId: emp.id,
    eventType: i.oneOf('eventType', EVENT_TYPES),
    eventTime: i.datetime('eventTime'),
    source: dev.deviceType === 'OTHER' ? 'MANUAL' : dev.deviceType,
    deviceId: dev.id,
    deviceSequence: seq === undefined || seq === null ? null : seq,
    recordedBy: null,
  });
  return { ...r, employeeNo: emp.employee_no };
}

deviceRouter.post(
  '/device/events',
  deviceAuth,
  ah(async (req, res) => {
    const dev = (req as any).device as DeviceCtx;
    const r = await ingestFromDevice(dev, req.body);
    await execute('UPDATE attendance_devices SET last_seen_at = ?, last_sequence = GREATEST(COALESCE(last_sequence, 0), ?) WHERE id = ?', [
      nowSql(), Number(req.body.sequence) || 0, dev.id,
    ]);
    res.status(r.duplicate ? 200 : 201).json(r);
  }),
);

/** Devices that buffered events while offline upload them in one call. */
deviceRouter.post(
  '/device/events/batch',
  deviceAuth,
  ah(async (req, res) => {
    const dev = (req as any).device as DeviceCtx;
    const events = req.body && req.body.events;
    if (!Array.isArray(events) || !events.length || events.length > 5000) throw badRequest('events must be a list of 1 to 5000 items');
    const results: any[] = [];
    let maxSeq = 0;
    for (let k = 0; k < events.length; k++) {
      try {
        results.push({ index: k, ...(await ingestFromDevice(dev, events[k])) });
        maxSeq = Math.max(maxSeq, Number(events[k].sequence) || 0);
      } catch (err: any) {
        results.push({ index: k, error: err.message || 'failed' });
      }
    }
    await execute('UPDATE attendance_devices SET last_seen_at = ?, last_sequence = GREATEST(COALESCE(last_sequence, 0), ?) WHERE id = ?', [
      nowSql(), maxSeq, dev.id,
    ]);
    res.json({
      accepted: results.filter((r) => r.id).length,
      duplicates: results.filter((r) => r.duplicate).length,
      failed: results.filter((r) => r.error).length,
      results,
    });
  }),
);

deviceRouter.get('/device/ping', deviceAuth, (req, res) => {
  res.json({ ok: true, serverTime: new Date().toISOString() });
});

// ------------------------------------------------------------ user-recorded events (FR-ATT-001..003)
attendanceRouter.post(
  '/attendance/events',
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const emp = await resolveEmployee(orgId, req.body);
    const manual = can(req, 'attendance.record');
    if (manual) {
      await assertEmployeeInScope(req, orgId, emp.id);
    } else if (!(can(req, 'self.service') && req.auth!.employeeId === emp.id)) {
      throw forbidden();
    }
    if (['TERMINATED', 'RETIRED'].includes(emp.status)) throw forbidden('Employee is not active');
    // Self-service web clocking always uses the server clock; officers may enter a past time.
    const eventTime = manual && req.body.eventTime ? i.datetime('eventTime') : nowSql();
    if (eventTime > nowSql(new Date(Date.now() + 5 * 60000))) throw badRequest('eventTime cannot be in the future');
    const r = await storeEvent({
      organizationId: orgId,
      employeeId: emp.id,
      eventType: i.oneOf('eventType', EVENT_TYPES),
      eventTime,
      source: manual ? i.optOneOf('source', ['MANUAL', 'WEB', 'MOBILE'] as const) || 'MANUAL' : 'WEB',
      deviceId: null,
      deviceSequence: null,
      latitude: i.optDecimal('latitude', { scale: 6 }),
      longitude: i.optDecimal('longitude', { scale: 6 }),
      recordedBy: req.auth!.userId,
    });
    if (manual && !r.duplicate) {
      await audit(req, { action: 'MANUAL_EVENT', entityType: 'attendance_event', entityId: r.id, organizationId: orgId, after: req.body });
    }
    res.status(r.duplicate ? 200 : 201).json({ ...r, eventTime });
  }),
);

attendanceRouter.get(
  '/attendance/events',
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const employeeId = input(req.query).int('employeeId');
    await assertActOnEmployee(req, orgId, employeeId, 'attendance.read');
    const from = input(req.query).date('from');
    const to = input(req.query).optDate('to') || from;
    const rows = await query(
      `SELECT ev.id, ev.event_type, ev.event_time, ev.source, ev.device_id, d.name AS device_name, ev.device_sequence
         FROM attendance_events ev LEFT JOIN attendance_devices d ON d.id = ev.device_id
        WHERE ev.organization_id = ? AND ev.employee_id = ? AND ev.event_time >= ? AND ev.event_time < ? ORDER BY ev.event_time`,
      [orgId, employeeId, `${addDays(from, -1)} 00:00:00`, `${addDays(to, 2)} 00:00:00`],
    );
    res.json({ data: camelRows(rows) });
  }),
);

// ------------------------------------------------------------ processing and records
attendanceRouter.post(
  '/attendance/process',
  requirePerm('attendance.process'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const from = i.date('from');
    const to = i.optDate('to') || from;
    if (to < from) throw badRequest('to must be on or after from');
    if (Date.parse(to) - Date.parse(from) > 62 * 86400000) throw badRequest('Process at most 62 days at a time');
    const result = await processAttendance(orgId, from, to);
    await audit(req, { action: 'PROCESS', entityType: 'attendance', organizationId: orgId, after: { from, to, ...result } });
    res.json(result);
  }),
);

attendanceRouter.get(
  '/attendance',
  requirePerm('attendance.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const q = input(req.query);
    const from = q.date('from');
    const to = q.optDate('to') || from;
    const p = paging(req.query, 500);
    const scope = deptFilterSql(req.auth!, orgId);
    let where = `WHERE r.organization_id = ? AND r.work_date BETWEEN ? AND ?${scope.sql}`;
    const params: any[] = [orgId, from, to, ...scope.params];
    if (req.query.employeeId) { where += ' AND r.employee_id = ?'; params.push(Number(req.query.employeeId)); }
    if (req.query.departmentId) { where += ' AND e.department_id = ?'; params.push(Number(req.query.departmentId)); }
    if (req.query.status) { where += ' AND r.status = ?'; params.push(String(req.query.status)); }
    if (req.query.late === 'true') where += ' AND r.late_minutes > 0';
    const base = `FROM attendance_records r JOIN employees e ON e.id = r.employee_id LEFT JOIN departments d ON d.id = e.department_id ${where}`;
    const total = (await queryOne<any>(`SELECT COUNT(*) AS n ${base}`, params))!.n;
    const rows = await query(
      `SELECT r.*, e.employee_no, e.first_name, e.last_name, d.name AS department_name ${base}
        ORDER BY r.work_date DESC, e.last_name LIMIT ? OFFSET ?`,
      [...params, p.pageSize, p.offset],
    );
    res.json(pageResult(camelRows(rows), Number(total), p));
  }),
);

attendanceRouter.get(
  '/attendance/summary',
  requirePerm('attendance.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const q = input(req.query);
    const from = q.date('from');
    const to = q.optDate('to') || from;
    const scope = deptFilterSql(req.auth!, orgId);
    const byStatus = await query<any>(
      `SELECT r.status, COUNT(*) AS n FROM attendance_records r JOIN employees e ON e.id = r.employee_id
        WHERE r.organization_id = ? AND r.work_date BETWEEN ? AND ?${scope.sql} GROUP BY r.status`,
      [orgId, from, to, ...scope.params],
    );
    const totals = await queryOne<any>(
      `SELECT COALESCE(SUM(r.worked_minutes), 0) AS worked, COALESCE(SUM(r.overtime_minutes), 0) AS overtime,
              SUM(r.late_minutes > 0) AS late_count, SUM(r.early_leave_minutes > 0) AS early_count
         FROM attendance_records r JOIN employees e ON e.id = r.employee_id
        WHERE r.organization_id = ? AND r.work_date BETWEEN ? AND ?${scope.sql}`,
      [orgId, from, to, ...scope.params],
    );
    const byDept = await query<any>(
      `SELECT d.id, d.name, SUM(r.status = 'PRESENT') AS present, SUM(r.status = 'ABSENT') AS absent, SUM(r.late_minutes > 0) AS late,
              COALESCE(SUM(r.overtime_minutes), 0) AS overtime_minutes
         FROM attendance_records r JOIN employees e ON e.id = r.employee_id LEFT JOIN departments d ON d.id = e.department_id
        WHERE r.organization_id = ? AND r.work_date BETWEEN ? AND ?${scope.sql} GROUP BY d.id, d.name ORDER BY d.name`,
      [orgId, from, to, ...scope.params],
    );
    const status: Record<string, number> = {};
    for (const s of byStatus) status[s.status] = Number(s.n);
    res.json({
      from, to, status,
      workedHours: Number(totals.worked) / 60,
      overtimeHours: Number(totals.overtime) / 60,
      lateCount: Number(totals.late_count || 0),
      earlyCount: Number(totals.early_count || 0),
      byDepartment: byDept.map((d) => ({ id: d.id, name: d.name || '(none)', present: Number(d.present), absent: Number(d.absent), late: Number(d.late), overtimeHours: Number(d.overtime_minutes) / 60 })),
    });
  }),
);

// ------------------------------------------------------------ corrections (FR-ATT-009/010)
attendanceRouter.post(
  '/attendance/corrections',
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const employeeId = i.int('employeeId');
    const emp = await assertActOnEmployee(req, orgId, employeeId, 'attendance.correct.request');
    const c = {
      workDate: i.date('workDate'),
      eventType: i.oneOf('eventType', EVENT_TYPES),
      eventTime: i.datetime('eventTime'),
      reason: i.str('reason', { max: 500, min: 3 }),
    };
    const r = await execute(
      `INSERT INTO attendance_corrections (organization_id, employee_id, work_date, event_type, event_time, reason, status, requested_by, version, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, 1, ?)`,
      [orgId, employeeId, c.workDate, c.eventType, c.eventTime, c.reason, req.auth!.userId, nowSql()],
    );
    await audit(req, { action: 'CORRECTION_REQUEST', entityType: 'attendance_correction', entityId: r.insertId, organizationId: orgId, after: c });
    const approvers = await usersWithPermission(orgId, 'attendance.correct.approve', emp.department_id);
    await notify(approvers.filter((u) => u !== req.auth!.userId), {
      organizationId: orgId, category: 'APPROVAL', title: 'Attendance correction to review',
      body: `${emp.first_name} ${emp.last_name}: ${c.eventType} on ${c.workDate}`, link: '/attendance?tab=corrections',
    });
    res.status(201).json(toCamel((await queryOne('SELECT * FROM attendance_corrections WHERE id = ?', [r.insertId]))!));
  }),
);

attendanceRouter.get(
  '/attendance/corrections',
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const scope = deptFilterSql(req.auth!, orgId);
    let where = 'WHERE c.organization_id = ?';
    const params: any[] = [orgId];
    if (can(req, 'attendance.read') || can(req, 'attendance.correct.approve')) {
      where += scope.sql;
      params.push(...scope.params);
    } else if (req.auth!.employeeId) {
      where += ' AND c.employee_id = ?';
      params.push(req.auth!.employeeId);
    } else {
      throw forbidden();
    }
    if (req.query.status) { where += ' AND c.status = ?'; params.push(String(req.query.status)); }
    const rows = await query(
      `SELECT c.*, e.employee_no, e.first_name, e.last_name, u.display_name AS requested_by_name
         FROM attendance_corrections c JOIN employees e ON e.id = c.employee_id LEFT JOIN users u ON u.id = c.requested_by
       ${where} ORDER BY c.created_at DESC LIMIT 500`,
      params,
    );
    res.json({ data: camelRows(rows) });
  }),
);

/** Approves or rejects a correction; :id is the correction id (SRS 8.3 POST /attendance/:id/approve). */
attendanceRouter.post(
  '/attendance/:id/approve',
  requirePerm('attendance.correct.approve'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const decision = i.optOneOf('decision', ['APPROVED', 'REJECTED'] as const) || 'APPROVED';
    const comment = i.optStr('comment', { max: 500 }) || null;
    const c = await queryOne<any>('SELECT * FROM attendance_corrections WHERE id = ? AND organization_id = ?', [req.params.id, orgId]);
    if (!c) throw notFound('Attendance correction');
    await assertEmployeeInScope(req, orgId, c.employee_id);
    if (c.status !== 'PENDING') throw conflict(`Correction is already ${c.status.toLowerCase()}`);
    if (c.requested_by === req.auth!.userId) throw forbidden('You cannot approve your own correction request');
    await withTransaction(async (conn) => {
      const r = await execute(
        `UPDATE attendance_corrections SET status = ?, decided_by = ?, decided_at = ?, decision_comment = ?, version = version + 1
          WHERE id = ? AND status = 'PENDING'`,
        [decision, req.auth!.userId, nowSql(), comment, c.id],
        conn,
      );
      if (!r.affectedRows) throw conflict('Correction was already decided');
      if (decision === 'APPROVED') {
        try {
          await execute(
            `INSERT INTO attendance_events (organization_id, employee_id, event_type, event_time, source, dedupe_key, recorded_by, created_at)
             VALUES (?, ?, ?, ?, 'CORRECTION', ?, ?, ?)`,
            [orgId, c.employee_id, c.event_type, c.event_time, dedupeKey(c.employee_id, c.event_type, c.event_time), req.auth!.userId, nowSql()],
            conn,
          );
        } catch (err: any) {
          if (!(err && err.code === 'ER_DUP_ENTRY')) throw err; // the event already exists; nothing to add
        }
      }
      await recordWorkflowAction(conn, {
        organizationId: orgId, entityType: 'attendance_correction', entityId: c.id, requesterId: c.requested_by,
        approverId: req.auth!.userId, decision, comments: comment, recordVersion: c.version + 1, workflowStatus: decision,
      });
      await audit(req, { action: `CORRECTION_${decision}`, entityType: 'attendance_correction', entityId: c.id, organizationId: orgId,
        before: { status: 'PENDING' }, after: { status: decision, comment } }, conn);
    });
    if (decision === 'APPROVED') await processAttendance(orgId, c.work_date, c.work_date, [c.employee_id]);
    await notify([c.requested_by], { organizationId: orgId, category: 'APPROVAL', title: `Attendance correction ${decision.toLowerCase()}`,
      body: `${c.event_type} on ${c.work_date}${comment ? `: ${comment}` : ''}` });
    res.json(toCamel((await queryOne('SELECT * FROM attendance_corrections WHERE id = ?', [c.id]))!));
  }),
);

// ------------------------------------------------------------ devices (FR-ADM-006, SRS 6.2)
attendanceRouter.get(
  '/attendance/devices',
  requirePerm('device.manage', 'attendance.read'),
  ah(async (req, res) => {
    const rows = await query(
      `SELECT id, device_code, name, device_type, protocol, location, branch_id, status, last_seen_at, last_sequence, created_at
         FROM attendance_devices WHERE organization_id = ? ORDER BY name`,
      [orgOf(req)],
    );
    res.json({ data: camelRows(rows) });
  }),
);

attendanceRouter.post(
  '/attendance/devices',
  requirePerm('device.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const secret = randomToken(24);
    const now = nowSql();
    const r = await execute(
      `INSERT INTO attendance_devices (organization_id, device_code, name, device_type, protocol, location, branch_id, secret_hash, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`,
      [orgId, i.str('deviceCode', { max: 64, pattern: /^[A-Za-z0-9_.-]+$/ }), i.str('name', { max: 191 }), i.oneOf('deviceType', DEVICE_TYPES),
        i.optOneOf('protocol', PROTOCOLS) || 'HTTP', i.optStr('location', { max: 191 }) || null, i.optInt('branchId') || null, sha256(secret), now, now],
    );
    await audit(req, { action: 'DEVICE_REGISTER', entityType: 'attendance_device', entityId: r.insertId, organizationId: orgId, after: req.body });
    // The secret is shown once; only its hash is stored.
    res.status(201).json({ id: r.insertId, deviceSecret: secret });
  }),
);

attendanceRouter.post(
  '/attendance/devices/:id/revoke',
  requirePerm('device.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const r = await execute("UPDATE attendance_devices SET status = 'REVOKED', updated_at = ? WHERE id = ? AND organization_id = ?", [nowSql(), req.params.id, orgId]);
    if (!r.affectedRows) throw notFound('Device');
    await audit(req, { action: 'DEVICE_REVOKE', entityType: 'attendance_device', entityId: req.params.id, organizationId: orgId });
    res.json({ ok: true });
  }),
);
