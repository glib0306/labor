import { Router } from 'express';
import { ah, input, forbidden } from '../core/http';
import { orgOf, requirePerm, can, deptFilterSql } from '../core/auth';
import { camelRows, toCamel } from '../core/crud';
import { query, queryOne, execute, nowSql } from '../db/pool';
import { addDays } from '../domain/time';
import { productivityDashboard } from './productivity';

export const selfRouter = Router();

function ownEmployee(req: any): number {
  if (!req.auth.employeeId) throw forbidden('Your user account is not linked to an employee record');
  return req.auth.employeeId;
}

// ------------------------------------------------------------ Employee self-service (ESS)
selfRouter.get('/me/profile', ah(async (req, res) => {
  const id = ownEmployee(req);
  const e = await queryOne<any>(
    `SELECT e.id, e.employee_no, e.first_name, e.last_name, e.email, e.phone, e.address, e.employment_category, e.hire_date, e.status,
            d.name AS department_name, p.title AS position_title, b.name AS branch_name
       FROM employees e LEFT JOIN departments d ON d.id = e.department_id LEFT JOIN positions p ON p.id = e.position_id
       LEFT JOIN branches b ON b.id = e.branch_id WHERE e.id = ?`, [id]);
  res.json(toCamel(e!));
}));

selfRouter.get('/me/attendance', ah(async (req, res) => {
  const id = ownEmployee(req);
  const q = input(req.query);
  const to = q.optDate('to') || new Date().toISOString().slice(0, 10);
  const from = q.optDate('from') || addDays(to, -30);
  const rows = await query('SELECT * FROM attendance_records WHERE employee_id = ? AND work_date BETWEEN ? AND ? ORDER BY work_date DESC', [id, from, to]);
  res.json({ from, to, data: camelRows(rows) });
}));

selfRouter.get('/me/payslips', ah(async (req, res) => {
  const id = ownEmployee(req);
  const rows = await query(
    `SELECT ps.id, ps.payslip_no, ps.created_at, p.code AS period_code, p.pay_date, pd.gross_pay, pd.net_pay
       FROM payslips ps JOIN payroll_details pd ON pd.id = ps.detail_id JOIN payroll_runs r ON r.id = ps.run_id
       JOIN payroll_periods p ON p.id = r.period_id WHERE ps.employee_id = ? ORDER BY p.start_date DESC`, [id]);
  res.json({ data: camelRows(rows) });
}));

// ------------------------------------------------------------ notifications (FR-COM-002..007)
selfRouter.get('/notifications', ah(async (req, res) => {
  const rows = await query('SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 100', [req.auth!.userId]);
  const unread = await queryOne<any>('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL', [req.auth!.userId]);
  res.json({ unread: Number(unread!.n), data: camelRows(rows) });
}));

selfRouter.post('/notifications/read', ah(async (req, res) => {
  const ids = Array.isArray(req.body && req.body.ids) ? input(req.body).intList('ids') : null;
  if (ids && ids.length) {
    await execute(`UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL AND id IN (${ids.map(() => '?').join(',')})`, [nowSql(), req.auth!.userId, ...ids]);
  } else {
    await execute('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL', [nowSql(), req.auth!.userId]);
  }
  res.json({ ok: true });
}));

