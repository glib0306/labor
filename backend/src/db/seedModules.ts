import { query, queryOne, execute, nowSql } from './pool';
import { encryptField } from '../core/crypto';
import { addDays, msToSql } from '../domain/time';
import { certificateExpiry, certificateNumber, addMonths } from '../domain/training';
import { riskScore, reviewIntervalDays, riskLevel } from '../domain/safety';

type CreateUser = (username: string, displayName: string, password: string, roles: string[], scopes: { org: number | null; dept?: number | null }[],
  employeeId?: number | null, mustChange?: boolean) => Promise<number>;

/**
 * Demo data for recruitment, training and safety in the DEMO organization. Runs once:
 * skipped when the organization already has training courses.
 */
export async function seedModulesDemo(password: string, createUser: CreateUser): Promise<void> {
  const org = await queryOne<any>("SELECT id FROM organizations WHERE code = 'DEMO'");
  if (!org) return;
  const orgId = org.id;
  if (await queryOne("SELECT id FROM training_courses WHERE organization_id = ? LIMIT 1", [orgId])) {
    console.log('Demo recruitment, training and safety data already present; skipping.');
    return;
  }
  const now = nowSql();
  const today = new Date().toISOString().slice(0, 10);
  const dept = async (code: string) => (await queryOne<any>('SELECT id, branch_id FROM departments WHERE organization_id = ? AND code = ?', [orgId, code]))!;
  const dProd = await dept('PROD');
  const dWh = await dept('WH');
  const pos = async (code: string) => (await queryOne<any>('SELECT id FROM positions WHERE organization_id = ? AND code = ?', [orgId, code]))!.id;
  const pOp = await pos('OP');
  const pWh = await pos('WHO');
  const uid = async (u: string) => { const r = await queryOne<any>('SELECT id FROM users WHERE username = ?', [u]); return r ? r.id : 1; };

  const recruiter = await createUser('recruiter', 'Recruitment Officer', password, ['RECRUITMENT_OFFICER'], [{ org: orgId }], null, false);
  const trainer = await createUser('training.manager', 'Training Manager', password, ['TRAINING_MANAGER'], [{ org: orgId }], null, false);
  const safetyOfficer = await createUser('safety.officer', 'Safety Officer', password, ['SAFETY_OFFICER'], [{ org: orgId }], null, false);
  const hrDirector = await uid('hr.director');
  const supervisor = await uid('prod.supervisor');
  const employeeUser = await uid('employee');

  const emps = await query<any>("SELECT id, department_id, employee_no, first_name, last_name FROM employees WHERE organization_id = ? AND status = 'ACTIVE' ORDER BY id", [orgId]);
  const inDept = (d: number) => emps.filter((e) => e.department_id === d);
  const prod = inDept(dProd.id);
  const wh = inDept(dWh.id);
  const at = (date: string, hm: string) => `${date} ${hm}:00`;

  // ---------------------------------------------------------------- training
  const course = async (code: string, title: string, cat: string, hours: string, pass: string | null, skill: string | null, level: number | null, months: number | null, desc: string) =>
    (await execute(
      `INSERT INTO training_courses (organization_id, code, title, category, description, duration_hours, pass_score, grants_skill, skill_level, validity_months, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`, [orgId, code, title, cat, desc, hours, pass, skill, level, months, now, now])).insertId;
  await course('IND', 'Workplace induction', 'INDUCTION', '4.00', null, null, null, null, 'Site rules, emergency procedures, reporting hazards and near misses.');
  const cFork = await course('FORK', 'Forklift operation', 'TECHNICAL', '16.00', '70.00', 'FORKLIFT', 3, 24, 'Counterbalance forklift theory and practical test.');
  const cFire = await course('FIRE', 'Fire safety and evacuation', 'SAFETY', '3.00', '60.00', null, null, 12, 'Fire classes, extinguisher use and evacuation drill.');
  const cAid = await course('FIRSTAID', 'First aid at work', 'SAFETY', '8.00', '70.00', 'FIRST_AID', 1, 36, 'Emergency first aid with assessment.');
  const cLift = await course('MANUAL', 'Manual handling', 'SAFETY', '2.00', null, null, null, 24, 'Safe lifting technique and load assessment.');

  const courseRow = async (id: number) => (await queryOne<any>('SELECT * FROM training_courses WHERE id = ?', [id]))!;
  const session = async (courseId: number, startDate: string, startHm: string, hours: number, capacity: number, status: string, location: string, trainerName: string) => {
    const start = at(startDate, startHm);
    const end = msToSql(Date.parse(`${start.replace(' ', 'T')}Z`) + hours * 3600000);
    return (await execute(
      `INSERT INTO training_sessions (organization_id, course_id, start_at, end_at, location, trainer, capacity, status, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [orgId, courseId, start, end, location, trainerName, capacity, status, trainer, now, now])).insertId;
  };
  let certs = 0;
  /** A past session: everyone listed attended (except `absent`), results recorded, certificates issued to those who passed. */
  const pastSession = async (courseId: number, date: string, people: any[], absent: Set<number>, scores: (k: number) => number | null) => {
    const c = await courseRow(courseId);
    const s = await session(courseId, date, '09:00', Number(c.duration_hours) > 8 ? 8 : Number(c.duration_hours), Math.max(people.length, 10), 'COMPLETED', 'Training room A', 'External provider');
    let k = 0;
    for (const p of people) {
      const attended = !absent.has(p.id);
      const en = (await execute(
        `INSERT INTO training_enrollments (session_id, employee_id, status, requested_by, decided_by, decided_at, attendance_marked_by, attendance_marked_at, version, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 3, ?)`, [s, p.id, attended ? 'ATTENDED' : 'ABSENT', trainer, trainer, now, trainer, now, now])).insertId;
      if (attended) {
        const score = scores(k++);
        const passed = c.pass_score === null || (score !== null && score >= Number(c.pass_score));
        await execute('INSERT INTO training_results (enrollment_id, exam_date, score, passed, recorded_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          [en, date, score === null ? null : score.toFixed(2), passed ? 1 : 0, trainer, now]);
        if (passed) {
          const expires = certificateExpiry(date, c.validity_months);
          const r = await execute(
            `INSERT INTO certifications (organization_id, employee_id, course_id, enrollment_id, certificate_no, title, issued_on, expires_on, skill_code, status, issued_by, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'VALID', ?, ?)`, [orgId, p.id, c.id, en, `TMP-${en}`, c.title, date, expires, c.grants_skill, trainer, now]);
          await execute('UPDATE certifications SET certificate_no = ? WHERE id = ?', [certificateNumber(c.code, date, r.insertId), r.insertId]);
          if (c.grants_skill) {
            await execute(`INSERT INTO employee_skills (employee_id, skill_code, level, certified_until) VALUES (?, ?, ?, ?)
                           ON DUPLICATE KEY UPDATE certified_until = VALUES(certified_until)`, [p.id, c.grants_skill, c.skill_level || 1, expires]);
          }
          certs++;
        }
      }
    }
    return s;
  };
  const score = (base: number) => (k: number) => base + ((k * 37) % 25);
  // Fire safety eleven months ago: those certificates now expire within the next 60 days.
  await pastSession(cFire, addDays(today, -320), [...prod.slice(0, 16), ...wh.slice(0, 6)], new Set([prod[3].id]), (k) => (k === 5 ? 52 : score(68)(k)));
  // Forklift: three operators trained 23 months ago (expiring soon) and one 25 months ago (already expired, so the skill has lapsed).
  await pastSession(cFork, addDays(today, -700), wh.slice(0, 3), new Set(), score(75));
  await pastSession(cFork, addDays(today, -760), wh.slice(3, 4), new Set(), () => 81);
  // Manual handling two months ago for the production floor; no examination.
  await pastSession(cLift, addDays(today, -60), prod.slice(0, 14), new Set([prod[6].id, prod[11].id]), () => null);
  // First aid last year for two first-aiders.
  await pastSession(cAid, addDays(today, -200), [prod[1], wh[1]], new Set(), score(80));

  // Upcoming sessions, one with requests waiting for approval.
  const sFire = await session(cFire, addDays(today, 10), '09:00', 3, 20, 'SCHEDULED', 'Training room A', 'Plant fire warden');
  for (const p of prod.slice(14, 20)) {
    await execute(`INSERT INTO training_enrollments (session_id, employee_id, status, requested_by, decided_by, decided_at, version, created_at) VALUES (?, ?, 'ENROLLED', ?, ?, ?, 1, ?)`,
      [sFire, p.id, trainer, trainer, now, now]);
  }
  for (const p of [wh[6], wh[7]]) {
    await execute(`INSERT INTO training_enrollments (session_id, employee_id, status, requested_by, version, created_at) VALUES (?, ?, 'REQUESTED', ?, 1, ?)`,
      [sFire, p.id, supervisor, now]);
  }
  await session(cAid, addDays(today, 20), '08:30', 8, 12, 'SCHEDULED', 'Training room B', 'Red Cross instructor');
  const sFork = await session(cFork, addDays(today, 25), '07:30', 8, 6, 'SCHEDULED', 'Warehouse yard', 'Certified forklift instructor');
  for (const p of wh.slice(3, 5)) {
    await execute(`INSERT INTO training_enrollments (session_id, employee_id, status, requested_by, decided_by, decided_at, version, created_at) VALUES (?, ?, 'ENROLLED', ?, ?, ?, 1, ?)`,
      [sFork, p.id, trainer, trainer, now, now]);
  }

  // ---------------------------------------------------------------- recruitment
  const reqApproved = (await execute(
    `INSERT INTO recruitment_requests (organization_id, department_id, position_id, title, headcount, employment_category, justification, needed_by, status,
       requested_by, decided_by, decided_at, decision_comment, version, created_at, updated_at)
     VALUES (?, ?, ?, 'Machine Operator', 3, 'FULL_TIME', 'Second line starts next quarter; current crew is at full overtime.', ?, 'APPROVED', ?, ?, ?, 'Within budget', 2, ?, ?)`,
    [orgId, dProd.id, pOp, addDays(today, 45), supervisor, hrDirector, now, now, now])).insertId;
  await execute(`INSERT INTO workflow_actions (organization_id, entity_type, entity_id, requester_id, approver_id, decision, comments, record_version, workflow_status, created_at)
                 VALUES (?, 'recruitment_request', ?, ?, ?, 'APPROVED', 'Within budget', 2, 'APPROVED', ?)`, [orgId, reqApproved, supervisor, hrDirector, now]);
  await execute(
    `INSERT INTO recruitment_requests (organization_id, department_id, position_id, title, headcount, employment_category, justification, status, requested_by, version, created_at, updated_at)
     VALUES (?, ?, ?, 'Warehouse Operative (forklift)', 1, 'FULL_TIME', 'Replacement for a planned retirement.', 'PENDING', ?, 1, ?, ?)`,
    [orgId, dWh.id, pWh, recruiter, now, now]);
  const year = today.slice(0, 4);
  const vac = (await execute(
    `INSERT INTO vacancies (organization_id, request_id, code, title, department_id, position_id, employment_category, openings, description, requirements, closing_date,
       status, created_by, created_at, updated_at) VALUES (?, ?, ?, 'Machine Operator', ?, ?, 'FULL_TIME', 3, ?, ?, ?, 'OPEN', ?, ?, ?)`,
    [orgId, reqApproved, `VAC-${year}-0001`, dProd.id, pOp, 'Operate and set up packaging machines on a two-shift pattern.',
      'Experience on production lines; basic mechanical skills; willing to work shifts.', addDays(today, 21), recruiter, now, now])).insertId;
  await execute(
    `INSERT INTO vacancies (organization_id, code, title, department_id, position_id, employment_category, openings, description, closing_date, status, created_by, created_at, updated_at)
     VALUES (?, ?, 'Seasonal Warehouse Operative', ?, ?, 'SEASONAL', 2, 'Peak season cover.', ?, 'CLOSED', ?, ?, ?)`,
    [orgId, `VAC-${year}-0002`, dWh.id, pWh, addDays(today, -10), recruiter, now, now]);

  const applicants: [string, string, string, string, string | null][] = [
    // first, last, source, stage, note
    ['Kwame', 'Asante', 'Job board', 'APPLIED', null],
    ['Lucia', 'Moreno', 'Walk-in', 'APPLIED', null],
    ['Arjun', 'Patel', 'Employee referral', 'SCREENING', 'CV matches; call to confirm shift availability'],
    ['Sofia', 'Lindqvist', 'Job board', 'INTERVIEW', null],
    ['Tariq', 'Rahman', 'Job board', 'INTERVIEW', null],
    ['Chloe', 'Dubois', 'Employee referral', 'EXAMINATION', null],
    ['Mateo', 'Fernandez', 'Job board', 'SELECTED', 'Strong practical test and interview'],
    ['Ingrid', 'Olsen', 'Walk-in', 'REJECTED', 'Not available for night shifts'],
  ];
  const created = (days: number) => `${addDays(today, -days)} 10:00:00`;
  let n = 0;
  for (const [first, last, source, stage, note] of applicants) {
    n++;
    const apId = (await execute(
      `INSERT INTO applicants (organization_id, first_name, last_name, email, phone, national_id_enc, source, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [orgId, first, last, `${first}.${last}@example.test`.toLowerCase(), `+1-555-02${String(n).padStart(2, '0')}`, encryptField(`AP${200000 + n * 41}`), source, recruiter,
        created(30 - n), created(30 - n)])).insertId;
    const appId = (await execute(
      `INSERT INTO applications (organization_id, vacancy_id, applicant_id, stage, exam_date, exam_score, selection_note, selected_by, selected_at, rejection_reason, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      [orgId, vac, apId, stage, ['EXAMINATION', 'SELECTED'].includes(stage) ? addDays(today, -5) : null, stage === 'EXAMINATION' ? '78.00' : stage === 'SELECTED' ? '86.50' : null,
        stage === 'SELECTED' ? note : null, stage === 'SELECTED' ? recruiter : null, stage === 'SELECTED' ? now : null, stage === 'REJECTED' ? note : null,
        created(30 - n), now])).insertId;
    const path = { APPLIED: ['APPLIED'], SCREENING: ['APPLIED', 'SCREENING'], INTERVIEW: ['APPLIED', 'INTERVIEW'], EXAMINATION: ['APPLIED', 'INTERVIEW', 'EXAMINATION'],
      SELECTED: ['APPLIED', 'INTERVIEW', 'EXAMINATION', 'SELECTED'], REJECTED: ['APPLIED', 'INTERVIEW', 'REJECTED'] }[stage]!;
    for (let k = 0; k < path.length; k++) {
      await execute('INSERT INTO application_events (application_id, from_stage, to_stage, note, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        [appId, k ? path[k - 1] : null, path[k], k === path.length - 1 ? note : null, recruiter, created(30 - n - k * 3 < 0 ? 0 : 30 - n - k * 3)]);
    }
    if (path.includes('INTERVIEW')) {
      const upcoming = stage === 'INTERVIEW' && first === 'Tariq';
      const when = upcoming ? `${addDays(today, 3)} 14:00:00` : `${addDays(today, -8)} 10:00:00`;
      const ivId = (await execute(
        `INSERT INTO interviews (application_id, scheduled_at, duration_minutes, mode, location, panel, status, created_by, created_at) VALUES (?, ?, 45, 'IN_PERSON', 'Plant meeting room', ?, ?, ?, ?)`,
        [appId, when, 'Production supervisor, recruitment officer', upcoming ? 'SCHEDULED' : 'COMPLETED', recruiter, now])).insertId;
      if (!upcoming) {
        const sc = { INTERVIEW: 4, EXAMINATION: 4, SELECTED: 5, REJECTED: 3 }[stage] || 3;
        for (const [evaluator, delta] of [[supervisor, 0], [recruiter, -1]] as [number, number][]) {
          await execute(`INSERT INTO interview_evaluations (interview_id, evaluator_id, score, recommendation, strengths, concerns, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [ivId, evaluator, Math.max(1, sc + delta), sc + delta >= 4 ? 'HIRE' : sc + delta === 3 ? 'MAYBE' : 'NO_HIRE', 'Relevant line experience', stage === 'REJECTED' ? 'Shift availability' : null, now]);
        }
      }
    }
  }

  // ---------------------------------------------------------------- safety
  const hazard = async (d: number | null, location: string, title: string, type: string, l: number, s: number, status: string, controls: string | null, days: number, reporter: number) => {
    const id = (await execute(
      `INSERT INTO safety_hazards (organization_id, department_id, location, title, description, hazard_type, likelihood, severity, risk_score, controls, status, reported_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [orgId, d, location, title, type, l, s, riskScore(l, s), controls, status, reporter, created(days), now])).insertId;
    return id;
  };
  const hConveyor = await hazard(dProd.id, 'Line 2 conveyor', 'Unguarded pinch point on conveyor return', 'MECHANICAL', 4, 5, 'OPEN', null, 6, employeeUser);
  const hCrossing = await hazard(dWh.id, 'Dock door 3', 'Forklift and pedestrian crossing without marked walkway', 'PHYSICAL', 3, 4, 'OPEN', 'Speed limit sign', 40, safetyOfficer);
  const hSacks = await hazard(dProd.id, 'Raw material store', 'Manual lifting of 25 kg sacks', 'ERGONOMIC', 4, 3, 'OPEN', null, 90, supervisor);
  await hazard(dProd.id, 'Wash bay', 'Wet floor near wash bay', 'PHYSICAL', 3, 2, 'CONTROLLED', 'Drainage mat and wet-floor signs', 120, employeeUser);
  await hazard(dWh.id, 'Chemical cage', 'Poor ventilation in chemical storage', 'CHEMICAL', 2, 4, 'OPEN', 'Doors kept open during use', 30, safetyOfficer);
  await hazard(null, 'Head office, room 2', 'Exposed cable under desks', 'ELECTRICAL', 2, 3, 'CLOSED', 'Cable trays fitted', 200, hrDirector);
  // A full risk assessment for the crossing: controls bring 12 down to 6.
  await execute(
    `INSERT INTO safety_risk_assessments (hazard_id, assessed_on, likelihood, severity, risk_score, existing_controls, additional_controls, residual_likelihood, residual_severity,
       residual_score, next_review_on, assessed_by, created_at) VALUES (?, ?, 3, 4, 12, 'Speed limit sign', 'Painted walkway, barrier and convex mirror', 2, 3, 6, ?, ?, ?)`,
    [hCrossing, addDays(today, -20), addDays(today, -20 + reviewIntervalDays(riskLevel(6))), safetyOfficer, now]);

  const action = async (srcType: string, srcId: number, desc: string, owner: number, due: string, status: string, completedBy: number | null, verifiedBy: number | null) =>
    execute(
      `INSERT INTO corrective_actions (organization_id, source_type, source_id, description, owner_user_id, due_date, status, completion_note, completed_by, completed_at,
         verified_by, verified_at, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [orgId, srcType, srcId, desc, owner, due, status, completedBy ? 'Done as described' : null, completedBy, completedBy ? now : null, verifiedBy, verifiedBy ? now : null,
        safetyOfficer, now, now]);
  await action('HAZARD', hConveyor, 'Fit fixed guard to the conveyor return roller', supervisor, addDays(today, 7), 'OPEN', null, null);
  await action('HAZARD', hCrossing, 'Paint pedestrian walkway and install barrier at dock door 3', supervisor, addDays(today, -5), 'OPEN', null, null);

  const incident = async (type: string, days: number, d: number | null, location: string, desc: string, sev: string, injured: number | null, injury: string | null,
    lost: number, status: string, root: string | null, hazardId: number | null) => {
    const occurred = `${addDays(today, -days)} ${String(7 + (days % 9)).padStart(2, '0')}:${String((days * 7) % 60).padStart(2, '0')}:00`;
    const id = (await execute(
      `INSERT INTO safety_incidents (organization_id, incident_no, incident_type, occurred_at, department_id, location, description, severity, injured_employee_id, injury_type, lost_days,
         hazard_id, status, reported_by, investigator_id, root_cause, investigated_at, closed_by, closed_at, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      [orgId, `TMP-${days}-${type}`, type, occurred, d, location, desc, sev, injured, injury, lost, hazardId, status, supervisor, root ? safetyOfficer : null, root,
        root ? now : null, status === 'CLOSED' ? safetyOfficer : null, status === 'CLOSED' ? now : null, occurred, now])).insertId;
    await execute('UPDATE safety_incidents SET incident_no = ? WHERE id = ?', [`INC-${occurred.slice(0, 4)}-${String(id).padStart(5, '0')}`, id]);
    return id;
  };
  const iSprain = await incident('ACCIDENT', 150, dWh.id, 'Loading dock', 'Operative slipped stepping down from the dock edge and sprained an ankle.', 'MODERATE', wh[2].id,
    'Ankle sprain', 4, 'CLOSED', 'No step at the dock edge; operatives jump down.', null);
  await action('INCIDENT', iSprain, 'Install a fixed step with handrail at the dock edge', supervisor, addDays(today, -120), 'VERIFIED', supervisor, safetyOfficer);
  const iCut = await incident('ACCIDENT', 45, dProd.id, 'Line 1 packing', 'Cut to the hand while clearing a jammed carton blade.', 'MINOR', prod[4].id, 'Laceration', 0,
    'ACTION_REQUIRED', 'Blade guard removed to clear jams; no lock-out procedure used.', null);
  await action('INCIDENT', iCut, 'Write and brief a lock-out procedure for jam clearing', safetyOfficer, addDays(today, -10), 'DONE', safetyOfficer, null);
  await action('INCIDENT', iCut, 'Issue cut-resistant gloves to packing staff', supervisor, addDays(today, 5), 'OPEN', null, null);
  await incident('ACCIDENT', 4, dProd.id, 'Line 2 conveyor', 'Finger caught at the conveyor return roller; bruising, no fracture.', 'MODERATE', prod[8].id, 'Crush injury', 2,
    'REPORTED', null, hConveyor);
  for (const [days, d, loc, desc, hz] of [
    [300, dWh.id, 'Dock door 3', 'Forklift reversed near a pedestrian who stepped out from behind racking.', hCrossing],
    [210, dProd.id, 'Line 1', 'Pallet of film rolls leaned and nearly fell from the mezzanine edge.', null],
    [130, dWh.id, 'Aisle 4', 'Pallet left in aisle; forklift braked hard to avoid it.', null],
    [75, dProd.id, 'Wash bay', 'Operator slipped on a wet floor but did not fall.', null],
    [33, dWh.id, 'Dock door 3', 'Pedestrian crossed in front of a moving forklift.', hCrossing],
    [12, dProd.id, 'Raw material store', 'Sack split while being lifted; worker strained but not injured.', hSacks],
    [2, dProd.id, 'Line 2 conveyor', 'Sleeve caught briefly on the conveyor return roller.', hConveyor],
  ] as [number, number, string, string, number | null][]) {
    await incident('NEAR_MISS', days, d, loc, desc, 'MINOR', null, null, 0, days > 100 ? 'CLOSED' : days > 20 ? 'UNDER_INVESTIGATION' : 'REPORTED', days > 20 ? 'Recorded in hazard review' : null, hz);
  }
  await incident('PROPERTY_DAMAGE', 95, dWh.id, 'Racking bay 12', 'Forklift mast struck an upright; upright bent, bay unloaded.', 'MODERATE', null, null, 0, 'CLOSED',
    'Rack upright not protected; tight turning space.', null);

  // Monthly workplace inspections for the last six months, one failed; the next one is scheduled.
  for (let m = 6; m >= 1; m--) {
    const date = addDays(today, -m * 30);
    const fail = m === 2;
    const id = (await execute(
      `INSERT INTO safety_inspections (organization_id, department_id, location, inspection_type, scheduled_on, inspector_id, status, result, findings, completed_at, created_by, created_at)
       VALUES (?, ?, 'Main plant', 'Monthly workplace inspection', ?, ?, 'COMPLETED', ?, ?, ?, ?, ?)`,
      [orgId, m % 2 ? dProd.id : dWh.id, date, safetyOfficer, fail ? 'FAIL' : m === 4 ? 'PASS_WITH_FINDINGS' : 'PASS',
        fail ? 'Two fire extinguishers past service date; emergency exit partly blocked by pallets.' : m === 4 ? 'First-aid kit missing plasters.' : null,
        `${date} 15:00:00`, safetyOfficer, now])).insertId;
    if (fail) {
      await action('INSPECTION', id, 'Service fire extinguishers FE-04 and FE-07', safetyOfficer, addDays(date, 7), 'VERIFIED', safetyOfficer, hrDirector);
      await action('INSPECTION', id, 'Clear and mark the emergency exit route at the warehouse', supervisor, addDays(date, 2), 'VERIFIED', supervisor, safetyOfficer);
    }
  }
  await execute(`INSERT INTO safety_inspections (organization_id, department_id, location, inspection_type, scheduled_on, inspector_id, status, created_by, created_at)
                 VALUES (?, ?, 'Main plant', 'Monthly workplace inspection', ?, ?, 'SCHEDULED', ?, ?)`, [orgId, dProd.id, addDays(today, 7), safetyOfficer, safetyOfficer, now]);

  // Protective equipment and issues.
  const ppe = async (code: string, name: string, cat: string, months: number, stock: number) => (await execute(
    `INSERT INTO protective_equipment (organization_id, code, name, category, replacement_months, stock_quantity, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`,
    [orgId, code, name, cat, months, stock, now, now])).insertId;
  const eBoots = await ppe('BOOTS', 'Safety boots S3', 'Foot protection', 12, 25);
  const eVest = await ppe('HIVIS', 'High-visibility vest', 'Body protection', 6, 40);
  const eGlasses = await ppe('GLASSES', 'Safety glasses', 'Eye protection', 6, 30);
  await ppe('EARS', 'Ear defenders', 'Hearing protection', 12, 15);
  await ppe('GLOVES', 'Cut-resistant gloves', 'Hand protection', 3, 8);
  let issued = 0;
  for (const p of [...prod.slice(0, 20), ...wh]) {
    const offset = 30 + ((p.id * 53) % 330);
    for (const [eq, months] of [[eBoots, 12], [p.department_id === dWh.id ? eVest : eGlasses, 6]] as [number, number][]) {
      const on = addDays(today, -offset);
      await execute(`INSERT INTO protective_equipment_issues (organization_id, equipment_id, employee_id, quantity, size, issued_on, replace_by, issued_by, created_at)
                     VALUES (?, ?, ?, 1, NULL, ?, ?, ?, ?)`, [orgId, eq, p.id, on, addMonths(on, months), safetyOfficer, now]);
      issued++;
    }
  }
  console.log(`Demo modules: 5 courses, ${certs} certificates, 8 applicants, 6 hazards, 11 incidents, ${issued} equipment issues.`);
}
