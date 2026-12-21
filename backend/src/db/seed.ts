import { syncRbac } from '../core/rbacSync';
import { hashPassword, encryptField, randomToken, sha256 } from '../core/crypto';
import { query, queryOne, execute, nowSql, closePool } from './pool';
import { migrate } from './migrate';
import { addDays, eachDate, weekday, localToUtcMs, msToSql } from '../domain/time';
import { processAttendance } from '../modules/attendanceService';
import { seedModulesDemo } from './seedModules';
import { seedWorkDemo } from './seedWork';

/**
 * Seeds roles, permissions and the first administrator. Safe to re-run: roles and
 * permissions are synced, existing users are left alone.
 *   npm run seed                 roles + admin
 *   npm run seed -- --demo       also a demo organization with 90 days of history
 *   npm run seed -- --reset-admin   new temporary admin password (account recovery)
 */
async function createUser(username: string, displayName: string, password: string, roles: string[], scopes: { org: number | null; dept?: number | null }[], employeeId: number | null = null, mustChange = true) {
  const exists = await queryOne<any>('SELECT id FROM users WHERE username = ?', [username]);
  if (exists) return exists.id;
  const now = nowSql();
  const r = await execute(
    `INSERT INTO users (username, display_name, password_hash, employee_id, status, must_change_password, created_at, updated_at) VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?, ?)`,
    [username, displayName, await hashPassword(password), employeeId, mustChange ? 1 : 0, now, now]);
  for (const code of roles) await execute('INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE code = ?', [r.insertId, code]);
  for (const s of scopes) await execute('INSERT INTO user_scope_assignments (user_id, organization_id, department_id) VALUES (?, ?, ?)', [r.insertId, s.org, s.dept || null]);
  return r.insertId;
}

// Small deterministic PRNG so demo data is the same on every machine.
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const FIRST = ['Amina', 'Daniel', 'Sara', 'Yusuf', 'Lena', 'Omar', 'Grace', 'Ivan', 'Mei', 'Carlos', 'Fatima', 'John', 'Priya', 'Ali', 'Nora',
  'Samuel', 'Hana', 'Peter', 'Leila', 'David', 'Rosa', 'Tomas', 'Aisha', 'Ben', 'Elena', 'Kofi', 'Mira', 'Hugo', 'Zara', 'Noah'];
const LAST = ['Haddad', 'Kim', 'Mensah', 'Novak', 'Silva', 'Tanaka', 'Okafor', 'Rossi', 'Khan', 'Berg', 'Ahmed', 'Costa', 'Lopez', 'Ivanova', 'Park'];