// ------------------------------------------------------------ main dashboard (SRS 12.1)
selfRouter.get('/dashboard', requirePerm('report.read'), ah(async (req, res) => {
  const orgId = orgOf(req);
  const today = (typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)) ? req.query.date : new Date().toISOString().slice(0, 10);
  const scope = deptFilterSql(req.auth!, orgId);
  const sp = scope.params;
  const emp = (await queryOne<any>(
    `SELECT COUNT(*) AS total, SUM(e.status = 'ACTIVE') AS active, SUM(e.status = 'ON_LEAVE') AS on_leave_status
       FROM employees e WHERE e.organization_id = ? AND e.status NOT IN ('TERMINATED','RETIRED')${scope.sql}`, [orgId, ...sp]))!;
  const att = (await queryOne<any>(
    `SELECT SUM(r.status IN ('PRESENT','INCOMPLETE')) AS present, SUM(r.status = 'ABSENT') AS absent, SUM(r.late_minutes > 0) AS late,
            SUM(r.status = 'ON_LEAVE') AS on_leave, COUNT(*) AS processed
       FROM attendance_records r JOIN employees e ON e.id = r.employee_id WHERE r.organization_id = ? AND r.work_date = ?${scope.sql}`, [orgId, today, ...sp]))!;
  const monthStart = `${today.slice(0, 7)}-01`;
  const ot = (await queryOne<any>(
    `SELECT COALESCE(SUM(r.overtime_minutes), 0) AS m FROM attendance_records r JOIN employees e ON e.id = r.employee_id
      WHERE r.organization_id = ? AND r.work_date BETWEEN ? AND ?${scope.sql}`, [orgId, monthStart, today, ...sp]))!;
  const onLeaveToday = (await queryOne<any>(
    `SELECT COUNT(DISTINCT lr.employee_id) AS n FROM leave_requests lr JOIN employees e ON e.id = lr.employee_id
      WHERE lr.organization_id = ? AND lr.status = 'APPROVED' AND lr.start_date <= ? AND lr.end_date >= ?${scope.sql}`, [orgId, today, today, ...sp]))!;
  let laborCost: any = null;
  if (can(req, 'payroll.read')) {
    laborCost = await queryOne<any>(
      `SELECT p.code AS period, r.status, r.total_gross, r.total_net, r.employee_count FROM payroll_runs r JOIN payroll_periods p ON p.id = r.period_id
        WHERE r.organization_id = ? AND r.status IN ('CALCULATED','APPROVED','FINALIZED') ORDER BY p.start_date DESC, r.run_no DESC LIMIT 1`, [orgId]);
  }
  const pending: Record<string, number> = {};
  if (can(req, 'leave.approve')) {
    pending.leave = Number((await queryOne<any>(`SELECT COUNT(*) AS n FROM leave_requests lr JOIN employees e ON e.id = lr.employee_id
      WHERE lr.organization_id = ? AND lr.status = 'PENDING'${scope.sql}`, [orgId, ...sp]))!.n);
  }
  if (can(req, 'attendance.correct.approve')) {
    pending.attendanceCorrections = Number((await queryOne<any>(`SELECT COUNT(*) AS n FROM attendance_corrections c JOIN employees e ON e.id = c.employee_id
      WHERE c.organization_id = ? AND c.status = 'PENDING'${scope.sql}`, [orgId, ...sp]))!.n);
  }
  if (can(req, 'overtime.approve')) {
    pending.overtime = Number((await queryOne<any>(`SELECT COUNT(*) AS n FROM overtime_requests o JOIN employees e ON e.id = o.employee_id
      WHERE o.organization_id = ? AND o.status = 'PENDING'${scope.sql}`, [orgId, ...sp]))!.n);
  }
  if (can(req, 'payroll.approve')) {
    pending.payroll = Number((await queryOne<any>("SELECT COUNT(*) AS n FROM payroll_runs WHERE organization_id = ? AND status = 'CALCULATED'", [orgId]))!.n);
  }
  if (can(req, 'recruitment.approve')) {
    pending.recruitmentRequests = Number((await queryOne<any>("SELECT COUNT(*) AS n FROM recruitment_requests WHERE organization_id = ? AND status = 'PENDING'", [orgId]))!.n);
  }
  if (can(req, 'training.manage')) {
    pending.trainingRequests = Number((await queryOne<any>(`SELECT COUNT(*) AS n FROM training_enrollments en JOIN training_sessions s ON s.id = en.session_id
      WHERE s.organization_id = ? AND en.status = 'REQUESTED'`, [orgId]))!.n);
  }
  if (can(req, 'safety.investigate')) {
    pending.safetyActionsToVerify = Number((await queryOne<any>("SELECT COUNT(*) AS n FROM corrective_actions WHERE organization_id = ? AND status = 'DONE'", [orgId]))!.n);
  }
  if (can(req, 'productivity.verify')) {
    const ts = deptFilterSql(req.auth!, orgId, 't');
    pending.workLogsToVerify = Number((await queryOne<any>(`SELECT COUNT(*) AS n FROM task_progress tp JOIN tasks t ON t.id = tp.task_id
      WHERE tp.organization_id = ? AND tp.status = 'SUBMITTED' AND tp.recorded_by <> ?${ts.sql}`, [orgId, req.auth!.userId, ...ts.params]))!.n);
    pending.tasksToVerify = Number((await queryOne<any>(`SELECT COUNT(*) AS n FROM tasks t
      WHERE t.organization_id = ? AND t.status = 'DONE' AND (t.completed_by IS NULL OR t.completed_by <> ?)${ts.sql}`, [orgId, req.auth!.userId, ...ts.params]))!.n);
  }
  if (can(req, 'performance.review')) {
    pending.reviewsToEvaluate = Number((await queryOne<any>("SELECT COUNT(*) AS n FROM performance_reviews WHERE organization_id = ? AND reviewer_user_id = ? AND status = 'SUPERVISOR_REVIEW'",
      [orgId, req.auth!.userId]))!.n);
  }
  if (can(req, 'performance.approve')) {
    pending.promotions = Number((await queryOne<any>("SELECT COUNT(*) AS n FROM performance_reviews WHERE organization_id = ? AND promotion_decision = 'PENDING' AND status IN ('COMPLETED','ACKNOWLEDGED')",
      [orgId]))!.n);
  }
  if (can(req, 'contractor.pay.approve')) {
    pending.contractorPayments = Number((await queryOne<any>("SELECT COUNT(*) AS n FROM contractor_payments WHERE organization_id = ? AND status = 'CALCULATED' AND calculated_by <> ?",
      [orgId, req.auth!.userId]))!.n);
  }
  if (can(req, 'ai.review')) {
    pending.aiReviews = Number((await queryOne<any>("SELECT COUNT(*) AS n FROM ai_predictions WHERE organization_id = ? AND review_status = 'PENDING_REVIEW'", [orgId]))!.n);
  }
  const trend = await query<any>(
    `SELECT r.work_date, SUM(r.status IN ('PRESENT','INCOMPLETE')) AS present, SUM(r.status = 'ABSENT') AS absent, SUM(r.late_minutes > 0) AS late
       FROM attendance_records r JOIN employees e ON e.id = r.employee_id
      WHERE r.organization_id = ? AND r.work_date BETWEEN ? AND ?${scope.sql} GROUP BY r.work_date
     HAVING present + absent > 0 ORDER BY r.work_date`, // rest days and holidays would show as false drops to zero
    [orgId, addDays(today, -29), today, ...sp]);
  const lastForecast = can(req, 'ai.use') ? await queryOne<any>(
    "SELECT id, model_version, result, review_status, created_at FROM ai_predictions WHERE organization_id = ? AND model_code = 'staffing_forecast' ORDER BY id DESC LIMIT 1", [orgId]) : null;
  res.json({
    date: today,
    employees: { total: Number(emp.total || 0), active: Number(emp.active || 0) },
    today: { processed: Number(att.processed || 0), present: Number(att.present || 0), absent: Number(att.absent || 0), late: Number(att.late || 0),
      onLeave: Math.max(Number(att.on_leave || 0), Number(onLeaveToday.n || 0)) },
    overtimeHoursThisMonth: Number(ot.m) / 60,
    laborCost: laborCost ? toCamel(laborCost) : null,
    pendingApprovals: pending,
    attendanceTrend: trend.map((t) => ({ date: t.work_date, present: Number(t.present), absent: Number(t.absent), late: Number(t.late) })),
    staffingForecast: lastForecast ? { id: lastForecast.id, version: lastForecast.model_version, reviewStatus: lastForecast.review_status,
      createdAt: lastForecast.created_at, forecast: JSON.parse(lastForecast.result).result.forecast.slice(0, 7) } : null,
    recruitment: can(req, 'recruitment.read') ? await recruitmentSummary(orgId) : null,
    training: can(req, 'training.read') ? await trainingSummary(orgId, today) : null,
    safety: can(req, 'safety.read') ? await safetySummary(orgId, today) : null,
    productivity: can(req, 'productivity.read') ? await productivityDashboard(req, orgId, today) : null,
    performance: can(req, 'performance.read') ? await performanceSummary(orgId) : null,
    contractors: can(req, 'contractor.read') ? await contractorSummary(orgId, today) : null,
  });
}));

