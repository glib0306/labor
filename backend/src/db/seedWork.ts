import { query, queryOne, execute, nowSql, getPool } from './pool';
import { encryptField } from '../core/crypto';
import { addDays } from '../domain/time';
import { coveredMonths, paymentAmount, evaluationScore } from '../domain/contractors';
import { overallScore, ratingFor } from '../domain/performance';
import { refreshMeasured } from '../modules/performance';

type CreateUser = (username: string, displayName: string, password: string, roles: string[], scopes: { org: number | null; dept?: number | null }[],
  employeeId?: number | null, mustChange?: boolean) => Promise<number>;

const weekday = (d: string) => { const w = new Date(`${d}T00:00:00Z`).getUTCDay(); return w !== 0 && w !== 6; };

/**
 * Demo data for projects, work orders, tasks, performance reviews and contractors in the
 * DEMO organization. Runs once: skipped when the organization already has projects.
 */
export async function seedWorkDemo(password: string, createUser: CreateUser): Promise<void> {
  const org = await queryOne<any>("SELECT id, currency FROM organizations WHERE code = 'DEMO'");
  if (!org) return;
  const orgId = org.id;
  if (await queryOne('SELECT id FROM projects WHERE organization_id = ? LIMIT 1', [orgId])) {
    console.log('Demo productivity, performance and contractor data already present; skipping.');
    return;
  }
  const now = nowSql();
  const today = new Date().toISOString().slice(0, 10);
  const dept = async (code: string) => (await queryOne<any>('SELECT id FROM departments WHERE organization_id = ? AND code = ?', [orgId, code]))!.id;
  const dProd = await dept('PROD');
  const dWh = await dept('WH');
  const uid = async (u: string) => { const r = await queryOne<any>('SELECT id, employee_id FROM users WHERE username = ?', [u]); return r ? r : { id: 1, employee_id: null }; };

  const pm = await createUser('project.manager', 'Project Manager', password, ['PROJECT_MANAGER'], [{ org: orgId }], null, false);
  const cm = await createUser('contractor.manager', 'Contractor Manager', password, ['CONTRACTOR_MANAGER'], [{ org: orgId }], null, false);
  const supervisor = await uid('prod.supervisor');
  const hrDirector = await uid('hr.director');
  const finance = await uid('finance.manager');
  const employeeUser = await uid('employee');

  const emps = await query<any>("SELECT id, department_id, supervisor_id, employee_no, first_name, last_name FROM employees WHERE organization_id = ? AND status = 'ACTIVE' ORDER BY id", [orgId]);
  const prod = emps.filter((e) => e.department_id === dProd && e.id !== supervisor.employee_id);
  const wh = emps.filter((e) => e.department_id === dWh);
  const me = emps.find((e) => e.id === employeeUser.employee_id) || null;
  let seed = 7;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };

  // ---------------------------------------------------------------- contractors and agreements
  const contractor = async (code: string, name: string, trade: string, contact: string, status = 'ACTIVE') => (await execute(
    `INSERT INTO contractors (organization_id, code, name, registration_no, contact_name, phone, email, trade, status, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [orgId, code, name, `REG-${code}`, contact, '+1 555 0100', `${code.toLowerCase()}@example.com`, trade, status, cm, now, now])).insertId;
  const cClean = await contractor('CLEANCO', 'CleanCo Facility Services', 'Cleaning', 'Maria Lopez');
  const cBuild = await contractor('BUILDRIGHT', 'BuildRight Flooring', 'Flooring', 'Tom Becker');
  await contractor('SECUREX', 'Securex Guarding', 'Security', 'Ian Ward', 'INACTIVE');

  const agreement = async (contractorId: number, no: string, title: string, deptId: number, start: string, end: string, basis: string, rate: string, unit: string | null,
    maxWorkers: number | null, cap: string | null) => (await execute(
    `INSERT INTO contractor_agreements (organization_id, contractor_id, agreement_no, title, department_id, start_date, end_date, rate_basis, rate, unit, currency,
       max_workers, value_cap, status, terms, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?)`,
    [orgId, contractorId, no, title, deptId, start, end, basis, rate, unit, org.currency, maxWorkers, cap, 'Standard site rules and safety induction apply.', cm, now, now])).insertId;
  const aStart = addDays(today, -120);
  const aClean = await agreement(cClean, `CA-${aStart.slice(0, 4)}-0001`, 'Warehouse cleaning', dWh, aStart, addDays(today, 20), 'DAILY', '85.00', null, 6, null);
  const bStart = addDays(today, -60);
  const aBuild = await agreement(cBuild, `CA-${bStart.slice(0, 4)}-0002`, 'Hall B floor coating', dProd, bStart, addDays(today, 180), 'UNIT', '12.50', 'm2', 4, '30000.00');

  const worker = async (contractorId: number, no: string, first: string, last: string, trade: string, access: string, until: string | null, induction: string | null) => (await execute(
    `INSERT INTO contractor_workers (organization_id, contractor_id, worker_no, first_name, last_name, national_id_enc, phone, trade, site_access, access_valid_until,
       induction_date, status, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?)`,
    [orgId, contractorId, no, first, last, encryptField(`ID${no.slice(2)}77`), '+1 555 0199', trade, access, until, induction, cm, now, now])).insertId;
  const ind = addDays(today, -115);
  const cleaners = [
    await worker(cClean, 'CW00001', 'Rui', 'Santos', 'Cleaner', 'GRANTED', addDays(today, 20), ind),
    await worker(cClean, 'CW00002', 'Ana', 'Petrova', 'Cleaner', 'GRANTED', addDays(today, 20), ind),
    await worker(cClean, 'CW00003', 'Joe', 'Miller', 'Cleaner', 'GRANTED', addDays(today, 5), ind),
  ];
  await worker(cClean, 'CW00004', 'Kai', 'Lin', 'Cleaner', 'PENDING', null, null);
  const floorers = [
    await worker(cBuild, 'CW00005', 'Marek', 'Nowak', 'Floor installer', 'GRANTED', addDays(today, 180), addDays(today, -58)),
    await worker(cBuild, 'CW00006', 'Sven', 'Holm', 'Floor installer', 'GRANTED', addDays(today, 180), addDays(today, -58)),
  ];

  // Gate log: cleaners on weekdays for the last 45 days, floor installers for the last 30; today two people are still on site.
  const visit = async (workerId: number, agreementId: number, date: string, inHm: string, outHm: string | null) => {
    const ci = `${date} ${inHm}:00`;
    const co = outHm ? `${date} ${outHm}:00` : null;
    const minutes = co ? Math.round((Date.parse(`${co.replace(' ', 'T')}Z`) - Date.parse(`${ci.replace(' ', 'T')}Z`)) / 60000) : null;
    await execute(`INSERT INTO contractor_attendance (organization_id, worker_id, agreement_id, work_date, check_in, check_out, minutes, gate, recorded_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'GATE-01', ?, ?)`, [orgId, workerId, agreementId, date, ci, co, minutes, cm, now]);
  };
  for (let k = 45; k >= 1; k--) {
    const d = addDays(today, -k);
    if (!weekday(d)) continue;
    for (const w of cleaners) if (rnd() > 0.08) await visit(w, aClean, d, '06:00', rnd() > 0.5 ? '14:00' : '14:30');
    if (k <= 30) for (const w of floorers) if (rnd() > 0.1) await visit(w, aBuild, d, '07:00', '15:30');
  }
  await visit(cleaners[0], aClean, today, '06:00', null);
  await visit(floorers[0], aBuild, today, '07:00', null);

  // One cleaning payment already paid, the next one calculated and waiting for finance approval.
  const pay = async (agreementId: number, contractorId: number, rate: number, from: string, to: string, status: string, no: string) => {
    const att = (await queryOne<any>(`SELECT COUNT(DISTINCT worker_id, work_date) AS d, COALESCE(SUM(minutes), 0) AS m FROM contractor_attendance
      WHERE agreement_id = ? AND work_date BETWEEN ? AND ?`, [agreementId, from, to]))!;
    const b = { workerDays: Number(att.d), hours: Math.round((Number(att.m) / 60) * 100) / 100, units: 0, months: coveredMonths(from, to, aStart, addDays(today, 20)) };
    const p = paymentAmount('DAILY', rate, b);
    await execute(`INSERT INTO contractor_payments (organization_id, contractor_id, agreement_id, payment_no, period_start, period_end, worker_days, hours, units, rate, amount,
        deductions, net_amount, currency, basis_note, status, calculated_by, calculated_at, approved_by, approved_at, paid_at, payment_reference, version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [orgId, contractorId, agreementId, no, from, to, b.workerDays, b.hours, rate, p.amount, p.amount, org.currency, `${p.quantity} worker-days x ${rate}`, status, cm, now,
      status === 'PAID' ? finance.id : null, status === 'PAID' ? now : null, status === 'PAID' ? now : null, status === 'PAID' ? 'BANK-TRF-1042' : null, status === 'PAID' ? 3 : 1]);
  };
  await pay(aClean, cClean, 85, addDays(today, -45), addDays(today, -31), 'PAID', `CP-${addDays(today, -31).slice(0, 7)}-0001`);
  await pay(aClean, cClean, 85, addDays(today, -30), addDays(today, -16), 'CALCULATED', `CP-${addDays(today, -16).slice(0, 7)}-0002`);
  const ev = { quality: 4, safety: 5, timeliness: 3, compliance: 4 };
  await execute(`INSERT INTO contractor_evaluations (organization_id, contractor_id, agreement_id, period_start, period_end, quality, safety, timeliness, compliance, overall,
    comment, evaluated_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  [orgId, cClean, aClean, aStart, addDays(today, -31), ev.quality, ev.safety, ev.timeliness, ev.compliance, evaluationScore(ev), 'Good safety record; two late starts in the period.', cm, now]);

  // ---------------------------------------------------------------- projects, work orders and tasks
  const project = (await execute(`INSERT INTO projects (organization_id, code, name, client, department_id, manager_user_id, start_date, end_date, budget, description, status,
      created_by, created_at, updated_at) VALUES (?, 'LINE2', 'Line 2 capacity upgrade', 'Internal', ?, ?, ?, ?, '120000.00', ?, 'ACTIVE', ?, ?, ?)`,
  [orgId, dProd, pm, addDays(today, -60), addDays(today, 90), 'Raise pump housing output by 30% and recoat the hall B floor.', pm, now, now])).insertId;
  await execute(`INSERT INTO projects (organization_id, code, name, client, department_id, manager_user_id, start_date, end_date, budget, description, status,
      created_by, created_at, updated_at) VALUES (?, 'RACKS', 'Warehouse racking extension', 'Internal', ?, ?, ?, ?, '45000.00', ?, 'PLANNED', ?, ?, ?)`,
  [orgId, dWh, pm, addDays(today, 30), addDays(today, 120), 'Add two aisles of pallet racking.', pm, now, now]);

  const wo = async (no: string, projectId: number | null, title: string, deptId: number, unit: string, target: string, stdHours: string | null, quality: string | null,
    start: string, end: string, priority: string, status: string) => (await execute(
    `INSERT INTO work_orders (organization_id, project_id, wo_no, title, department_id, unit, target_quantity, standard_hours, quality_target_pct, planned_start, planned_end,
       priority, status, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [orgId, projectId, no, title, deptId, unit, target, stdHours, quality, start, end, priority, status, pm, now, now])).insertId;
  const y = today.slice(0, 4);
  const woPump = await wo(`WO-${y}-00001`, project, 'Assemble pump housings', dProd, 'pcs', '7000.000', '1400.00', '98.00', addDays(today, -42), addDays(today, 14), 'HIGH', 'IN_PROGRESS');
  const woFloor = await wo(`WO-${y}-00002`, project, 'Hall B floor coating', dProd, 'm2', '2400.000', null, null, addDays(today, -30), addDays(today, 40), 'NORMAL', 'IN_PROGRESS');
  const woCount = await wo(`WO-${y}-00003`, null, 'Year-end cycle count', dWh, 'locations', '1800.000', '120.00', '99.50', addDays(today, -21), addDays(today, 3), 'NORMAL', 'IN_PROGRESS');

  const task = async (projectId: number | null, woId: number | null, deptId: number, title: string, priority: string, due: string, est: string | null, target: string | null,
    status: string, progress: number, completedBy: number | null = null) => (await execute(
    `INSERT INTO tasks (organization_id, project_id, work_order_id, department_id, title, priority, due_date, estimated_hours, target_quantity, progress_pct, status,
       completed_at, completed_by, version, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    [orgId, projectId, woId, deptId, title, priority, due, est, target, progress, status, completedBy ? now : null, completedBy, pm, now, now])).insertId;
  const assignEmp = (taskId: number, empId: number) => execute('INSERT INTO task_assignments (task_id, employee_id, assigned_by, assigned_at) VALUES (?, ?, ?, ?)', [taskId, empId, pm, now]);
  const assignWorker = (taskId: number, wId: number) => execute('INSERT INTO task_assignments (task_id, contractor_worker_id, assigned_by, assigned_at) VALUES (?, ?, ?, ?)', [taskId, wId, cm, now]);
  const log = (taskId: number, who: { employee?: number; worker?: number }, date: string, minutes: number, qty: number, rejected: number, status: string, recordedBy: number, verifiedBy: number | null) =>
    execute(`INSERT INTO task_progress (organization_id, task_id, employee_id, contractor_worker_id, work_date, minutes, quantity, rejected_quantity, note, status, recorded_by,
        verified_by, verified_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
    [orgId, taskId, who.employee || null, who.worker || null, date, minutes, qty.toFixed(3), rejected.toFixed(3), status, recordedBy, verifiedBy, verifiedBy ? now : null, now]);

  // Pump housings: two assembly cells, each with two to three operators, six weeks of verified output; the last two days still to verify.
  const cells = [prod.slice(0, 3), prod.slice(3, 5)];
  for (let c = 0; c < cells.length; c++) {
    let cellGood = 0;
    const cellTarget = cells[c].length * 1350;
    const t = await task(project, woPump, dProd, `Pump housing assembly, cell ${c + 1}`, 'HIGH', addDays(today, 14), String(cellTarget / 5), cellTarget.toFixed(3), 'IN_PROGRESS', 0);
    for (const e of cells[c]) {
      await assignEmp(t, e.id);
      const skill = 0.8 + rnd() * 0.45; // 4..6.25 pieces per hour against a standard of 5
      for (let k = 42; k >= 1; k--) {
        const d = addDays(today, -k);
        if (!weekday(d) || rnd() < 0.07) continue;
        const minutes = 420 + Math.round(rnd() * 4) * 15;
        const qty = Math.round((minutes / 60) * 5 * skill);
        const rej = rnd() < 0.6 ? 0 : Math.round(rnd() * 3);
        const verified = k > 2;
        await log(t, { employee: e.id }, d, minutes, qty, rej, verified ? 'VERIFIED' : 'SUBMITTED', pm, verified ? supervisor.id : null);
        if (verified) cellGood += qty - rej;
      }
    }
    await execute('UPDATE tasks SET progress_pct = LEAST(99, ?) WHERE id = ?', [Math.round((cellGood / cellTarget) * 100), t]);
  }
  // A finished fixture task waiting for the supervisor to verify it.
  const fixture = await task(project, woPump, dProd, 'Build second assembly fixture', 'NORMAL', addDays(today, -3), '24.00', null, 'DONE', 100, pm);
  await assignEmp(fixture, prod[5] ? prod[5].id : prod[0].id);
  await log(fixture, { employee: prod[5] ? prod[5].id : prod[0].id }, addDays(today, -6), 480, 0, 0, 'VERIFIED', pm, supervisor.id);
  // An overdue task.
  const ovd = await task(project, null, dProd, 'Update line 2 work instructions', 'NORMAL', addDays(today, -5), '6.00', null, 'TODO', 0);
  await assignEmp(ovd, supervisor.employee_id || prod[0].id);

  // Floor coating by the contractor's installers, paid per square metre.
  const floor = await task(project, woFloor, dProd, 'Coat hall B, zones A-D', 'NORMAL', addDays(today, 40), null, '2400.000', 'IN_PROGRESS', 0);
  let floorGood = 0;
  for (const w of floorers) {
    await assignWorker(floor, w);
    for (let k = 30; k >= 1; k--) {
      const d = addDays(today, -k);
      if (!weekday(d)) continue;
      const qty = 18 + Math.round(rnd() * 10);
      const verified = k > 3;
      await log(floor, { worker: w }, d, 480, qty, rnd() < 0.15 ? 2 : 0, verified ? 'VERIFIED' : 'SUBMITTED', cm, verified ? supervisor.id : null);
      if (verified) floorGood += qty;
    }
  }
  await execute('UPDATE tasks SET progress_pct = ? WHERE id = ?', [Math.min(99, Math.round((floorGood / 2400) * 100)), floor]);

  // Warehouse cycle count.
  if (wh.length) {
    const t = await task(null, woCount, dWh, 'Count aisles 1-12', 'NORMAL', addDays(today, 3), '120.00', '1800.000', 'IN_PROGRESS', 0);
    for (const e of wh.slice(0, 3)) {
      await assignEmp(t, e.id);
      for (let k = 21; k >= 1; k--) {
        const d = addDays(today, -k);
        if (!weekday(d)) continue;
        await log(t, { employee: e.id }, d, 240, 55 + Math.round(rnd() * 25), rnd() < 0.2 ? 1 : 0, 'VERIFIED', pm, hrDirector.id);
      }
    }
    await execute('UPDATE tasks SET progress_pct = 85 WHERE id = ?', [t]);
  }

  // The demo employee's own task, so self-service shows something to log.
  if (me) {
    const t = await task(me.department_id === dProd ? project : null, me.department_id === dProd ? woPump : null, me.department_id,
      'Prepare monthly quality samples', 'NORMAL', addDays(today, 7), '8.00', '40.000', 'IN_PROGRESS', 25);
    await assignEmp(t, me.id);
    await log(t, { employee: me.id }, addDays(today, -2), 120, 10, 0, 'SUBMITTED', employeeUser.id, null);
  }

  // ---------------------------------------------------------------- performance
  const indicator = async (code: string, name: string, kind: string, unit: string | null, source: string, target: string | null, weight: string, desc: string) => (await execute(
    `INSERT INTO performance_indicators (organization_id, code, name, kind, description, unit, direction, source, default_target, default_weight, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'HIGHER_BETTER', ?, ?, ?, 'ACTIVE', ?, ?)`, [orgId, code, name, kind, desc, unit, source, target, weight, now, now])).insertId;
  const kpis = [
    { id: await indicator('ATT', 'Attendance rate', 'KPI', '%', 'ATTENDANCE_RATE', '97.00', '20.00', 'Days present out of scheduled days.'), kind: 'KPI', name: 'Attendance rate', unit: '%', source: 'ATTENDANCE_RATE', target: '97.00', weight: '20.00' },
    { id: await indicator('PUNC', 'Punctuality', 'KPI', '%', 'PUNCTUALITY', '95.00', '15.00', 'Days on time out of days present.'), kind: 'KPI', name: 'Punctuality', unit: '%', source: 'PUNCTUALITY', target: '95.00', weight: '15.00' },
    { id: await indicator('EFF', 'Productivity efficiency', 'KPI', '%', 'PRODUCTIVITY', '100.00', '25.00', 'Earned hours over hours worked on rated work.'), kind: 'KPI', name: 'Productivity efficiency', unit: '%', source: 'PRODUCTIVITY', target: '100.00', weight: '25.00' },
    { id: await indicator('QUAL', 'First-pass quality', 'KPI', '%', 'QUALITY', '98.00', '20.00', 'Good output over total output.'), kind: 'KPI', name: 'First-pass quality', unit: '%', source: 'QUALITY', target: '98.00', weight: '20.00' },
    { id: await indicator('TEAM', 'Teamwork', 'COMPETENCY', null, 'MANUAL', null, '10.00', 'Helps colleagues, shares knowledge, communicates clearly.'), kind: 'COMPETENCY', name: 'Teamwork', unit: null, source: 'MANUAL', target: null, weight: '10.00' },
    { id: await indicator('SAFE', 'Safe working', 'COMPETENCY', null, 'MANUAL', null, '10.00', 'Follows procedures, wears PPE, reports hazards.'), kind: 'COMPETENCY', name: 'Safe working', unit: null, source: 'MANUAL', target: null, weight: '10.00' },
  ];
  await indicator('TRAIN', 'Training hours', 'KPI', 'h', 'TRAINING_HOURS', '16.00', '0.00', 'Hours of attended training in the cycle.');

  const half = Number(today.slice(5, 7)) >= 7;
  const cStart = `${y}-${half ? '07' : '01'}-01`;
  const cEnd = `${y}-${half ? '12-31' : '06-30'}`;
  const cycle = (await execute(`INSERT INTO performance_cycles (organization_id, name, period_start, period_end, self_assessment_due, review_due, status, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?)`, [orgId, `${y} ${half ? 'H2' : 'H1'} review`, cStart, cEnd, addDays(today, 5), addDays(today, 20), hrDirector.id, now, now])).insertId;
  const cycleRow = (await queryOne<any>('SELECT * FROM performance_cycles WHERE id = ?', [cycle]))!;

  // The demo employee comes last so the first reviews show every later stage.
  const reviewees = prod.filter((e) => !me || e.id !== me.id).slice(0, 6);
  if (me && !reviewees.some((e) => e.id === me.id)) reviewees.push(me);
  for (let k = 0; k < reviewees.length; k++) {
    const e = reviewees[k];
    const reviewer = e.supervisor_id === supervisor.employee_id ? supervisor.id : hrDirector.id;
    const r = (await execute(`INSERT INTO performance_reviews (organization_id, cycle_id, employee_id, reviewer_user_id, status, promotion_recommendation, version, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'SELF_ASSESSMENT', 'NONE', 1, ?, ?, ?)`, [orgId, cycle, e.id, reviewer, hrDirector.id, now, now])).insertId;
    for (const i of kpis) {
      await execute('INSERT INTO performance_results (review_id, indicator_id, kind, name, unit, direction, source, weight, target) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [r, i.id, i.kind, i.name, i.unit, 'HIGHER_BETTER', i.source, i.weight, i.target]);
    }
    await refreshMeasured(getPool(), { id: r, employee_id: e.id }, cycleRow);
    if (me && e.id === me.id) continue; // the demo employee still has the self-assessment to do
    // Stage: first two completed, next two waiting for the supervisor, the rest still on self-assessment.
    if (k >= 4) continue;
    const self = 3 + Math.round(rnd());
    await execute('UPDATE performance_results SET self_score = ? WHERE review_id = ?', [self, r]);
    await execute("UPDATE performance_reviews SET status = 'SUPERVISOR_REVIEW', self_comment = ?, self_submitted_at = ?, version = 2 WHERE id = ?",
      ['Met my output targets and trained a new colleague on the press.', now, r]);
    if (k >= 2) continue;
    const items = await query<any>('SELECT * FROM performance_results WHERE review_id = ?', [r]);
    for (const it of items) {
      const ach = it.achievement_pct === null ? null : Number(it.achievement_pct);
      const score = it.kind === 'COMPETENCY' ? 4 : ach === null ? 3 : ach >= 120 ? 5 : ach >= 100 ? 4 : ach >= 90 ? 3 : ach >= 75 ? 2 : 1;
      await execute('UPDATE performance_results SET reviewer_score = ? WHERE id = ?', [k === 0 ? Math.min(5, score + 1) : score, it.id]);
    }
    const scored = await query<any>('SELECT weight, reviewer_score, achievement_pct FROM performance_results WHERE review_id = ?', [r]);
    const score = overallScore(scored)!;
    const rating = ratingFor(score);
    const promote = k === 0 && (rating === 'EXCEEDS' || rating === 'OUTSTANDING');
    await execute(`UPDATE performance_reviews SET status = 'COMPLETED', reviewer_comment = ?, strengths = ?, development_areas = ?, overall_score = ?, rating = ?, reviewed_at = ?,
        promotion_recommendation = ?, promotion_note = ?, promotion_decision = ?, version = 3 WHERE id = ?`,
    ['Consistent output and a good example on the line.', 'Reliable, high quality work.', 'Take on fixture setup and line changeovers.', score, rating, now,
      promote ? 'RECOMMEND' : 'NONE', promote ? 'Ready for the senior operator role on line 2.' : null, promote ? 'PENDING' : null, r]);
  }
  // An improvement plan for the operator with the lowest measured efficiency.
  const low = await queryOne<any>(`SELECT r.id, r.employee_id FROM performance_reviews r JOIN performance_results pr ON pr.review_id = r.id
    WHERE r.cycle_id = ? AND pr.source = 'PRODUCTIVITY' AND pr.actual IS NOT NULL ORDER BY pr.actual LIMIT 1`, [cycle]);
  if (low) {
    await execute(`INSERT INTO improvement_plans (organization_id, employee_id, review_id, objective, actions, support, start_date, review_date, status, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?)`,
    [orgId, low.employee_id, low.id, 'Reach the standard rate of 5 pump housings per hour.', 'Pair with a senior operator for two weeks; daily output check with the supervisor.',
      'Refresher on the assembly fixture.', addDays(today, -7), addDays(today, 45), supervisor.id, now, now]);
  }
  console.log('Demo projects, work orders, tasks, performance reviews and contractors created.');
}

