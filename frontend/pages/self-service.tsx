import React, { useState } from 'react';
import { Alert, Box, Button, Dialog, DialogContent, DialogTitle, Grid, Typography } from '@mui/material';
import Layout from '../components/Layout';
import { DataTable, FormDialog, Loading, Section, Stat, StatusChip, label, useLoad, useToast } from '../components/ui';
import CertificatePrint from '../components/CertificatePrint';
import ReviewDialog from '../components/ReviewDialog';
import { Progress, TaskDialog, logBody, logFields, num } from '../components/workForms';
import { hazardFields, incidentFields, incidentBody } from '../components/safetyForms';
import { get, post, fmtMoney, fmtHours, fmtDateTime, today } from '../lib/api';
import { useAuth } from '../lib/auth';

function Payslip({ id, onClose }: { id: number; onClose: () => void }) {
  const { data } = useLoad(() => get(`/payslips/${id}`), [id]);
  return (
    <Dialog open onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>Payslip {data && data.payslipNo}</DialogTitle>
      <DialogContent>
        {data && (
          <Box className="payslip">
            <Typography variant="body2">{data.organization.name}</Typography>
            <Typography variant="body2" color="text.secondary">{data.employee.name} ({data.employee.employeeNo}), {data.employee.department || ''} {data.employee.position ? `- ${data.employee.position}` : ''}</Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>Period {data.period.code} ({data.period.start} to {data.period.end}), paid {data.period.payDate}</Typography>
            <DataTable rows={data.items} columns={[{ key: 'name', label: 'Item' }, { key: 'kind', label: '' },
              { key: 'amount', label: data.currency, align: 'right', render: (r: any) => (r.kind === 'EARNING' ? '' : '-') + fmtMoney(r.amount) }]} />
            <Box sx={{ display: 'flex', justifyContent: 'space-between', mt: 1.5 }}>
              <Typography variant="body2">Gross {fmtMoney(data.summary.grossPay, data.currency)}</Typography>
              <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>Net {fmtMoney(data.summary.netPay, data.currency)}</Typography>
            </Box>
            <Typography variant="caption" color={data.integrityOk ? 'text.secondary' : 'error'} display="block" sx={{ mt: 1 }}>
              {data.integrityOk ? `Integrity check passed (SHA-256 ${data.sha256.slice(0, 16)}...)` : 'Integrity check FAILED: this payslip differs from what was issued.'}
            </Typography>
            <Button sx={{ mt: 1 }} onClick={() => window.print()}>Print / save as PDF</Button>
          </Box>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Training: upcoming sessions to request, own requests, results and certificates. */
function MyTraining() {
  const { user } = useAuth();
  const toast = useToast();
  const catalog = useLoad(() => get('/training/catalog'), []);
  const mine = useLoad(() => get(`/training/employees/${user!.employeeId}`), []);
  const [cert, setCert] = useState<number | null>(null);
  const reload = () => { catalog.reload(); mine.reload(); };
  const t = today();
  return (
    <>
      <Section title="Training you can join">
        <Loading loading={catalog.loading} error={catalog.error} />
        {catalog.data && <DataTable rows={catalog.data.data} empty="No upcoming sessions" columns={[
          { key: 'courseTitle', label: 'Course' }, { key: 'startAt', label: 'When', render: (r: any) => fmtDateTime(r.startAt) }, { key: 'location', label: 'Where' },
          { key: 'places', label: 'Places left', align: 'right', render: (r: any) => Math.max(0, r.capacity - r.enrolled) },
          { key: 'myStatus', label: '', render: (r: any) => (r.myStatus && !['CANCELLED', 'REJECTED'].includes(r.myStatus) ? (
            <Box sx={{ display: 'flex', gap: 0.5, alignItems: 'center' }}>
              <StatusChip value={r.myStatus} />
              <Button size="small" color="inherit" onClick={() => toast.run(async () => { await post(`/training/enrollments/${r.myEnrollmentId}/cancel`); reload(); }, 'Cancelled')}>Cancel</Button>
            </Box>) : (
            <Button size="small" onClick={() => toast.run(async () => { await post(`/training/sessions/${r.id}/request`); reload(); }, 'Request sent to the training manager')}>Request a place</Button>)) }]} />}
      </Section>
      <Section title="My certificates">
        {mine.data && <DataTable rows={mine.data.certificates} empty="No certificates yet" columns={[
          { key: 'title', label: 'Certificate' }, { key: 'issuedOn', label: 'Issued' }, { key: 'expiresOn', label: 'Valid until', render: (r: any) => r.expiresOn || 'No expiry' },
          { key: 'state', label: 'State', render: (r: any) => <StatusChip value={r.state} /> },
          { key: 'x', label: '', render: (r: any) => <Button size="small" onClick={() => setCert(r.id)}>Print</Button> }]} />}
      </Section>
      <Section title="My training history">
        {mine.data && <DataTable rows={mine.data.enrollments.filter((e: any) => String(e.startAt).slice(0, 10) <= t || e.status === 'ATTENDED')} empty="No training yet" columns={[
          { key: 'courseTitle', label: 'Course' }, { key: 'startAt', label: 'Date', render: (r: any) => String(r.startAt).slice(0, 10) },
          { key: 'status', label: 'Attendance', render: (r: any) => <StatusChip value={r.status} /> },
          { key: 'score', label: 'Result', render: (r: any) => (r.passed === null || r.passed === undefined ? '' : `${r.score === null ? '' : `${r.score}, `}${r.passed ? 'passed' : 'not passed'}`) }]} />}
      </Section>
      {cert && <CertificatePrint id={cert} onClose={() => setCert(null)} />}
      {toast.node}
    </>
  );
}

/** Safety: anyone can report hazards and near misses, follow their reports and close their assigned actions. */
function MySafety() {
  const { can } = useAuth();
  const toast = useToast();
  const reports = useLoad(() => (can('safety.report') ? get('/safety/my-reports') : Promise.resolve(null)), []);
  const actions = useLoad(() => (can('safety.report') ? get('/safety/actions?mine=true&open=true') : Promise.resolve(null)), []);
  const [dlg, setDlg] = useState<'' | 'hazard' | 'incident'>('');
  const [done, setDone] = useState<any | null>(null);
  if (!can('safety.report')) return null;
  const r = reports.data;
  return (
    <>
      <Section title="Safety" action={<Box sx={{ display: 'flex', gap: 1 }}>
        <Button variant="contained" size="small" onClick={() => setDlg('hazard')}>Report a hazard</Button>
        <Button variant="outlined" size="small" onClick={() => setDlg('incident')}>Report incident or near miss</Button></Box>}>
        <Typography variant="body2" color="text.secondary">
          Seen something unsafe? Report it here. The safety officer is notified straight away; you can follow what happens below.
        </Typography>
      </Section>
      {actions.data && actions.data.data.length > 0 && (
        <Section title="Safety actions assigned to me">
          <DataTable rows={actions.data.data} columns={[{ key: 'description', label: 'Action' }, { key: 'dueDate', label: 'Due' },
            { key: 'status', label: 'Status', render: (x: any) => <StatusChip value={x.overdue ? 'OVERDUE' : x.status} /> },
            { key: 'x', label: '', render: (x: any) => (x.status === 'OPEN' ? <Button size="small" onClick={() => setDone(x)}>Done</Button> : null) }]} />
        </Section>
      )}
      {r && (
        <Section title="My safety reports">
          <DataTable rows={[...r.incidents.map((i: any) => ({ id: `i${i.id}`, what: `${label(i.incidentType)}: ${i.location}`, when: fmtDateTime(i.occurredAt), status: i.status })),
            ...r.hazards.map((h: any) => ({ id: `h${h.id}`, what: `Hazard: ${h.title} (${h.location})`, when: String(h.createdAt).slice(0, 10), status: h.status }))]}
            empty="You have not reported anything" columns={[{ key: 'what', label: 'Report' }, { key: 'when', label: 'When' },
              { key: 'status', label: 'Status', render: (x: any) => <StatusChip value={x.status} /> }]} />
          {r.equipment.length > 0 && <>
            <Typography variant="subtitle2" sx={{ mt: 2 }}>Protective equipment issued to me</Typography>
            <DataTable rows={r.equipment} columns={[{ key: 'equipmentName', label: 'Item' }, { key: 'quantity', label: 'Qty', align: 'right' }, { key: 'size', label: 'Size' },
              { key: 'issuedOn', label: 'Issued' }, { key: 'replaceBy', label: 'Replace by' }]} />
          </>}
        </Section>
      )}
      <FormDialog open={dlg === 'hazard'} title="Report a hazard" onClose={() => setDlg('')} fields={hazardFields([])} submitLabel="Send report"
        onSubmit={(v) => toast.run(async () => { await post('/safety/hazards', { ...v, likelihood: Number(v.likelihood), severity: Number(v.severity) }); reports.reload(); }, 'Hazard reported. Thank you.')} />
      <FormDialog open={dlg === 'incident'} title="Report incident or near miss" onClose={() => setDlg('')} fields={incidentFields([], false)} submitLabel="Send report"
        initial={{ incidentType: 'NEAR_MISS', severity: 'MINOR' }}
        onSubmit={(v) => toast.run(async () => { await post('/safety/incidents', await incidentBody(v)); reports.reload(); }, 'Report sent. Thank you.')} />
      <FormDialog open={!!done} title="Mark action done" onClose={() => setDone(null)} fields={[{ key: 'note', label: 'What was done?', required: true }]}
        onSubmit={(v) => toast.run(async () => { await post(`/safety/actions/${done.id}/complete`, v); actions.reload(); }, 'Marked done; it will be verified')} />
      {toast.node}
    </>
  );
}

/** Tasks assigned to me, with quick work logging (FR-PRO-005). */
function MyWork() {
  const toast = useToast();
  const tasks = useLoad(() => get('/productivity/my-tasks'), []);
  const [log, setLog] = useState<any | null>(null);
  const [detail, setDetail] = useState<number | null>(null);
  const t = today();
  return (
    <Section title="My tasks">
      <Loading loading={tasks.loading} error={tasks.error} />
      {tasks.data && <DataTable rows={tasks.data.data} empty="No tasks assigned to you" onRowClick={(r: any) => setDetail(r.id)} columns={[
        { key: 'title', label: 'Task', render: (r: any) => <>{r.title}{r.verificationNote && r.status === 'IN_PROGRESS' ? <Typography variant="caption" color="error" display="block">Sent back: {r.verificationNote}</Typography> : null}</> },
        { key: 'dueDate', label: 'Due', render: (r: any) => (['TODO', 'IN_PROGRESS'].includes(r.status) && r.dueDate && r.dueDate < t ? <><StatusChip value="OVERDUE" /> {r.dueDate}</> : r.dueDate) },
        { key: 'progressPct', label: 'Progress', render: (r: any) => <Progress value={r.progressPct} /> },
        { key: 'mine', label: 'My hours', align: 'right', render: (r: any) => num(Number(r.myMinutes) / 60) },
        { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> },
        { key: 'x', label: '', render: (r: any) => (['TODO', 'IN_PROGRESS'].includes(r.status)
          ? <Button size="small" onClick={(e) => { e.stopPropagation(); setLog(r); }}>Log work</Button> : null) }]} />}
      <FormDialog open={!!log} title={log ? `Log work: ${log.title}` : ''} onClose={() => setLog(null)} initial={{ workDate: today() }} fields={logFields}
        onSubmit={(v) => toast.run(async () => { await post(`/tasks/${log.id}/progress`, logBody(v)); tasks.reload(); }, 'Work recorded; your supervisor will verify it')} />
      {detail && <TaskDialog id={detail} onClose={() => { setDetail(null); tasks.reload(); }} />}
      {toast.node}
    </Section>
  );
}

/** My performance reviews and improvement plans; reviewers also see the reviews waiting for them (FR-PER-004/008). */
function MyPerformance() {
  const { user } = useAuth();
  const my = useLoad(() => get('/performance/my'), []);
  const history = useLoad(() => get(`/performance/employees/${user!.employeeId}`), []);
  const [detail, setDetail] = useState<number | null>(null);
  const reload = () => { my.reload(); history.reload(); };
  const own = my.data ? my.data.own : [];
  const todo = own.filter((r: any) => (r.status === 'SELF_ASSESSMENT' && r.cycleStatus === 'OPEN') || r.status === 'COMPLETED');
  return (
    <Section title="My performance">
      <Loading loading={my.loading} error={my.error} />
      {todo.map((r: any) => (
        <Alert key={r.id} severity="info" sx={{ mb: 1 }} action={<Button size="small" onClick={() => setDetail(r.id)}>{r.status === 'COMPLETED' ? 'Read and acknowledge' : 'Start'}</Button>}>
          {r.status === 'COMPLETED' ? `Your ${r.cycleName} review is complete.` : `Your self-assessment for ${r.cycleName} is open${r.selfAssessmentDue ? `, due ${r.selfAssessmentDue}` : ''}.`}
        </Alert>
      ))}
      {my.data && <DataTable rows={own} empty="No reviews yet" onRowClick={(r: any) => setDetail(r.id)} columns={[
        { key: 'cycleName', label: 'Cycle' }, { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> },
        { key: 'overallScore', label: 'Score', align: 'right' }, { key: 'rating', label: 'Rating', render: (r: any) => (r.rating ? <StatusChip value={r.rating} /> : '') }]} />}
      {my.data && my.data.toReview.length > 0 && <>
        <Typography variant="subtitle2" sx={{ mt: 2 }}>Reviews you need to complete</Typography>
        <DataTable rows={my.data.toReview} onRowClick={(r: any) => setDetail(r.id)} columns={[
          { key: 'employee', label: 'Employee', render: (r: any) => `${r.firstName} ${r.lastName} (${r.employeeNo})` }, { key: 'cycleName', label: 'Cycle' },
          { key: 'reviewDue', label: 'Due' }, { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> }]} />
      </>}
      {history.data && history.data.plans.length > 0 && <>
        <Typography variant="subtitle2" sx={{ mt: 2 }}>My improvement plans</Typography>
        <DataTable rows={history.data.plans} columns={[{ key: 'objective', label: 'Objective' }, { key: 'actions', label: 'Agreed actions' },
          { key: 'reviewDate', label: 'Review on' }, { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> }, { key: 'outcome', label: 'Outcome' }]} />
      </>}
      {detail && <ReviewDialog id={detail} onClose={() => { setDetail(null); reload(); }} />}
    </Section>
  );
}

function SelfService() {
  const { user, org } = useAuth();
  const toast = useToast();
  const linked = !!(user && user.employeeId);
  const profile = useLoad(() => (linked ? get('/me/profile') : Promise.resolve(null)), [linked]);
  const att = useLoad(() => (linked ? get('/me/attendance') : Promise.resolve(null)), [linked]);
  const leave = useLoad(() => (linked ? get('/leave/requests') : Promise.resolve(null)), [linked]);
  const bal = useLoad(() => (linked ? get(`/leave/balances/${user!.employeeId}`) : Promise.resolve(null)), [linked]);
  const types = useLoad(() => (linked ? get('/leave/types') : Promise.resolve(null)), [linked]);
  const slips = useLoad(() => (linked ? get('/me/payslips') : Promise.resolve(null)), [linked]);
  const [slip, setSlip] = useState<number | null>(null);
  const [dlg, setDlg] = useState<'' | 'leave' | 'correction'>('');

  if (!linked) return <Alert severity="info">Your user account is not linked to an employee record, so there is no personal data to show.</Alert>;
  const p = profile.data;
  const clock = (eventType: string) => toast.run(async () => {
    const r = await post('/attendance/events', { employeeId: user!.employeeId, eventType });
    toast.show(r.duplicate ? 'Already recorded a moment ago' : `${eventType === 'IN' ? 'Clocked in' : 'Clocked out'} at ${r.eventTime.slice(11, 16)} UTC`, 'success');
  });
  return (
    <>
      <Loading loading={profile.loading} error={profile.error} />
      {p && (
        <Section title={`${p.firstName} ${p.lastName} (${p.employeeNo})`} action={
          <Box sx={{ display: 'flex', gap: 1 }}>
            <Button variant="contained" onClick={() => clock('IN')}>Clock in</Button>
            <Button variant="outlined" onClick={() => clock('OUT')}>Clock out</Button>
          </Box>}>
          <Typography variant="body2" color="text.secondary">{p.positionTitle} · {p.departmentName} · {p.branchName} · hired {p.hireDate}</Typography>
        </Section>
      )}
      <Grid container spacing={2} sx={{ mb: 2 }}>
        {(bal.data ? bal.data.data.filter((b: any) => b.tracked) : []).slice(0, 4).map((b: any) => (
          <Grid item xs={6} md={3} key={b.leaveTypeId}><Stat label={b.name} value={b.available} sub={`days available of ${Number(b.entitled) + Number(b.carriedOver)} (${b.pending} pending)`} /></Grid>
        ))}
      </Grid>
      <Grid container spacing={2}>
        <Grid item xs={12} lg={6}>
          <Section title="My leave" action={<Button variant="contained" size="small" onClick={() => setDlg('leave')}>Request leave</Button>}>
            {leave.data && <DataTable rows={leave.data.data} columns={[{ key: 'leaveTypeName', label: 'Type' }, { key: 'startDate', label: 'From' }, { key: 'endDate', label: 'To' },
              { key: 'days', label: 'Days', align: 'right' }, { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> },
              { key: 'a', label: '', render: (r: any) => (r.status === 'PENDING' || (r.status === 'APPROVED' && r.startDate > new Date().toISOString().slice(0, 10)) ? (
                <Button size="small" onClick={() => toast.run(async () => { await post(`/leave/requests/${r.id}/cancel`); leave.reload(); bal.reload(); }, 'Leave cancelled')}>Cancel</Button>) : null) }]} />}
          </Section>
          <Section title="My payslips">
            {slips.data && <DataTable rows={slips.data.data} empty="No payslips yet" onRowClick={(r: any) => setSlip(r.id)} columns={[{ key: 'periodCode', label: 'Period' },
              { key: 'payDate', label: 'Paid' }, { key: 'grossPay', label: 'Gross', align: 'right', render: (r: any) => fmtMoney(r.grossPay) },
              { key: 'netPay', label: 'Net', align: 'right', render: (r: any) => fmtMoney(r.netPay, org ? org.currency : '') }]} />}
          </Section>
        </Grid>
        <Grid item xs={12} lg={6}>
          <Section title="My attendance, last 30 days" action={<Button size="small" onClick={() => setDlg('correction')}>Request correction</Button>}>
            {att.data && <Box sx={{ maxHeight: 480, overflow: 'auto' }}><DataTable rows={att.data.data} empty="No processed attendance yet" columns={[{ key: 'workDate', label: 'Date' },
              { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> },
              { key: 'firstIn', label: 'In', render: (r: any) => (r.firstIn ? r.firstIn.slice(11, 16) : '') }, { key: 'lastOut', label: 'Out', render: (r: any) => (r.lastOut ? r.lastOut.slice(11, 16) : '') },
              { key: 'workedMinutes', label: 'Worked', align: 'right', render: (r: any) => fmtHours(r.workedMinutes) },
              { key: 'lateMinutes', label: 'Late', align: 'right', render: (r: any) => (r.lateMinutes ? `${r.lateMinutes} min` : '') }]} /></Box>}
          </Section>
        </Grid>
      </Grid>
      <Grid container spacing={2}>
        <Grid item xs={12} lg={6}><MyWork /></Grid>
        <Grid item xs={12} lg={6}><MyPerformance /></Grid>
      </Grid>
      <Grid container spacing={2}>
        <Grid item xs={12} lg={6}><MyTraining /></Grid>
        <Grid item xs={12} lg={6}><MySafety /></Grid>
      </Grid>
      <FormDialog open={dlg === 'leave'} title="Request leave" onClose={() => setDlg('')}
        fields={[{ key: 'leaveTypeId', label: 'Type', type: 'select', required: true, options: (types.data ? types.data.data : []).map((t: any) => ({ value: t.id, label: t.name })) },
          { key: 'startDate', label: 'From', type: 'date', required: true }, { key: 'endDate', label: 'To', type: 'date', required: true },
          { key: 'halfDay', label: 'Half day', type: 'select', options: [{ value: 'false', label: 'No' }, { value: 'true', label: 'Yes (same start and end date)' }] },
          { key: 'reason', label: 'Reason' }]}
        onSubmit={(v) => toast.run(async () => { await post('/leave/requests', { ...v, employeeId: user!.employeeId, leaveTypeId: Number(v.leaveTypeId) }); leave.reload(); bal.reload(); }, 'Leave request sent for approval')} />
      <FormDialog open={dlg === 'correction'} title="Request attendance correction" onClose={() => setDlg('')} initial={{ eventType: 'OUT' }}
        fields={[{ key: 'workDate', label: 'Work date', type: 'date', required: true },
          { key: 'eventType', label: 'Missing event', type: 'select', required: true, options: [{ value: 'IN', label: 'Clock in' }, { value: 'OUT', label: 'Clock out' }] },
          { key: 'eventTime', label: 'Actual time (UTC)', type: 'datetime-local', required: true }, { key: 'reason', label: 'Reason', required: true }]}
        onSubmit={(v) => toast.run(async () => { await post('/attendance/corrections', { ...v, employeeId: user!.employeeId }); }, 'Correction sent for approval')} />
      {slip && <Payslip id={slip} onClose={() => setSlip(null)} />}
      {toast.node}
    </>
  );
}

export default function Page() {
  return <Layout title="Employee Self-Service"><SelfService /></Layout>;
}