/** Dashboard tiles for recruitment progress, training completion and safety incidents (SRS 12.1). */
async function recruitmentSummary(orgId: number) {
  const r = (await queryOne<any>(
    `SELECT (SELECT COUNT(*) FROM vacancies WHERE organization_id = ? AND status = 'OPEN') AS open_vacancies,
            (SELECT COALESCE(SUM(openings), 0) FROM vacancies WHERE organization_id = ? AND status = 'OPEN') AS openings,
            (SELECT COUNT(*) FROM applications WHERE organization_id = ? AND stage NOT IN ('HIRED','REJECTED','WITHDRAWN')) AS active_candidates,
            (SELECT COUNT(*) FROM applications WHERE organization_id = ? AND stage = 'OFFERED') AS offers_out,
            (SELECT COUNT(*) FROM applications a JOIN application_events e ON e.application_id = a.id AND e.to_stage = 'HIRED'
              WHERE a.organization_id = ? AND e.created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 90 DAY)) AS hired_90d`,
    [orgId, orgId, orgId, orgId, orgId]))!;
  return { openVacancies: Number(r.open_vacancies), openings: Number(r.openings), activeCandidates: Number(r.active_candidates),
    offersOut: Number(r.offers_out), hiredLast90Days: Number(r.hired_90d) };
}