async function seedDemo(password: string) {
  const existing = await queryOne<any>("SELECT id FROM organizations WHERE code = 'DEMO'");
  if (existing) {
    console.log('Demo organization already exists; skipping demo data.');
    return;
  }
  const rand = rng(42);
  const now = nowSql();
  const today = new Date().toISOString().slice(0, 10);
  const histFrom = addDays(today, -90);

  const orgId = (await execute(
    `INSERT INTO organizations (code, name, legal_name, industry, timezone, currency, employee_no_prefix, next_employee_no, status, created_at, updated_at)
     VALUES ('DEMO', 'Demo Manufacturing Co.', 'Demo Manufacturing Company Ltd.', 'Manufacturing', 'UTC', 'USD', 'DM', 1, 'ACTIVE', ?, ?)`, [now, now])).insertId;
  const branch = async (code: string, name: string) => (await execute(
    "INSERT INTO branches (organization_id, code, name, status, created_at, updated_at) VALUES (?, ?, ?, 'ACTIVE', ?, ?)", [orgId, code, name, now, now])).insertId;
  const plant = await branch('PLANT1', 'Main Plant');
  const office = await branch('HQ', 'Head Office');
  const cc = async (code: string, name: string) => (await execute('INSERT INTO cost_centers (organization_id, code, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', [orgId, code, name, now, now])).insertId;
  const dept = async (code: string, name: string, br: number, cost: number, minStaff: number, budget: string) => (await execute(
    `INSERT INTO departments (organization_id, branch_id, cost_center_id, code, name, annual_budget, min_daily_staff, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`, [orgId, br, cost, code, name, budget, minStaff, now, now])).insertId;
  const dProd = await dept('PROD', 'Production', plant, await cc('CC-PROD', 'Production'), 12, '900000.00');
  const dWh = await dept('WH', 'Warehouse', plant, await cc('CC-WH', 'Logistics'), 4, '300000.00');
  const dHr = await dept('HR', 'Human Resources', office, await cc('CC-ADM', 'Administration'), 0, '200000.00');
  const dFin = await dept('FIN', 'Finance', office, await cc('CC-FIN', 'Finance'), 0, '200000.00');
  const grade = async (code: string, name: string) => (await execute('INSERT INTO job_grades (organization_id, code, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', [orgId, code, name, now, now])).insertId;
  const g1 = await grade('G1', 'Operative');
  const g2 = await grade('G2', 'Specialist');
  const g3 = await grade('G3', 'Manager');
  const pos = async (code: string, title: string, d: number, g: number) => (await execute(
    'INSERT INTO positions (organization_id, department_id, job_grade_id, code, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [orgId, d, g, code, title, now, now])).insertId;
  const pOp = await pos('OP', 'Machine Operator', dProd, g1);
  const pSup = await pos('SUP', 'Shift Supervisor', dProd, g3);
  const pWh = await pos('WHO', 'Warehouse Operative', dWh, g1);
  const pHr = await pos('HRO', 'HR Officer', dHr, g2);
  const pAcc = await pos('ACC', 'Accountant', dFin, g2);

  const year = Number(today.slice(0, 4));
  for (const [md, name] of [['01-01', "New Year's Day"], ['05-01', 'Labour Day'], ['12-25', 'Christmas Day']]) {
    for (const y of [year - 1, year, year + 1]) await execute('INSERT INTO holidays (organization_id, holiday_date, name, paid) VALUES (?, ?, ?, 1)', [orgId, `${y}-${md}`, name]);
  }

  const shift = async (code: string, name: string, type: string, start: string, end: string, brk: number, skill: string | null) => (await execute(
    `INSERT INTO shift_templates (organization_id, code, name, shift_type, start_time, end_time, break_minutes, grace_minutes, required_skill, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 5, ?, 'ACTIVE', ?, ?)`, [orgId, code, name, type, start, end, brk, skill, now, now])).insertId;
  const sDay = await shift('DAY', 'Day shift', 'DAY', '08:00:00', '17:00:00', 60, null);
  const sOffice = await shift('OFFICE', 'Office hours', 'DAY', '09:00:00', '17:30:00', 30, null);
  await shift('NIGHT', 'Night shift', 'NIGHT', '22:00:00', '06:00:00', 30, null);
  await shift('FORK', 'Forklift day shift', 'DAY', '07:00:00', '15:30:00', 30, 'FORKLIFT');

  const lt = async (code: string, name: string, cat: string, paid: number, ent: string, appr = 1) => (await execute(
    `INSERT INTO leave_types (organization_id, code, name, category, paid, annual_entitlement, requires_approval, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?)`,
    [orgId, code, name, cat, paid, ent, appr, now])).insertId;
  const ltAnnual = await lt('AL', 'Annual leave', 'ANNUAL', 1, '21');
  const ltSick = await lt('SL', 'Sick leave', 'SICK', 1, '10');
  await lt('CL', 'Casual leave', 'CASUAL', 1, '5');
  await lt('EL', 'Emergency leave', 'EMERGENCY', 1, '3');
  await lt('ML', 'Maternity leave', 'MATERNITY', 1, '90');
  await lt('PL', 'Parental leave', 'PARENTAL', 1, '10');
  const ltUnpaid = await lt('UL', 'Unpaid leave', 'UNPAID', 0, '0');

  const comp = async (code: string, name: string, kind: string, method: string, value: string, taxable: number) => (await execute(
    `INSERT INTO salary_components (organization_id, code, name, kind, calc_method, default_value, taxable, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?)`,
    [orgId, code, name, kind, method, value, taxable, now])).insertId;
  const cTransport = await comp('TRANSPORT', 'Transport allowance', 'ALLOWANCE', 'FIXED', '100', 0);
  const cHousing = await comp('HOUSING', 'Housing allowance', 'ALLOWANCE', 'PERCENT_OF_BASIC', '10', 1);
  const cPension = await comp('PENSION', 'Pension contribution', 'DEDUCTION', 'PERCENT_OF_BASIC', '5', 0);
  for (const [lo, hi, rate] of [['0', '1000', '0'], ['1000', '3000', '0.10'], ['3000', '6000', '0.20'], ['6000', null, '0.30']]) {
    await execute('INSERT INTO tax_rules (organization_id, name, lower_bound, upper_bound, rate, effective_from) VALUES (?, ?, ?, ?, ?, ?)',
      [orgId, 'Demo monthly income tax', lo, hi, rate, `${year - 1}-01-01`]);
  }

  // Employees: hired before the history window so the forecast has a stable base.
  const people: any[] = [];
  const plan: [number, number, number, string, string, number][] = [
    // dept, position, count, category, pay basis, base rate
    [dProd, pOp, 22, 'FULL_TIME', 'MONTHLY', 2400],
    [dProd, pSup, 2, 'PERMANENT', 'MONTHLY', 4200],
    [dWh, pWh, 8, 'FULL_TIME', 'DAILY', 95],
    [dWh, pWh, 2, 'CASUAL', 'HOURLY', 13],
    [dHr, pHr, 3, 'PERMANENT', 'MONTHLY', 3600],
    [dFin, pAcc, 3, 'PERMANENT', 'MONTHLY', 3900],
  ];
  let n = 0;
  for (const [d, p, count, cat, basis, rate] of plan) {
    for (let k = 0; k < count; k++) {
      n++;
      const first = FIRST[(n * 7) % FIRST.length];
      const last = LAST[(n * 11) % LAST.length];
      const hire = addDays(histFrom, -(200 + Math.floor(rand() * 1500)));
      const no = `DM${String(n).padStart(6, '0')}`;
      const id = (await execute(
        `INSERT INTO employees (organization_id, employee_no, first_name, last_name, national_id_enc, email, phone, branch_id, department_id, position_id,
           employment_category, hire_date, status, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 1, ?, ?)`,
        [orgId, no, first, last, encryptField(`ID${100000 + n * 37}`), `${first}.${last}${n}@demo.local`.toLowerCase(), `+1-555-01${String(n).padStart(2, '0')}`,
          d === dHr || d === dFin ? office : plant, d, p, cat, hire, now, now])).insertId;
      await execute(`INSERT INTO employee_assignments (employee_id, branch_id, department_id, position_id, effective_from, reason, created_at) VALUES (?, ?, ?, ?, ?, 'HIRE', ?)`,
        [id, d === dHr || d === dFin ? office : plant, d, p, hire, now]);
      await execute(`INSERT INTO employee_status_history (employee_id, new_status, effective_date, reason, created_at) VALUES (?, 'ACTIVE', ?, 'Hired', ?)`, [id, hire, now]);
      await execute(`INSERT INTO employee_contracts (employee_id, employment_category, start_date, pay_basis, base_rate, currency, hours_per_week, status, created_at)
        VALUES (?, ?, ?, ?, ?, 'USD', ?, 'ACTIVE', ?)`, [id, cat, hire, basis, rate.toFixed(2), basis === 'HOURLY' ? '30' : '40', now]);
      if (basis === 'MONTHLY') {
        for (const c of [cTransport, cHousing, cPension]) {
          await execute('INSERT INTO employee_salary_assignments (employee_id, component_id, effective_from, created_at) VALUES (?, ?, ?, ?)', [id, c, hire, now]);
        }
      }
      if (d === dWh && k < 4) await execute("INSERT INTO employee_skills (employee_id, skill_code, level) VALUES (?, 'FORKLIFT', 3)", [id]);
      people.push({ id, dept: d, shift: d === dHr || d === dFin ? sOffice : sDay, no, first, last, lateProne: n % 9 === 0, absentProne: n === 5 });
    }
  }
  await execute('UPDATE organizations SET next_employee_no = ? WHERE id = ?', [n + 1, orgId]);
  const supervisor = people.find((p) => p.dept === dProd && p.no === 'DM000023')!;
  await execute('UPDATE employees SET supervisor_id = ? WHERE department_id = ? AND id <> ?', [supervisor.id, dProd, supervisor.id]);

  // A loan and some approved leave inside the history window.
  await execute(`INSERT INTO employee_loans (employee_id, principal, monthly_installment, outstanding, start_date, status, created_at) VALUES (?, '1200.00', '200.00', '1200.00', ?, 'ACTIVE', ?)`,
    [people[1].id, histFrom, now]);

  // Device registered for the plant gate.
  const devSecret = randomToken(24);
  const deviceId = (await execute(
    `INSERT INTO attendance_devices (organization_id, device_code, name, device_type, protocol, location, branch_id, secret_hash, status, created_at, updated_at)
     VALUES (?, 'GATE-01', 'Plant gate RFID reader', 'RFID', 'HTTP', 'Main gate', ?, ?, 'ACTIVE', ?, ?)`, [orgId, plant, sha256(devSecret), now, now])).insertId;

  // 90 days of schedules and clock events (weekdays). Absences cluster on Mondays and Fridays.
  const dates = eachDate(histFrom, addDays(today, -1)).filter((d) => ![0, 6].includes(weekday(d)));
  const leaveDays = new Map<number, Set<string>>();
  const leaveSpecs: [number, number, number, number][] = [[2, ltAnnual, 20, 4], [7, ltSick, 35, 2], [12, ltUnpaid, 50, 1], [30, ltAnnual, 60, 5]];
  for (const [pi, typeId, offset, len] of leaveSpecs) {
    const p = people[pi];
    const span = dates.slice(offset, offset + len);
    const start = span[0];
    const end = span[span.length - 1];
    await execute(
      `INSERT INTO leave_requests (organization_id, employee_id, leave_type_id, start_date, end_date, days, reason, status, requested_by, decided_by, decided_at, version, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'Demo data', 'APPROVED', 1, 1, ?, 2, ?)`, [orgId, p.id, typeId, start, end, len.toFixed(2), now, now]);
    leaveDays.set(p.id, new Set(span));
  }
  const events: any[][] = [];
  let seq = 1;
  for (const d of dates) {
    const wd = weekday(d);
    for (const p of people) {
      await execute(
        `INSERT INTO shift_assignments (organization_id, employee_id, shift_template_id, work_date, status, source, created_at, updated_at) VALUES (?, ?, ?, ?, 'APPROVED', 'MANUAL', ?, ?)`,
        [orgId, p.id, p.shift, d, now, now]);
      if (leaveDays.has(p.id) && leaveDays.get(p.id)!.has(d)) continue;
      let pAbsent = 0.025 + (wd === 1 || wd === 5 ? 0.03 : 0) + (p.absentProne ? 0.25 : 0);
      if (d > addDays(today, -30)) pAbsent += 0.01; // a slight recent rise for the forecast to pick up
      if (rand() < pAbsent) continue;
      const startHm = p.shift === sOffice ? 9 * 60 : 8 * 60;
      const endHm = p.shift === sOffice ? 17 * 60 + 30 : 17 * 60;
      let inMin = startHm - 12 + Math.floor(rand() * 15);
      if (rand() < (p.lateProne ? 0.35 : 0.04)) inMin = startHm + 6 + Math.floor(rand() * 40);
      let outMin = endHm + Math.floor(rand() * 10);
      if (rand() < 0.12) outMin = endHm + 30 + Math.floor(rand() * 120); // overtime
      if (rand() < 0.02) outMin = endHm - 30 - Math.floor(rand() * 60); // left early
      const at = (m: number) => msToSql(localToUtcMs(d, `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`, 'UTC'));
      const onDevice = p.shift === sDay;
      const missingOut = rand() < 0.01;
      for (const [type, t] of [['IN', at(inMin)], ...(missingOut ? [] : [['OUT', at(outMin)]])] as [string, string][]) {
        events.push([orgId, p.id, type, t, onDevice ? 'RFID' : 'WEB', onDevice ? deviceId : null, onDevice ? seq++ : null,
          sha256(`${p.id}|${type}|${t.slice(0, 16)}`), null, now]);
      }
    }
  }
  for (let k = 0; k < events.length; k += 500) {
    const chunk = events.slice(k, k + 500);
    await execute(
      `INSERT INTO attendance_events (organization_id, employee_id, event_type, event_time, source, device_id, device_sequence, dedupe_key, recorded_by, created_at)
       VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`, chunk.flat());
  }
  await execute('UPDATE attendance_devices SET last_sequence = ?, last_seen_at = ? WHERE id = ?', [seq - 1, now, deviceId]);
  console.log(`Demo: ${people.length} employees, ${events.length} attendance events over ${dates.length} working days.`);
  const t0 = Date.now();
  await processAttendance(orgId, histFrom, addDays(today, -1));
  console.log(`Demo: attendance processed in ${((Date.now() - t0) / 1000).toFixed(1)}s.`);

  // Two closed months of payroll periods plus the current one.
  const monthStart = (offset: number) => {
    const dt = new Date(Date.UTC(year, Number(today.slice(5, 7)) - 1 + offset, 1));
    return dt.toISOString().slice(0, 10);
  };
  for (const off of [-2, -1, 0]) {
    const s = monthStart(off);
    const e = addDays(monthStart(off + 1), -1);
    await execute("INSERT INTO payroll_periods (organization_id, code, start_date, end_date, pay_date, status, created_at) VALUES (?, ?, ?, ?, ?, 'OPEN', ?)",
      [orgId, s.slice(0, 7), s, e, e, now]);
  }
  await execute(`INSERT INTO payroll_adjustments (organization_id, employee_id, period_id, kind, code, description, amount, taxable, created_by, created_at)
    SELECT ?, ?, id, 'EARNING', 'BONUS', 'Quality bonus', '250.00', 1, 1, ? FROM payroll_periods WHERE organization_id = ? ORDER BY start_date DESC LIMIT 1 OFFSET 1`,
  [orgId, people[0].id, now, orgId]);

  // Demo users, one per main role. All must change password at first sign-in.
  const hrEmp = people.find((p) => p.dept === dHr)!;
  const finEmp = people.find((p) => p.dept === dFin)!;
  const users: [string, string, string[], { org: number; dept?: number }[], number | null][] = [
    ['hr.director', 'HR Director', ['HR_DIRECTOR'], [{ org: orgId }], hrEmp.id],
    ['payroll.officer', 'Payroll Officer', ['PAYROLL_OFFICER'], [{ org: orgId }], null],
    ['finance.manager', 'Finance Manager', ['FINANCE_MANAGER'], [{ org: orgId }], finEmp.id],
    ['attendance.officer', 'Attendance Officer', ['ATTENDANCE_OFFICER'], [{ org: orgId }], null],
    ['prod.supervisor', `${supervisor.first} ${supervisor.last}`, ['DEPARTMENT_MANAGER'], [{ org: orgId, dept: dProd }], supervisor.id],
    ['auditor', 'Internal Auditor', ['AUDITOR'], [{ org: orgId }], null],
    ['employee', `${people[0].first} ${people[0].last}`, ['EMPLOYEE'], [{ org: orgId }], people[0].id],
  ];
  for (const [u, dn, roles, scopes, emp] of users) await createUser(u, dn, password, roles, scopes.map((s) => ({ org: s.org, dept: s.dept })), emp, false);
  console.log(`Demo device GATE-01 secret (shown once): ${devSecret}`);
}

async function main() {
  const args = process.argv.slice(2);
  await migrate((m) => console.log(`[migrate] ${m}`));
  await syncRbac();
  console.log('Roles and permissions synced.');

  const adminPw = process.env.ILWMS_ADMIN_PASSWORD || `Adm1n-${randomToken(9)}`;
  // The built-in administrator's sign-in name; set ILWMS_ADMIN_USERNAME in .env after renaming the account.
  const adminUser = process.env.ILWMS_ADMIN_USERNAME || 'admin';
  const admin = await queryOne<any>('SELECT id FROM users WHERE username = ?', [adminUser]);
  if (!admin) {
    await createUser(adminUser, 'System Administrator', adminPw, ['SYSTEM_ADMIN'], [{ org: null }]);
    console.log(`Created user "${adminUser}" with temporary password: ${adminPw}`);
    console.log('The password must be changed at first sign-in.');
  } else if (args.includes('--reset-admin')) {
    await execute("UPDATE users SET password_hash = ?, must_change_password = 1, failed_attempts = 0, locked_until = NULL, status = 'ACTIVE' WHERE id = ?",
      [await hashPassword(adminPw), admin.id]);
    await execute('INSERT INTO audit_logs (user_id, action, entity_type, entity_id, created_at) VALUES (NULL, ?, ?, ?, ?)', ['ADMIN_RECOVERY', 'user', String(admin.id), nowSql()]);
    console.log(`Admin password reset. Temporary password: ${adminPw}`);
  }
  if (args.includes('--demo')) {
    const demoPw = process.env.ILWMS_DEMO_PASSWORD || 'Demo-pass-2026';
    await seedDemo(demoPw);
    await seedModulesDemo(demoPw, createUser);
    await seedWorkDemo(demoPw, createUser);
    console.log(`Demo users (hr.director, payroll.officer, finance.manager, attendance.officer, prod.supervisor, auditor, employee, recruiter, training.manager, safety.officer, project.manager, contractor.manager) use password: ${demoPw}`);
  }
  const counts = await query<any>('SELECT (SELECT COUNT(*) FROM roles) AS roles, (SELECT COUNT(*) FROM permissions) AS permissions, (SELECT COUNT(*) FROM users) AS users');
  console.log(counts[0]);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => closePool());
