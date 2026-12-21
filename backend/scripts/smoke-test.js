/* End-to-end smoke test against a running server seeded with --demo.
 * Usage: node scripts/smoke-test.js [baseUrl]
 * Exercises auth, RBAC, employees, attendance, leave, payroll lifecycle, immutability and AI.
 * It changes data in the demo organization (creates an employee, leave, payroll runs).
 */
const http = require('http');
const { URL } = require('url');

// Reads backend/.env like the server does, so a renamed admin account is picked up.
const fs = require('fs');
const envFile = require('path').join(__dirname, '..', '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const BASE = process.argv[2] || 'http://localhost:3000/api/v1';
const ADMIN_USER = process.env.ILWMS_ADMIN_USERNAME || 'admin';
const DEMO_PW = process.env.ILWMS_DEMO_PASSWORD || 'Demo-pass-2026';
const ADMIN_PW = process.env.ILWMS_ADMIN_PASSWORD || 'Admin-pass-2026';
let failures = 0;

// RFC 6238 codes, written here independently of the server's implementation.
function totpAt(secretB32, step) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0; let value = 0; const bytes = [];
  for (const ch of secretB32) { value = (value << 5) | alphabet.indexOf(ch); bits += 5; if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8; } }
  const msg = Buffer.alloc(8); msg.writeUInt32BE(Math.floor(step / 0x100000000), 0); msg.writeUInt32BE(step % 0x100000000, 4);
  const h = require('crypto').createHmac('sha1', Buffer.from(bytes)).update(msg).digest();
  const o = h[19] & 15;
  return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1000000).padStart(6, '0');
}
const nowStep = () => Math.floor(Date.now() / 30000);

// The server allows 20 sign-in attempts a minute per address; this test signs in more often
// than that, so a 429 on a sign-in endpoint waits for the window to reset and retries once.
async function call(method, path, opts = {}) {
  const r = await rawCall(method, path, opts);
  if (r.status === 429 && path.startsWith('/auth/') && !opts.noRetry) {
    console.log('  ...  sign-in rate limit reached, waiting 61 s');
    await new Promise((res) => setTimeout(res, 61000));
    return rawCall(method, path, opts);
  }
  return r;
}