async function trainingSummary(orgId: number, today: string) {
  const r = (await queryOne<any>(
    `SELECT (SELECT COUNT(*) FROM training_sessions WHERE organization_id = ? AND status = 'SCHEDULED' AND start_at >= UTC_TIMESTAMP()) AS upcoming,
            (SELECT SUM(en.status = 'ATTENDED') FROM training_enrollments en JOIN training_sessions s ON s.id = en.session_id
              WHERE s.organization_id = ? AND s.start_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 90 DAY) AND en.status IN ('ATTENDED','ABSENT')) AS attended,
            (SELECT COUNT(*) FROM training_enrollments en JOIN training_sessions s ON s.id = en.session_id
              WHERE s.organization_id = ? AND s.start_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 90 DAY) AND en.status IN ('ATTENDED','ABSENT')) AS marked,
            (SELECT COUNT(*) FROM certifications c JOIN employees e ON e.id = c.employee_id WHERE c.organization_id = ? AND e.status = 'ACTIVE'
              AND c.status = 'VALID' AND c.expires_on BETWEEN ? AND DATE_ADD(?, INTERVAL 60 DAY)) AS expiring,
            (SELECT COUNT(*) FROM certifications c JOIN employees e ON e.id = c.employee_id WHERE c.organization_id = ? AND e.status = 'ACTIVE'
              AND c.status = 'VALID' AND c.expires_on < ?) AS expired`,
    [orgId, orgId, orgId, orgId, today, today, orgId, today]))!;
  const marked = Number(r.marked || 0);
  return { upcomingSessions: Number(r.upcoming), completionRate90Days: marked ? Math.round((Number(r.attended || 0) / marked) * 1000) / 10 : null,
    certificatesExpiringSoon: Number(r.expiring), certificatesExpired: Number(r.expired) };
}

async function safetySummary(orgId: number, today: string) {
  const r = (await queryOne<any>(
    `SELECT (SELECT COUNT(*) FROM safety_incidents WHERE organization_id = ? AND occurred_at >= DATE_SUB(?, INTERVAL 30 DAY)) AS incidents_30d,
            (SELECT COUNT(*) FROM safety_incidents WHERE organization_id = ? AND incident_type = 'NEAR_MISS' AND occurred_at >= DATE_SUB(?, INTERVAL 30 DAY)) AS near_misses_30d,
            (SELECT COUNT(*) FROM safety_incidents WHERE organization_id = ? AND status <> 'CLOSED') AS open_incidents,
            (SELECT MAX(occurred_at) FROM safety_incidents WHERE organization_id = ? AND incident_type = 'ACCIDENT' AND lost_days > 0) AS last_lost_time,
            (SELECT COUNT(*) FROM corrective_actions WHERE organization_id = ? AND status = 'OPEN' AND due_date < ?) AS overdue_actions,
            (SELECT COUNT(*) FROM safety_hazards WHERE organization_id = ? AND status <> 'CLOSED' AND risk_score >= 10) AS high_risks`,
    [orgId, today, orgId, today, orgId, orgId, orgId, today, orgId]))!;
  const last = r.last_lost_time ? String(r.last_lost_time).slice(0, 10) : null;
  return { incidentsLast30Days: Number(r.incidents_30d), nearMissesLast30Days: Number(r.near_misses_30d), openIncidents: Number(r.open_incidents),
    daysSinceLostTimeInjury: last ? Math.floor((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${last}T00:00:00Z`)) / 86400000) : null,
    overdueActions: Number(r.overdue_actions), highRisks: Number(r.high_risks) };
}

async function performanceSummary(orgId: number) {
  const cycle = await queryOne<any>("SELECT * FROM performance_cycles WHERE organization_id = ? AND status = 'OPEN' ORDER BY period_end DESC LIMIT 1", [orgId]);
  if (!cycle) return { cycle: null };
  const r = (await queryOne<any>(`SELECT COUNT(*) AS total, SUM(status = 'SELF_ASSESSMENT') AS self_stage, SUM(status = 'SUPERVISOR_REVIEW') AS review_stage,
      SUM(status IN ('COMPLETED','ACKNOWLEDGED')) AS done, AVG(CASE WHEN status IN ('COMPLETED','ACKNOWLEDGED') THEN overall_score END) AS avg_score
      FROM performance_reviews WHERE cycle_id = ? AND status <> 'CANCELLED'`, [cycle.id]))!;
  const total = Number(r.total || 0);
  return { cycle: { id: cycle.id, name: cycle.name, reviewDue: cycle.review_due }, reviews: total, selfAssessment: Number(r.self_stage || 0),
    supervisorReview: Number(r.review_stage || 0), completed: Number(r.done || 0), completionPct: total ? Math.round((Number(r.done || 0) / total) * 1000) / 10 : null,
    averageScore: r.avg_score === null ? null : Math.round(Number(r.avg_score) * 100) / 100 };
}

async function contractorSummary(orgId: number, today: string) {
  const r = (await queryOne<any>(`SELECT (SELECT COUNT(*) FROM contractors WHERE organization_id = ? AND status = 'ACTIVE') AS active,
      (SELECT COUNT(*) FROM contractor_attendance WHERE organization_id = ? AND check_out IS NULL) AS on_site,
      (SELECT COUNT(*) FROM contractor_agreements WHERE organization_id = ? AND status = 'ACTIVE' AND end_date BETWEEN ? AND DATE_ADD(?, INTERVAL 30 DAY)) AS expiring,
      (SELECT COUNT(*) FROM contractor_agreements WHERE organization_id = ? AND status = 'ACTIVE' AND end_date < ?) AS expired`,
    [orgId, orgId, orgId, today, today, orgId, today]))!;
  return { activeContractors: Number(r.active), onSite: Number(r.on_site), agreementsExpiring: Number(r.expiring), agreementsExpired: Number(r.expired) };
}