function rawCall(method, path, { token, body, org, headers = {} } = {}) {
  const url = new URL(BASE + path);
  const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname, port: url.port, path: url.pathname + url.search, method,
      headers: {
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(org ? { 'X-Org-Id': String(org) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (e) { json = text; }
        resolve({ status: res.statusCode, body: json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function check(name, cond, extra) {
  if (cond) console.log(`  ok   ${name}`);
  else { failures++; console.log(`  FAIL ${name}`, extra !== undefined ? JSON.stringify(extra).slice(0, 400) : ''); }
}

async function login(username, password) {
  const r = await call('POST', '/auth/login', { body: { username, password } });
  if (r.status !== 200) throw new Error(`login ${username} failed: ${JSON.stringify(r.body)}`);
  return r.body.accessToken;
}

(async () => {
  const t0 = Date.now();
  console.log(`Smoke test against ${BASE}`);
  const health = await call('GET', '/health');
  check('health endpoint reports database up', health.status === 200 && health.body.ok, health.body);

  console.log('Authentication and authorization');
  const bad = await call('POST', '/auth/login', { body: { username: ADMIN_USER, password: 'wrong-password-1' } });
  check('wrong password is rejected with 401', bad.status === 401, bad.body);
  const noAuth = await call('GET', '/employees');
  check('API without token returns 401', noAuth.status === 401);
  const admin = await login(ADMIN_USER, ADMIN_PW);
  const me = await call('GET', '/auth/me', { token: admin });
  const org = me.body.organizations.find((o) => o.code === 'DEMO');
  check('admin sees the demo organization', !!org, me.body);
  const O = org.id;

  const hr = await login('hr.director', DEMO_PW);
  const payroll = await login('payroll.officer', DEMO_PW);
  const finance = await login('finance.manager', DEMO_PW);
  const sup = await login('prod.supervisor', DEMO_PW);
  const emp = await login('employee', DEMO_PW);

  const empPayroll = await call('GET', '/payroll/runs', { token: emp, org: O });
  check('employee cannot read payroll (403)', empPayroll.status === 403, empPayroll.body);
  const otherOrg = await call('GET', '/employees', { token: hr, org: 999999 });
  check('user cannot select another organization (403)', otherOrg.status === 403, otherOrg.body);
  const supList = await call('GET', '/employees?pageSize=200', { token: sup, org: O });
  const depts = new Set(supList.body.data.map((e) => e.departmentName));
  check('department manager only sees own department', depts.size === 1 && depts.has('Production'), Array.from(depts));

  console.log('Employees');
  const created = await call('POST', '/employees', { token: hr, org: O, body: {
    firstName: 'Test', lastName: 'Hire', employmentCategory: 'FULL_TIME', hireDate: '2026-01-05', nationalId: 'X1234567',
    departmentId: supList.body.data[0].departmentId, contract: { payBasis: 'MONTHLY', baseRate: '2500.00' },
    emergencyContact: { name: 'Next Of Kin', phone: '+1-555-0000' } } });
  check('HR registers an employee with generated number', created.status === 201 && /^DM\d{6}$/.test(created.body.employeeNo), created.body);
  const supView = await call('GET', `/employees/${created.body.id}`, { token: sup, org: O });
  check('national ID is masked without sensitive permission', supView.body.nationalId === '****4567', supView.body.nationalId);
  const hrView = await call('GET', `/employees/${created.body.id}`, { token: hr, org: O });
  check('national ID is decrypted for HR director', hrView.body.nationalId === 'X1234567');
  const stale = await call('PUT', `/employees/${created.body.id}`, { token: hr, org: O, body: { version: 99, phone: '1' } });
  check('stale version update is rejected (409)', stale.status === 409, stale.body);

  console.log('Attendance');
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const devHdr = { 'X-Device-Code': 'GATE-01', 'X-Device-Secret': 'wrong' };
  const devBad = await call('POST', '/device/events', { headers: devHdr, body: { employeeNo: 'DM000001', eventType: 'IN', eventTime: `${today}T08:00:00Z` } });
  check('device with wrong secret is rejected', devBad.status === 401);
  const myId = (await call('GET', '/me/profile', { token: emp, org: O })).body.id;
  const clock1 = await call('POST', '/attendance/events', { token: emp, org: O, body: { employeeId: myId, eventType: 'IN' } });
  check('employee self clock-in accepted', clock1.status === 201 || clock1.body.duplicate === true, clock1.body);
  const clock2 = await call('POST', '/attendance/events', { token: emp, org: O, body: { employeeId: myId, eventType: 'IN' } });
  check('repeat clock-in in same minute is a duplicate', clock2.body.duplicate === true, clock2.body);
  const tp = Date.now();
  const proc = await call('POST', '/attendance/process', { token: admin, org: O, body: { from: new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10), to: yesterday } });
  check(`attendance processing (${proc.body.records} employee-days in ${Date.now() - tp} ms)`, proc.status === 200 && proc.body.records > 500, proc.body);
  const summary = await call('GET', `/attendance/summary?from=${yesterday}`, { token: hr, org: O });
  check('attendance summary returns status counts', summary.status === 200 && typeof summary.body.status === 'object', summary.body);

  console.log('Leave');
  const profile = (await call('GET', '/me/profile', { token: emp, org: O })).body;
  const types = (await call('GET', '/leave/types', { token: emp, org: O })).body.data;
  const annual = types.find((t) => t.code === 'AL');
  const future = (n) => { const d = new Date(Date.now() + n * 86400000); return d.toISOString().slice(0, 10); };
  // find next Monday
  // Re-runnable: cancel future leave left by an earlier run of this test.
  const mine = (await call('GET', '/leave/requests', { token: emp, org: O })).body.data;
  for (const l of mine.filter((x) => x.reason === 'Smoke test' && ['PENDING', 'APPROVED'].includes(x.status))) {
    await call('POST', `/leave/requests/${l.id}/cancel`, { token: emp, org: O });
  }
  let start = 14; while (new Date(Date.now() + start * 86400000).getUTCDay() !== 1) start++;
  const lr = await call('POST', '/leave/requests', { token: emp, org: O, body: { employeeId: profile.id, leaveTypeId: annual.id, startDate: future(start), endDate: future(start + 4), reason: 'Smoke test' } });
  check('employee submits leave for a working week (5 days)', lr.status === 201 && lr.body.days === '5.00', lr.body);
  const overlap = await call('POST', '/leave/requests', { token: emp, org: O, body: { employeeId: profile.id, leaveTypeId: annual.id, startDate: future(start + 2), endDate: future(start + 2) } });
  check('overlapping leave is rejected', overlap.status === 409, overlap.body);
  const selfApprove = await call('POST', `/leave/${lr.body.id}/approve`, { token: emp, org: O, body: { decision: 'APPROVED' } });
  check('employee cannot approve leave (403)', selfApprove.status === 403);
  const approve = await call('POST', `/leave/${lr.body.id}/approve`, { token: sup, org: O, body: { decision: 'APPROVED', comment: 'Enjoy' } });
  check('department manager approves leave', approve.status === 200 && approve.body.status === 'APPROVED', approve.body);
  const bal = await call('GET', `/leave/balances/${profile.id}?year=${future(start).slice(0, 4)}`, { token: emp, org: O });
  const alBal = bal.body.data.find((b) => b.code === 'AL');
  check('balance shows the 5 days as used', alBal && Number(alBal.used) >= 5, alBal);

  console.log('Payroll');
  const periods = (await call('GET', '/payroll/periods', { token: payroll, org: O })).body.data;
  const lastMonth = periods[1];
  const existingRuns = (await call('GET', `/payroll/runs?periodId=${lastMonth.id}`, { token: payroll, org: O })).body.data;
  for (const r of existingRuns.filter((x) => ['DRAFT', 'CALCULATED'].includes(x.status))) await call('POST', `/payroll/runs/${r.id}/cancel`, { token: payroll, org: O });
  let run = await call('POST', '/payroll/runs', { token: payroll, org: O, body: { periodId: lastMonth.id, runType: existingRuns.some((x) => x.status === 'FINALIZED' || x.status === 'APPROVED') ? 'OFF_CYCLE' : 'REGULAR' } });
  check('payroll officer creates a run', run.status === 201, run.body);
  // Admin holds every permission, so admin calculating then approving tests segregation of duties.
  const calcAdmin = await call('POST', `/payroll/runs/${run.body.id}/calculate`, { token: admin, org: O });
  check(`run calculated for ${calcAdmin.body.employeeCount} employees, net ${calcAdmin.body.totalNet}`,
    calcAdmin.status === 200 && calcAdmin.body.status === 'CALCULATED' && calcAdmin.body.employeeCount >= 40, calcAdmin.body);
  const sod = await call('POST', `/payroll/runs/${run.body.id}/approve`, { token: admin, org: O });
  check('the user who calculated cannot approve (segregation of duties, 403)', sod.status === 403, sod.body);
  const noPerm = await call('POST', `/payroll/runs/${run.body.id}/approve`, { token: payroll, org: O });
  check('payroll officer has no approve permission (403)', noPerm.status === 403, noPerm.body);
  const finalizeEarly = await call('POST', `/payroll/runs/${run.body.id}/finalize`, { token: finance, org: O });
  check('finalize before approval is rejected (409)', finalizeEarly.status === 409, finalizeEarly.body);
  const ap = await call('POST', `/payroll/runs/${run.body.id}/approve`, { token: finance, org: O, body: { comment: 'Checked totals' } });
  check('finance manager approves run', ap.status === 200 && ap.body.status === 'APPROVED', ap.body);
  const fin = await call('POST', `/payroll/runs/${run.body.id}/finalize`, { token: finance, org: O });
  check('finance manager finalizes run', fin.status === 200 && fin.body.status === 'FINALIZED', fin.body);
  const recalc = await call('POST', `/payroll/runs/${run.body.id}/calculate`, { token: payroll, org: O });
  check('finalized run cannot be recalculated (409)', recalc.status === 409, recalc.body);
  const detail = await call('GET', `/payroll/runs/${run.body.id}`, { token: payroll, org: O });
  const sumNet = detail.body.details.reduce((a, d) => a + Math.round(Number(d.netPay) * 100), 0);
  check('run total equals the sum of employee net pay', sumNet === Math.round(Number(detail.body.totalNet) * 100), { sumNet, total: detail.body.totalNet });
  const slips = await call('GET', '/me/payslips', { token: emp, org: O });
  check('employee sees a payslip', slips.status === 200 && slips.body.data.length >= 1, slips.body);
  const slip = await call('GET', `/payslips/${slips.body.data[0].id}`, { token: emp, org: O });
  check('payslip integrity hash verifies', slip.body.integrityOk === true, slip.body);

  console.log('AI (local engine)');
  const fc = await call('POST', '/ai/forecast/staffing', { token: hr, org: O, body: { horizon: 14 } });
  check('staffing forecast generated and stored for review', fc.status === 200 && fc.body.result.forecast.length === 14 && fc.body.version, fc.status === 200 ? fc.body.explanation : fc.body);
  const an = await call('POST', '/ai/anomalies/attendance', { token: hr, org: O, body: {} });
  check(`attendance anomalies flagged ${an.body.result ? an.body.result.flagged.length : '?'} employees`, an.status === 200, an.body);
  const fb = await call('POST', '/ai/feedback', { token: hr, org: O, body: { predictionId: fc.body.predictionId, decision: 'ACCEPTED', comments: 'Looks plausible' } });
  check('human review recorded', fb.status === 200, fb.body);
  const shifts = (await call('GET', '/shifts', { token: sup, org: O })).body.data;
  const prodDept = supList.body.data[0].departmentId;
  const opt = await call('POST', '/ai/optimize/schedule', { token: sup, org: O, body: { from: future(30), to: future(36), departmentId: prodDept,
    requirements: [{ shiftTemplateId: shifts.find((s) => s.code === 'DAY').id, count: 12, weekdays: [1, 2, 3, 4, 5] }] } });
  check(`schedule proposal: ${opt.body.explanation ? opt.body.explanation[0] : ''}`, opt.status === 200, opt.body);
  const applyEarly = await call('POST', `/ai/predictions/${opt.body.predictionId}/apply-schedule`, { token: sup, org: O });
  check('proposal cannot be applied before human acceptance (409)', applyEarly.status === 409, applyEarly.body);

  const stamp = Date.now().toString(36).toUpperCase();
  const recruiter = await login('recruiter', DEMO_PW);
  const trainer = await login('training.manager', DEMO_PW);
  const safety = await login('safety.officer', DEMO_PW);
  const supId = (await call('GET', '/auth/me', { token: sup })).body.user.id;

  console.log('Recruitment');
  const empVac = await call('GET', '/recruitment/vacancies', { token: emp, org: O });
  check('employee cannot see recruitment (403)', empVac.status === 403, empVac.body);
  const rr = await call('POST', '/recruitment/requests', { token: hr, org: O, body: { departmentId: prodDept, title: 'Line technician', headcount: 1, employmentCategory: 'FULL_TIME' } });
  check('HR raises a recruitment request', rr.status === 201, rr.body);
  const vacEarly = await call('POST', '/recruitment/vacancies', { token: recruiter, org: O, body: { requestId: rr.body.id } });
  check('vacancy cannot open from a pending request (409)', vacEarly.status === 409, vacEarly.body);
  const ownDecide = await call('POST', `/recruitment/requests/${rr.body.id}/decide`, { token: hr, org: O, body: { decision: 'APPROVED' } });
  check('requester cannot approve own recruitment request (403)', ownDecide.status === 403, ownDecide.body);
  const decide = await call('POST', `/recruitment/requests/${rr.body.id}/decide`, { token: admin, org: O, body: { decision: 'APPROVED', comment: 'ok' } });
  check('another approver approves it', decide.status === 200 && decide.body.status === 'APPROVED', decide.body);
  const vac = await call('POST', '/recruitment/vacancies', { token: recruiter, org: O, body: { requestId: rr.body.id, closingDate: future(20) } });
  check('vacancy opened from the approved request', vac.status === 201 && /^VAC-/.test(vac.body.code), vac.body);
  const email = `cand.${stamp}@example.test`.toLowerCase();
  const cand = await call('POST', '/recruitment/applicants', { token: recruiter, org: O, body: { firstName: 'Cand', lastName: stamp, email, nationalId: 'CAND9876', vacancyId: vac.body.id } });
  check('applicant registered and applied', cand.status === 201 && cand.body.nationalId === '****9876', cand.body);
  const dup = await call('POST', '/recruitment/applicants', { token: recruiter, org: O, body: { firstName: 'Cand', lastName: 'Again', email } });
  check('duplicate applicant email is flagged (409)', dup.status === 409, dup.body);
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');
  const up = await call('POST', `/recruitment/applicants/${cand.body.id}/documents`, { token: recruiter, org: O, body: { docType: 'CV', fileName: 'cv.pdf', content: pdf.toString('base64') } });
  check('CV uploaded (stored encrypted)', up.status === 201, up.body);
  const fake = await call('POST', `/recruitment/applicants/${cand.body.id}/documents`, { token: recruiter, org: O, body: { docType: 'CV', fileName: 'cv.pdf', content: Buffer.from('MZ not a pdf').toString('base64') } });
  check('file whose content is not really a PDF is refused (400)', fake.status === 400, fake.body);
  const dl = await call('GET', `/recruitment/documents/${up.body.id}/download`, { token: hr, org: O });
  check('document downloads intact', dl.status === 200 && typeof dl.body === 'string' && dl.body === pdf.toString('utf8'), dl.status);
  const apps = (await call('GET', `/recruitment/applications?vacancyId=${vac.body.id}`, { token: recruiter, org: O })).body.data;
  const appId = apps[0].id;
  const skip = await call('POST', `/recruitment/applications/${appId}/stage`, { token: recruiter, org: O, body: { stage: 'SELECTED' } });
  check('cannot jump from applied to selected (409)', skip.status === 409, skip.body);
  const iv = await call('POST', `/recruitment/applications/${appId}/interviews`, { token: recruiter, org: O, body: { scheduledAt: `${today}T09:00:00Z`, panel: 'Supervisor' } });
  check('interview scheduled (application moves to interview)', iv.status === 201, iv.body);
  const noEvidence = await call('POST', `/recruitment/applications/${appId}/stage`, { token: recruiter, org: O, body: { stage: 'SELECTED' } });
  check('selection without an evaluation or exam is refused (409)', noEvidence.status === 409, noEvidence.body);
  const ev = await call('POST', `/recruitment/interviews/${iv.body.id}/evaluations`, { token: sup, org: O, body: { score: 4, recommendation: 'HIRE', strengths: 'Experienced' } });
  check('department manager records a panel evaluation', ev.status === 201, ev.body);
  const ev2 = await call('POST', `/recruitment/interviews/${iv.body.id}/evaluations`, { token: sup, org: O, body: { score: 5, recommendation: 'HIRE' } });
  check('the same evaluator cannot evaluate twice (409)', ev2.status === 409, ev2.body);
  const sel = await call('POST', `/recruitment/applications/${appId}/stage`, { token: recruiter, org: O, body: { stage: 'SELECTED', note: 'Best candidate' } });
  check('candidate selected', sel.status === 200 && sel.body.stage === 'SELECTED', sel.body);
  const offer = await call('POST', `/recruitment/applications/${appId}/offers`, { token: recruiter, org: O, body: { startDate: future(14), payBasis: 'MONTHLY', baseRate: '2650.00' } });
  check('offer issued', offer.status === 201 && /^OFR-/.test(offer.body.offerNo), offer.body);
  const hireEarly = await call('POST', `/recruitment/applications/${appId}/hire`, { token: recruiter, org: O });
  check('hire before the offer is accepted is refused (409)', hireEarly.status === 409, hireEarly.body);
  const acc = await call('POST', `/recruitment/offers/${offer.body.id}/respond`, { token: recruiter, org: O, body: { response: 'ACCEPTED' } });
  check('offer acceptance recorded', acc.status === 200 && acc.body.status === 'ACCEPTED', acc.body);
  const hire = await call('POST', `/recruitment/applications/${appId}/hire`, { token: recruiter, org: O });
  check('accepted candidate converted into an employee', hire.status === 201 && /^DM\d{6}$/.test(hire.body.employeeNo), hire.body);
  const newEmp = await call('GET', `/employees/${hire.body.employeeId}`, { token: hr, org: O });
  check('new employee carries the offer contract and national ID', newEmp.body.contracts && newEmp.body.contracts[0].baseRate === '2650.00' && newEmp.body.nationalId === 'CAND9876',
    newEmp.body.contracts);
  const onboard = await call('GET', `/recruitment/onboarding?employeeId=${hire.body.employeeId}`, { token: recruiter, org: O });
  check('onboarding checklist created', onboard.status === 200 && onboard.body.data.length === 8, onboard.body);
  const appDetail = await call('GET', `/recruitment/applications/${appId}`, { token: recruiter, org: O });
  check('recruitment history kept for every stage', appDetail.body.stage === 'HIRED' && ['APPLIED', 'INTERVIEW', 'SELECTED', 'OFFERED', 'HIRED'].every((s, k, arr) => { const at = appDetail.body.events.findIndex((e) => e.toStage === s); return at >= 0 && (k === 0 || at > appDetail.body.events.findIndex((e) => e.toStage === arr[k - 1])); }),
    appDetail.body.events && appDetail.body.events.map((e) => e.toStage));
  const vacAfter = (await call('GET', '/recruitment/vacancies', { token: recruiter, org: O })).body.data.find((v) => v.id === vac.body.id);
  check('vacancy filled once its openings are hired', vacAfter.status === 'FILLED', vacAfter);
  const recRep = await call('GET', '/recruitment/report', { token: hr, org: O });
  check('recruitment report', recRep.status === 200 && recRep.body.stages.HIRED >= 1, recRep.body);

  console.log('Training');
  const course = await call('POST', '/training/courses', { token: trainer, org: O, body: { code: `T${stamp}`.slice(0, 32), title: 'Test press operation', category: 'TECHNICAL',
    durationHours: '2', passScore: '70', grantsSkill: `PRESS${stamp}`.slice(0, 64), skillLevel: 2, validityMonths: 12 } });
  check('training manager creates a course that grants a skill', course.status === 201, course.body);
  const skillCode = course.body.grantsSkill;
  const nowIso = new Date();
  const iso = (ms) => new Date(nowIso.getTime() + ms).toISOString().slice(0, 19);
  const s1 = await call('POST', '/training/sessions', { token: trainer, org: O, body: { courseId: course.body.id, startAt: iso(-3600e3), endAt: iso(3600e3), capacity: 5 } });
  check('session scheduled', s1.status === 201, s1.body);
  const trainees = supList.body.data.slice(0, 3).map((e) => e.id);
  const enr = await call('POST', `/training/sessions/${s1.body.id}/enrollments`, { token: trainer, org: O, body: { employeeIds: trainees } });
  check('three employees enrolled', enr.status === 200 && enr.body.added === 3, enr.body);
  const det = (await call('GET', `/training/sessions/${s1.body.id}`, { token: trainer, org: O })).body.enrollments;
  const byEmp = (id) => det.find((d) => d.employeeId === id).id;
  const att = await call('POST', `/training/sessions/${s1.body.id}/attendance`, { token: trainer, org: O, body: { records: [
    { enrollmentId: byEmp(trainees[0]), attended: true }, { enrollmentId: byEmp(trainees[1]), attended: true }, { enrollmentId: byEmp(trainees[2]), attended: false }] } });
  check('attendance recorded', att.status === 200 && att.body.updated === 3, att.body);
  const resAbsent = await call('POST', `/training/enrollments/${byEmp(trainees[2])}/result`, { token: trainer, org: O, body: { score: '90' } });
  check('no result for someone who was absent (409)', resAbsent.status === 409, resAbsent.body);
  const resPass = await call('POST', `/training/enrollments/${byEmp(trainees[0])}/result`, { token: trainer, org: O, body: { score: '85' } });
  check('pass issues a certificate', resPass.status === 201 && resPass.body.passed === true && resPass.body.certificateId, resPass.body);
  const resFail = await call('POST', `/training/enrollments/${byEmp(trainees[1])}/result`, { token: trainer, org: O, body: { score: '65' } });
  check('score below the pass mark: no certificate', resFail.status === 201 && resFail.body.passed === false && !resFail.body.certificateId, resFail.body);
  const skillOf = async (id) => ((await call('GET', `/employees/${id}`, { token: hr, org: O })).body.skills || []).find((s) => s.skillCode === skillCode);
  const sk = await skillOf(trainees[0]);
  check('passing renews the skill until the certificate expires', sk && sk.certifiedUntil && sk.certifiedUntil > today, sk);
  const early = await call('POST', `/training/sessions/${s1.body.id}/complete`, { token: trainer, org: O });
  check('session cannot be completed before it ends (409)', early.status === 409, early.body);
  const rev = await call('POST', `/training/certificates/${resPass.body.certificateId}/revoke`, { token: trainer, org: O, body: { reason: 'Test revoke' } });
  const sk2 = await skillOf(trainees[0]);
  check('revoking the certificate lapses the skill', rev.status === 200 && sk2.certifiedUntil < today, sk2);
  const s2 = await call('POST', '/training/sessions', { token: trainer, org: O, body: { courseId: course.body.id, startAt: iso(5 * 86400e3), endAt: iso(5 * 86400e3 + 7200e3), capacity: 1 } });
  const myReq = await call('POST', `/training/sessions/${s2.body.id}/request`, { token: emp, org: O, body: {} });
  check('employee requests a training place (self-service)', myReq.status === 201 && myReq.body.status === 'REQUESTED', myReq.body);
  const empDecide = await call('POST', `/training/enrollments/${myReq.body.id}/decide`, { token: emp, org: O, body: { decision: 'APPROVED' } });
  check('employee cannot approve a training request (403)', empDecide.status === 403, empDecide.body);
  const trDecide = await call('POST', `/training/enrollments/${myReq.body.id}/decide`, { token: trainer, org: O, body: { decision: 'APPROVED' } });
  check('training manager approves the request', trDecide.status === 200 && trDecide.body.status === 'ENROLLED', trDecide.body);
  const full = await call('POST', `/training/sessions/${s2.body.id}/enrollments`, { token: trainer, org: O, body: { employeeIds: [trainees[1]] } });
  check('capacity is enforced', full.status === 200 && full.body.added === 0 && full.body.skipped[0].reason === 'session is full', full.body);
  const trRep = await call('GET', '/training/report', { token: hr, org: O });
  check('training report', trRep.status === 200 && trRep.body.certificates.EXPIRING > 0, trRep.body.certificates);

  console.log('Occupational safety');
  const hourAgo = new Date(Date.now() - 3600e3).toISOString().slice(0, 19) + 'Z';
  const twoHoursAgo = new Date(Date.now() - 7200e3).toISOString().slice(0, 19) + 'Z';
  const badNm = await call('POST', '/safety/incidents', { token: emp, org: O, body: { incidentType: 'NEAR_MISS', occurredAt: hourAgo, location: 'Line 3',
    description: 'x', injuredEmployeeId: trainees[0] } });
  check('a near miss with an injured person is refused (400)', badNm.status === 400, badNm.body);
  const nm = await call('POST', '/safety/incidents', { token: emp, org: O, body: { incidentType: 'NEAR_MISS', occurredAt: hourAgo, location: 'Line 3',
    description: `Smoke ${stamp}: box fell from a shelf next to me`, departmentId: prodDept } });
  check('employee reports a near miss', nm.status === 201 && /^INC-/.test(nm.body.incidentNo), nm.body);
  const empRead = await call('GET', '/safety/incidents', { token: emp, org: O });
  check('employee cannot browse all incidents (403)', empRead.status === 403, empRead.body);
  const myReports = await call('GET', '/safety/my-reports', { token: emp, org: O });
  check('employee follows up on own reports', myReports.status === 200 && myReports.body.incidents.some((i) => i.id === nm.body.id), myReports.body);
  const hz = await call('POST', '/safety/hazards', { token: emp, org: O, body: { title: `Smoke hazard ${stamp}`, location: 'Line 3', hazardType: 'MECHANICAL', likelihood: 4, severity: 5 } });
  check('hazard reported and scored critical (4 x 5)', hz.status === 201 && hz.body.riskScore === 20 && hz.body.riskLevel === 'CRITICAL', hz.body);
  const badRa = await call('POST', `/safety/hazards/${hz.body.id}/assessments`, { token: safety, org: O, body: { likelihood: 4, severity: 5, residualLikelihood: 5, residualSeverity: 5 } });
  check('residual risk above inherent risk is refused (400)', badRa.status === 400, badRa.body);
  const ra = await call('POST', `/safety/hazards/${hz.body.id}/assessments`, { token: safety, org: O, body: { likelihood: 4, severity: 5, residualLikelihood: 1, residualSeverity: 4,
    additionalControls: 'Fixed guard' } });
  const hzAfter = (await call('GET', `/safety/hazards/${hz.body.id}`, { token: safety, org: O })).body;
  check('risk assessment sets residual risk and marks the hazard controlled', ra.status === 201 && hzAfter.riskScore === 4 && hzAfter.status === 'CONTROLLED', hzAfter);
  const acc1 = await call('POST', '/safety/incidents', { token: safety, org: O, body: { incidentType: 'ACCIDENT', occurredAt: twoHoursAgo, location: 'Line 3',
    description: `Smoke ${stamp}: hand bruised by falling box`, severity: 'MINOR', injuredEmployeeId: trainees[0], lostDays: 1, departmentId: prodDept } });
  check('safety officer records an accident', acc1.status === 201, acc1.body);
  const closeEarly = await call('POST', `/safety/incidents/${acc1.body.id}/close`, { token: safety, org: O });
  check('incident cannot close before investigation (409)', closeEarly.status === 409, closeEarly.body);
  const inv = await call('POST', `/safety/incidents/${acc1.body.id}/investigate`, { token: safety, org: O, body: { rootCause: 'Overloaded shelf',
    actions: [{ description: 'Fit shelf lip and load sign', ownerUserId: supId, dueDate: future(7) }] } });
  check('investigation recorded with a corrective action', inv.status === 200 && inv.body.status === 'ACTION_REQUIRED', inv.body);
  const closeOpen = await call('POST', `/safety/incidents/${acc1.body.id}/close`, { token: safety, org: O });
  check('incident cannot close with open actions (409)', closeOpen.status === 409, closeOpen.body);
  const incDetail = (await call('GET', `/safety/incidents/${acc1.body.id}`, { token: safety, org: O })).body;
  const actionId = incDetail.actions[0].id;
  const done = await call('POST', `/safety/actions/${actionId}/complete`, { token: sup, org: O, body: { note: 'Lip fitted' } });
  check('action owner completes the action', done.status === 200, done.body);
  const supVerify = await call('POST', `/safety/actions/${actionId}/verify`, { token: sup, org: O, body: { decision: 'VERIFIED' } });
  check('owner cannot verify (403)', supVerify.status === 403, supVerify.body);
  const ver = await call('POST', `/safety/actions/${actionId}/verify`, { token: safety, org: O, body: { decision: 'VERIFIED' } });
  check('safety officer verifies', ver.status === 200, ver.body);
  const own = await call('POST', '/safety/actions', { token: safety, org: O, body: { sourceType: 'INCIDENT', sourceId: acc1.body.id, description: 'Toolbox talk', ownerUserId: (await call('GET', '/auth/me', { token: safety })).body.user.id, dueDate: future(3) } });
  const ownList = (await call('GET', `/safety/incidents/${acc1.body.id}`, { token: safety, org: O })).body.actions;
  const ownId = ownList.find((a) => a.description === 'Toolbox talk').id;
  await call('POST', `/safety/actions/${ownId}/complete`, { token: safety, org: O, body: { note: 'Held' } });
  const selfVerify = await call('POST', `/safety/actions/${ownId}/verify`, { token: safety, org: O, body: { decision: 'VERIFIED' } });
  check('nobody verifies their own completed action (403)', own.status === 201 && selfVerify.status === 403, selfVerify.body);
  await call('POST', `/safety/actions/${ownId}/cancel`, { token: safety, org: O, body: { reason: 'Covered by weekly briefing' } });
  const closed = await call('POST', `/safety/incidents/${acc1.body.id}/close`, { token: safety, org: O });
  check('incident closes once every action is verified or cancelled', closed.status === 200, closed.body);
  const boots = (await call('GET', '/safety/equipment', { token: safety, org: O })).body.data.find((e) => e.code === 'BOOTS');
  const tooMany = await call('POST', '/safety/equipment-issues', { token: safety, org: O, body: { equipmentId: boots.id, employeeId: trainees[0], quantity: boots.stockQuantity + 1 } });
  check('cannot issue more equipment than is in stock (409)', tooMany.status === 409, tooMany.body);
  const issue = await call('POST', '/safety/equipment-issues', { token: safety, org: O, body: { equipmentId: boots.id, employeeId: trainees[0], size: '43' } });
  check('protective equipment issued with a replacement date', issue.status === 201 && issue.body.replaceBy > today, issue.body);
  const sRep = await call('GET', '/safety/report', { token: safety, org: O });
  check('safety report with injury rates from hours worked', sRep.status === 200 && sRep.body.hoursWorked > 0 && sRep.body.rates.trir !== null, sRep.body.rates);
  const dash = await call('GET', '/dashboard', { token: hr, org: O });
  check('dashboard shows recruitment, training and safety', dash.status === 200 && dash.body.recruitment && dash.body.training && dash.body.safety,
    { r: !!dash.body.recruitment, t: !!dash.body.training, s: !!dash.body.safety });

  console.log('Tasks and productivity');
  const pm = await login('project.manager', DEMO_PW);
  const cmgr = await login('contractor.manager', DEMO_PW);
  const empId = (await call('GET', '/me/profile', { token: emp, org: O })).body.id;
  const wos = await call('GET', '/work-orders?open=true', { token: pm, org: O });
  const pumpWo = (wos.body.data || []).find((w) => w.unit === 'pcs');
  check('work orders list with completion', wos.status === 200 && pumpWo && pumpWo.completionPct !== undefined, wos.body);
  const tk = await call('POST', '/tasks', { token: pm, org: O, body: { workOrderId: pumpWo.id, title: `Smoke task ${stamp}`, dueDate: future(5), targetQuantity: 50, employeeIds: [empId] } });
  check('planner creates a task on a work order and assigns the employee', tk.status === 201 && tk.body.departmentId === pumpWo.departmentId, tk.body);
  const myTasks = await call('GET', '/productivity/my-tasks', { token: emp, org: O });
  check('employee sees the task in self-service', myTasks.status === 200 && myTasks.body.data.some((t) => t.id === tk.body.id), myTasks.body);
  const futureLog = await call('POST', `/tasks/${tk.body.id}/progress`, { token: emp, org: O, body: { workDate: future(1), minutes: 60, quantity: 5 } });
  check('work cannot be logged for a future day (400)', futureLog.status === 400, futureLog.body);
  const tooMuchRej = await call('POST', `/tasks/${tk.body.id}/progress`, { token: emp, org: O, body: { minutes: 60, quantity: 5, rejectedQuantity: 6 } });
  check('rejected quantity above output is refused (400)', tooMuchRej.status === 400, tooMuchRej.body);
  const lg = await call('POST', `/tasks/${tk.body.id}/progress`, { token: emp, org: O, body: { minutes: 120, quantity: 30, rejectedQuantity: 1 } });
  check('employee logs own work and the task starts', lg.status === 201 && lg.body.status === 'SUBMITTED', lg.body);
  const supLog = await call('POST', `/tasks/${tk.body.id}/progress`, { token: sup, org: O, body: { employeeId: empId, minutes: 90, quantity: 20 } });
  check('supervisor records work for the employee', supLog.status === 201, supLog.body);
  const supOwn = await call('POST', `/work-logs/${supLog.body.id}/verify`, { token: sup, org: O, body: { decision: 'VERIFIED' } });
  check('whoever recorded an entry cannot verify it (403)', supOwn.status === 403, supOwn.body);
  const v1 = await call('POST', `/work-logs/${lg.body.id}/verify`, { token: sup, org: O, body: { decision: 'VERIFIED' } });
  const v2 = await call('POST', `/work-logs/${supLog.body.id}/verify`, { token: pm, org: O, body: { decision: 'REJECTED', note: 'Count does not match the tally sheet' } });
  check('work log entries verified and rejected by others', v1.status === 200 && v2.status === 200, [v1.body, v2.body]);
  const empWl = await call('GET', '/work-logs', { token: emp, org: O });
  check('employee cannot browse all work logs (403)', empWl.status === 403, empWl.body);
  const done1 = await call('POST', `/tasks/${tk.body.id}/status`, { token: emp, org: O, body: { status: 'DONE' } });
  check('assignee marks the task done', done1.status === 200 && done1.body.status === 'DONE' && done1.body.progressPct === 100, done1.body);
  const rejT = await call('POST', `/tasks/${tk.body.id}/verify`, { token: sup, org: O, body: { decision: 'REJECTED', note: 'Label the boxes' } });
  check('verifier sends the task back', rejT.status === 200 && rejT.body.status === 'IN_PROGRESS', rejT.body);
  await call('POST', `/tasks/${tk.body.id}/status`, { token: emp, org: O, body: { status: 'DONE' } });
  const verT = await call('POST', `/tasks/${tk.body.id}/verify`, { token: sup, org: O, body: { decision: 'VERIFIED' } });
  check('task verified by someone who did not do it', verT.status === 200 && verT.body.status === 'VERIFIED', verT.body);
  const lateLog = await call('POST', `/tasks/${tk.body.id}/progress`, { token: emp, org: O, body: { minutes: 30, quantity: 2 } });
  check('no more work on a verified task (409)', lateLog.status === 409, lateLog.body);
  const sumEmp = await call('GET', '/productivity/summary?groupBy=employee', { token: pm, org: O });
  check('per-person labor cost is hidden without payroll access', sumEmp.status === 200 && sumEmp.body.costShown === false && sumEmp.body.totals.laborCost === null, sumEmp.body.totals);
  const sumDept = await call('GET', '/productivity/summary?groupBy=workOrder', { token: pm, org: O });
  check('productivity summary with efficiency, quality and cost by work order',
    sumDept.status === 200 && sumDept.body.costShown && sumDept.body.totals.efficiencyPct > 0 && sumDept.body.totals.qualityPct > 90 && sumDept.body.totals.laborCost > 0, sumDept.body.totals);

  console.log('Performance evaluation');
  const myPerf = await call('GET', '/performance/my', { token: emp, org: O });
  const myRev = (myPerf.body.own || []).find((r) => r.cycleStatus === 'OPEN');
  check('employee sees the open review', myPerf.status === 200 && !!myRev, myPerf.body);
  if (myRev && myRev.status === 'SELF_ASSESSMENT') {
    const detail = (await call('GET', `/performance/reviews/${myRev.id}`, { token: emp, org: O })).body;
    const att = detail.items.find((i) => i.source === 'ATTENDANCE_RATE');
    check('attendance KPI measured from attendance records', att && att.actual !== null, detail.items);
    const partial = await call('POST', `/performance/reviews/${myRev.id}/self`, { token: emp, org: O, body: { submit: true, items: [{ id: detail.items[0].id, score: 4 }] } });
    check('self-assessment needs every item scored (400)', partial.status === 400, partial.body);
    const selfOk = await call('POST', `/performance/reviews/${myRev.id}/self`, { token: emp, org: O,
      body: { submit: true, comment: 'Smoke self-assessment', items: detail.items.map((i) => ({ id: i.id, score: 4 })) } });
    check('employee submits the self-assessment', selfOk.status === 200 && selfOk.body.status === 'SUPERVISOR_REVIEW', selfOk.body.status);
    const empEval = await call('POST', `/performance/reviews/${myRev.id}/evaluate`, { token: emp, org: O, body: { submit: true } });
    check('employee cannot evaluate themselves (403)', empEval.status === 403, empEval.body);
    const scores = (s) => detail.items.map((i) => ({ id: i.id, score: s }));
    const badPromo = await call('POST', `/performance/reviews/${myRev.id}/evaluate`, { token: sup, org: O,
      body: { submit: true, items: scores(3), reviewerComment: 'Solid', promotionRecommendation: 'RECOMMEND', promotionNote: 'Ready' } });
    check('a promotion needs an exceeds or outstanding rating (400)', badPromo.status === 400, badPromo.body);
    const evalOk = await call('POST', `/performance/reviews/${myRev.id}/evaluate`, { token: sup, org: O,
      body: { submit: true, items: scores(4), reviewerComment: 'Strong half year', promotionRecommendation: 'RECOMMEND', promotionNote: 'Ready for senior operator' } });
    check('reviewer completes the review with a rating', evalOk.status === 200 && evalOk.body.status === 'COMPLETED' && evalOk.body.rating === 'EXCEEDS', evalOk.body);
    const supPromo = await call('POST', `/performance/reviews/${myRev.id}/promotion`, { token: sup, org: O, body: { decision: 'ACCEPTED' } });
    check('reviewer cannot decide the promotion (403)', supPromo.status === 403, supPromo.body);
    const hrPromo = await call('POST', `/performance/reviews/${myRev.id}/promotion`, { token: hr, org: O, body: { decision: 'ACCEPTED', note: 'Effective next month' } });
    check('HR decides the promotion', hrPromo.status === 200, hrPromo.body);
    const empView = (await call('GET', `/performance/reviews/${myRev.id}`, { token: emp, org: O })).body;
    check('employee sees the result but not the promotion discussion', empView.rating === 'EXCEEDS' && !empView.promotionNote, { rating: empView.rating, note: empView.promotionNote });
    const ack = await call('POST', `/performance/reviews/${myRev.id}/acknowledge`, { token: emp, org: O, body: { comment: 'Thanks' } });
    check('employee acknowledges the review', ack.status === 200, ack.body);
  } else console.log('  skip review workflow (the demo review was completed by an earlier run)');
  const perfRep = await call('GET', '/performance/report', { token: hr, org: O });
  check('performance report with rating distribution', perfRep.status === 200 && perfRep.body.cycle && perfRep.body.reviews > 0, perfRep.body);

  console.log('Contractors');
  const gate = await login('attendance.officer', DEMO_PW);
  const contractors = await call('GET', '/contractors', { token: cmgr, org: O });
  const clean = (contractors.body.data || []).find((c) => c.code === 'CLEANCO');
  check('contractor list with workers and agreement end', contractors.status === 200 && clean && clean.workers >= 3 && clean.agreementEnds, clean);
  const nw = await call('POST', '/contractor-workers', { token: cmgr, org: O, body: { contractorId: clean.id, firstName: 'Smoke', lastName: stamp, nationalId: 'X1234567' } });
  check('contractor worker registered with a masked ID', nw.status === 201 && nw.body.siteAccess === 'PENDING' && nw.body.nationalId !== 'X1234567', nw.body);
  const refused = await call('POST', '/contractor-attendance/check-in', { token: gate, org: O, body: { workerNo: nw.body.workerNo } });
  check('gate refuses a worker without site access (409)', refused.status === 409 && /site access/i.test(refused.body.error && refused.body.error.message || JSON.stringify(refused.body)), refused.body);
  const noInd = await call('POST', `/contractor-workers/${nw.body.id}/access`, { token: cmgr, org: O, body: { siteAccess: 'GRANTED' } });
  check('site access needs a safety induction (400)', noInd.status === 400, noInd.body);
  const grant = await call('POST', `/contractor-workers/${nw.body.id}/access`, { token: cmgr, org: O, body: { siteAccess: 'GRANTED', inductionDate: today } });
  check('site access granted until the agreement ends', grant.status === 200 && grant.body.siteAccess === 'GRANTED' && grant.body.accessValidUntil === clean.agreementEnds, grant.body);
  const cin = await call('POST', '/contractor-attendance/check-in', { token: gate, org: O, body: { workerNo: nw.body.workerNo, gate: 'GATE-01' } });
  const cin2 = await call('POST', '/contractor-attendance/check-in', { token: gate, org: O, body: { workerNo: nw.body.workerNo } });
  check('gate checks the worker in once', cin.status === 201 && cin2.status === 409, [cin.body, cin2.body]);
  const cout = await call('POST', '/contractor-attendance/check-out', { token: gate, org: O, body: { workerNo: nw.body.workerNo } });
  check('gate checks the worker out', cout.status === 200, cout.body);
  const revoke = await call('POST', `/contractor-workers/${nw.body.id}/access`, { token: cmgr, org: O, body: { siteAccess: 'REVOKED', note: 'Smoke test finished' } });
  check('site access revoked', revoke.status === 200 && revoke.body.siteAccess === 'REVOKED', revoke.body);
  const ags = (await call('GET', '/contractor-agreements', { token: cmgr, org: O })).body.data;
  const cleanAg = ags.find((a) => a.contractorId === clean.id && a.rateBasis === 'DAILY');
  check('cleaning agreement flagged as expiring', cleanAg && cleanAg.state === 'EXPIRING', cleanAg);
  const overlapPay = await call('POST', '/contractor-payments', { token: cmgr, org: O, body: { agreementId: cleanAg.id, periodStart: future(-40), periodEnd: future(-35) } });
  check('a period already paid cannot be paid again (409)', overlapPay.status === 409, overlapPay.body);
  // Pays the days after the last payment up to yesterday, so the test can be repeated (it skips once everything is paid).
  const lastPaid = ((await call('GET', '/contractor-payments', { token: cmgr, org: O })).body.data || []).filter((p) => p.agreementId === cleanAg.id && p.status !== 'CANCELLED')
    .reduce((m, p) => (p.periodEnd > m ? p.periodEnd : m), '');
  const payDay = lastPaid && lastPaid >= future(-15) ? future(Math.round((Date.parse(lastPaid) - Date.parse(today)) / 864e5) + 1) : future(-15);
  if (payDay <= future(-1)) {
    const payNew = await call('POST', '/contractor-payments', { token: cmgr, org: O, body: { agreementId: cleanAg.id, periodStart: payDay, periodEnd: future(-1) } });
    check('payment calculated from gate attendance at the daily rate', payNew.status === 201 && Number(payNew.body.amount) === Number(payNew.body.workerDays) * 85, payNew.body);
    const cpSelfApprove = await call('POST', `/contractor-payments/${payNew.body.id}/approve`, { token: cmgr, org: O });
    check('whoever calculated a payment cannot approve it (403)', cpSelfApprove.status === 403, cpSelfApprove.body);
    const finApprove = await call('POST', `/contractor-payments/${payNew.body.id}/approve`, { token: finance, org: O, body: { comment: 'Matches gate log' } });
    const paid = await call('POST', `/contractor-payments/${payNew.body.id}/paid`, { token: finance, org: O, body: { reference: `SMOKE-${stamp}` } });
    check('finance approves and marks the payment paid', finApprove.status === 200 && paid.status === 200, [finApprove.body, paid.body]);
  } else console.log('  skip payment workflow (every past day is already paid)');
  const cev = await call('POST', `/contractors/${clean.id}/evaluations`, { token: cmgr, org: O, body: { periodStart: future(-30), periodEnd: future(-1), quality: 2, safety: 4, timeliness: 4, compliance: 4 } });
  check('a low evaluation score needs a comment (400)', cev.status === 400, cev.body);
  const cRep = await call('GET', '/contractors-report', { token: finance, org: O });
  check('contractor report with expiring agreements and paid totals', cRep.status === 200 && cRep.body.expiringAgreements.length > 0 && cRep.body.byContractor.some((c) => c.paid > 0), cRep.body);
  const dash2 = await call('GET', '/dashboard', { token: admin, org: O });
  check('dashboard shows productivity trends, performance and contractors',
    dash2.status === 200 && dash2.body.productivity && dash2.body.productivity.weekly.length === 8 && dash2.body.performance && dash2.body.contractors,
    { p: !!dash2.body.productivity, r: !!dash2.body.performance, c: !!dash2.body.contractors });

  console.log('Two-step sign-in');
  let auditor = await login('auditor', DEMO_PW);
  const mfa0 = await call('GET', '/auth/mfa', { token: auditor });
  check('two-step sign-in is off by default', mfa0.status === 200 && mfa0.body.enabled === false, mfa0.body);
  const badSetup = await call('POST', '/auth/mfa/setup', { token: auditor, body: { password: 'wrong-password-1' } });
  check('setup needs the current password (400)', badSetup.status === 400, badSetup.body);
  const setup = await call('POST', '/auth/mfa/setup', { token: auditor, body: { password: DEMO_PW } });
  check('setup returns a secret and an otpauth URI', setup.status === 200 && /^[A-Z2-7]{32}$/.test(setup.body.secret) && setup.body.otpauthUri.startsWith('otpauth://totp/'), setup.body);
  const secret = setup.body.secret;
  const step0 = nowStep();
  const wrongEnable = await call('POST', '/auth/mfa/enable', { token: auditor, body: { code: totpAt(secret, step0 - 5) } });
  check('an old code does not turn it on (400)', wrongEnable.status === 400, wrongEnable.body);
  const enableCode = totpAt(secret, step0);
  const enabled = await call('POST', '/auth/mfa/enable', { token: auditor, body: { code: enableCode } });
  const recovery = enabled.body.recoveryCodes || [];
  check('a current code turns it on and returns 10 recovery codes', enabled.status === 200 && recovery.length === 10 && new Set(recovery).size === 10, enabled.body);
  const ch1 = await call('POST', '/auth/login', { body: { username: 'auditor', password: DEMO_PW } });
  check('password sign-in now asks for a code and gives no session yet', ch1.status === 200 && ch1.body.mfaRequired === true && !ch1.body.accessToken && ch1.body.mfaToken, ch1.body);
  const replay = await call('POST', '/auth/mfa/verify', { body: { mfaToken: ch1.body.mfaToken, code: enableCode } });
  check('a code that was already used is refused (401)', replay.status === 401 && replay.body.error && replay.body.error.code === 'INVALID_MFA_CODE', replay.body);
  const ok1 = await call('POST', '/auth/mfa/verify', { body: { mfaToken: ch1.body.mfaToken, code: totpAt(secret, step0 + 1) } });
  check('the next code completes the sign-in', ok1.status === 200 && ok1.body.accessToken && ok1.body.user.mfaEnabled === true, ok1.body);
  const again = await call('POST', '/auth/mfa/verify', { body: { mfaToken: ch1.body.mfaToken, code: totpAt(secret, step0 + 1) } });
  check('a finished sign-in step cannot be reused (401)', again.status === 401, again.body);
  const ch2 = await call('POST', '/auth/login', { body: { username: 'auditor', password: DEMO_PW } });
  const rc = await call('POST', '/auth/mfa/verify', { body: { mfaToken: ch2.body.mfaToken, code: recovery[0].toUpperCase() } });
  check('a recovery code signs in once', rc.status === 200 && rc.body.accessToken && rc.body.recoveryCodesLeft === 9, rc.body);
  const ch3 = await call('POST', '/auth/login', { body: { username: 'auditor', password: DEMO_PW } });
  const rcAgain = await call('POST', '/auth/mfa/verify', { body: { mfaToken: ch3.body.mfaToken, code: recovery[0] } });
  check('the same recovery code does not work twice (401)', rcAgain.status === 401, rcAgain.body);
  auditor = rc.body.accessToken || auditor;
  const auditorUser = await call('GET', '/users?q=auditor', { token: admin, org: O });
  const au = auditorUser.body.data && auditorUser.body.data.find((u) => u.username === 'auditor');
  check('administrators see who has two-step sign-in on', au && au.mfaEnabled === true, auditorUser.body);
  const selfReset = await call('POST', `/users/${me.body.user.id}/reset-mfa`, { token: admin, org: O, body: {} });
  check('administrators cannot reset their own two-step sign-in (403)', selfReset.status === 403, selfReset.body);
  const off = await call('POST', '/auth/mfa/disable', { token: auditor, body: { password: DEMO_PW, code: recovery[1] } });
  check('turning it off needs password and a code', off.status === 200, off.body);
  const resetOff = au ? await call('POST', `/users/${au.id}/reset-mfa`, { token: admin, org: O, body: {} }) : { status: 0 };
  check('an administrator reset of an account without it is refused (409)', resetOff.status === 409, resetOff.body);
  const plain = await call('POST', '/auth/login', { body: { username: 'auditor', password: DEMO_PW } });
  check('password alone signs in again', plain.status === 200 && plain.body.accessToken && !plain.body.mfaRequired, plain.body);
  if (plain.body.accessToken) auditor = plain.body.accessToken;

  console.log('Audit');
  const logs = await call('GET', '/audit-logs?entityType=payroll_run', { token: auditor, org: O });
  const actions = new Set(logs.body.data.map((l) => l.action));
  check('audit log has payroll calculate, approve and finalize', ['PAYROLL_CALCULATE', 'PAYROLL_APPROVE', 'PAYROLL_FINALIZE'].every((a) => actions.has(a)), Array.from(actions));

  console.log(`\n${failures ? `${failures} check(s) FAILED` : 'All checks passed'} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error('Smoke test crashed:', e);
  process.exit(2);
});
