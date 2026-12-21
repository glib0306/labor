import React, { useState } from 'react';
import { Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Grid, MenuItem, Tab, Tabs, TextField, Typography } from '@mui/material';
import Layout from '../components/Layout';
import { ConfirmDialog, DataTable, Facts, FormDialog, Loading, Section, Stat, StatusChip, label, useLoad, useToast } from '../components/ui';
import CertificatePrint from '../components/CertificatePrint';
import { findEmployee, fmtDateTime, get, post, put, qs, today } from '../lib/api';
import { useAuth } from '../lib/auth';

const COURSE_CATEGORIES = ['INDUCTION', 'TECHNICAL', 'SAFETY', 'COMPLIANCE', 'SOFT_SKILLS', 'OTHER'];
const person = (r: any) => `${r.lastName}, ${r.firstName} (${r.employeeNo})`;
const hhmm = (v: string) => (v ? String(v).slice(0, 16).replace('T', ' ') : '');

// ------------------------------------------------------------ sessions
function Sessions() {
  const { can } = useAuth();
  const toast = useToast();
  const [status, setStatus] = useState('SCHEDULED');
  const [create, setCreate] = useState(false);
  const [detail, setDetail] = useState<number | null>(null);
  const courses = useLoad(() => get('/training/courses?pageSize=200'), []);
  const { data, loading, error, reload } = useLoad(() => get(`/training/sessions${qs({ status })}`), [status]);
  return (
    <Section title="Training sessions" action={
      <Box sx={{ display: 'flex', gap: 1 }}>
        <TextField size="small" select label="Status" value={status} onChange={(e) => setStatus(e.target.value)} sx={{ minWidth: 150 }}>
          <MenuItem value="">All</MenuItem>{['SCHEDULED', 'COMPLETED', 'CANCELLED'].map((x) => <MenuItem key={x} value={x}>{label(x)}</MenuItem>)}
        </TextField>
        {can('training.manage') && <Button variant="contained" onClick={() => setCreate(true)}>Schedule session</Button>}
      </Box>}>
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={data.data} empty="No sessions" onRowClick={(r) => setDetail(r.id)} columns={[
        { key: 'courseTitle', label: 'Course', render: (r: any) => `${r.courseCode}: ${r.courseTitle}` },
        { key: 'startAt', label: 'Starts (UTC)', render: (r: any) => hhmm(r.startAt) }, { key: 'location', label: 'Location' }, { key: 'trainer', label: 'Trainer' },
        { key: 'enrolled', label: 'Places', align: 'right', render: (r: any) => `${r.enrolled + r.attended + r.absent} / ${r.capacity}` },
        { key: 'requested', label: 'Requests', align: 'right', render: (r: any) => (r.requested ? <StatusChip value="REQUESTED" /> : '') },
        { key: 'attended', label: 'Attended', align: 'right', render: (r: any) => (r.attended + r.absent ? `${r.attended} of ${r.attended + r.absent}` : '') },
        { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> }]} />}
      <FormDialog open={create} title="Schedule training session" onClose={() => setCreate(false)} initial={{ capacity: 12 }}
        fields={[{ key: 'courseId', label: 'Course', type: 'select', required: true,
          options: (courses.data ? courses.data.data : []).filter((c: any) => c.status === 'ACTIVE').map((c: any) => ({ value: c.id, label: `${c.code}: ${c.title}` })) },
          { key: 'capacity', label: 'Capacity', type: 'number', required: true },
          { key: 'startAt', label: 'Starts (UTC)', type: 'datetime-local', required: true }, { key: 'endAt', label: 'Ends (UTC)', type: 'datetime-local', required: true },
          { key: 'location', label: 'Location' }, { key: 'trainer', label: 'Trainer' }]}
        onSubmit={(v) => toast.run(async () => { await post('/training/sessions', { ...v, courseId: Number(v.courseId), capacity: Number(v.capacity) }); reload(); }, 'Session scheduled')} />
      {detail && <SessionDialog id={detail} onClose={() => { setDetail(null); reload(); }} />}
      {toast.node}
    </Section>
  );
}

function SessionDialog({ id, onClose }: { id: number; onClose: () => void }) {
  const { can, user } = useAuth();
  const toast = useToast();
  const { data: s, loading, error, reload } = useLoad(() => get(`/training/sessions/${id}`), [id]);
  const [enroll, setEnroll] = useState(false);
  const [result, setResult] = useState<any | null>(null);
  const [cancel, setCancel] = useState(false);
  const [cert, setCert] = useState<number | null>(null);
  const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const started = s && String(s.startAt) <= now;
  const ended = s && String(s.endAt) <= now;
  const scheduled = s && s.status === 'SCHEDULED';
  const mark = (enrollmentId: number, attended: boolean) => toast.run(async () => {
    await post(`/training/sessions/${id}/attendance`, { records: [{ enrollmentId, attended }] }); reload();
  });
  const markAll = () => toast.run(async () => {
    const records = s.enrollments.filter((e: any) => e.status === 'ENROLLED').map((e: any) => ({ enrollmentId: e.id, attended: true }));
    await post(`/training/sessions/${id}/attendance`, { records }); reload();
  }, 'Everyone enrolled marked as attended');
  return (
    <Dialog open onClose={onClose} maxWidth="lg" fullWidth>
      <DialogTitle>{s ? `${s.courseCode}: ${s.courseTitle}` : 'Training session'}</DialogTitle>
      <DialogContent dividers>
        <Loading loading={loading} error={error} />
        {s && <>
          <Facts items={[['Status', <StatusChip key="s" value={s.status} />], ['When (UTC)', `${hhmm(s.startAt)} to ${hhmm(s.endAt)}`], ['Location', s.location],
            ['Trainer', s.trainer], ['Capacity', s.capacity], ['Duration', `${Number(s.durationHours)} h`],
            ['Pass score', s.passScore !== null ? s.passScore : 'No exam (attendance is enough)'],
            ['Certificate', s.validityMonths ? `Valid ${s.validityMonths} months` : 'Does not expire'], ['Grants skill', s.grantsSkill]]} />
          <Box sx={{ display: 'flex', gap: 1, mb: 1, flexWrap: 'wrap' }}>
            {scheduled && can('training.manage') && !started && <Button size="small" variant="outlined" onClick={() => setEnroll(true)}>Enroll employees</Button>}
            {scheduled && can('training.record') && started && s.enrollments.some((e: any) => e.status === 'ENROLLED') && <Button size="small" variant="outlined" onClick={markAll}>Mark all attended</Button>}
            {scheduled && can('training.record') && ended && (
              <Button size="small" variant="contained" onClick={() => toast.run(async () => { await post(`/training/sessions/${id}/complete`); reload(); }, 'Session completed')}>Complete session</Button>)}
            {scheduled && can('training.manage') && !started && <Button size="small" color="error" onClick={() => setCancel(true)}>Cancel session</Button>}
          </Box>
          {scheduled && !started && can('training.record') && <Typography variant="caption" color="text.secondary">Attendance can be marked once the session has started.</Typography>}
          <DataTable rows={s.enrollments} empty="Nobody enrolled yet" columns={[
            { key: 'employee', label: 'Employee', render: (r: any) => person(r) }, { key: 'departmentName', label: 'Department' },
            { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> },
            { key: 'score', label: 'Score', align: 'right', render: (r: any) => (r.passed === null || r.passed === undefined ? '' : `${r.score === null ? '' : r.score} ${r.passed ? 'passed' : 'failed'}`) },
            { key: 'certificateNo', label: 'Certificate', render: (r: any) => (r.certificateId ? <Button size="small" onClick={() => setCert(r.certificateId)}>{r.certificateNo}</Button> : '') },
            { key: 'x', label: '', render: (r: any) => (
              <Box sx={{ display: 'flex', gap: 0.5 }}>
                {r.status === 'REQUESTED' && scheduled && can('training.manage') && r.requestedBy !== (user && user.id) && <>
                  <Button size="small" onClick={() => toast.run(async () => { await post(`/training/enrollments/${r.id}/decide`, { decision: 'APPROVED' }); reload(); }, 'Request approved')}>Approve</Button>
                  <Button size="small" color="error" onClick={() => toast.run(async () => { await post(`/training/enrollments/${r.id}/decide`, { decision: 'REJECTED' }); reload(); }, 'Request rejected')}>Reject</Button>
                </>}
                {started && s.status !== 'CANCELLED' && can('training.record') && ['ENROLLED', 'ATTENDED', 'ABSENT'].includes(r.status) && r.passed === null && <>
                  {r.status !== 'ATTENDED' && <Button size="small" onClick={() => mark(r.id, true)}>Attended</Button>}
                  {r.status !== 'ABSENT' && <Button size="small" color="inherit" onClick={() => mark(r.id, false)}>Absent</Button>}
                </>}
                {r.status === 'ATTENDED' && r.passed === null && can('training.record') && <Button size="small" variant="outlined" onClick={() => setResult(r)}>Result</Button>}
                {['REQUESTED', 'ENROLLED'].includes(r.status) && !started && can('training.manage') && (
                  <Button size="small" color="inherit" onClick={() => toast.run(async () => { await post(`/training/enrollments/${r.id}/cancel`); reload(); }, 'Enrollment cancelled')}>Remove</Button>)}
              </Box>) }]} />
        </>}
      </DialogContent>
      <DialogActions><Button onClick={onClose}>Close</Button></DialogActions>
      <FormDialog open={enroll} title="Enroll employees" onClose={() => setEnroll(false)}
        fields={[{ key: 'numbers', label: 'Employee numbers', required: true, helper: 'Separate with commas or spaces' }]}
        onSubmit={(v) => toast.run(async () => {
          const nos = String(v.numbers).split(/[\s,;]+/).filter(Boolean);
          const ids: number[] = [];
          for (const no of nos) ids.push((await findEmployee(no)).id);
          const r = await post(`/training/sessions/${id}/enrollments`, { employeeIds: ids });
          toast.show(`${r.added} enrolled${r.skipped.length ? `; skipped ${r.skipped.length} (${r.skipped.map((x: any) => x.reason).join(', ')})` : ''}`, r.skipped.length ? 'info' : 'success');
          reload();
        })} />
      <FormDialog open={!!result} title={result ? `Result for ${person(result)}` : ''} onClose={() => setResult(null)} initial={{ examDate: today() }}
        fields={[{ key: 'examDate', label: 'Date', type: 'date', required: true },
          { key: 'score', label: 'Score (0-100)', type: 'number', required: !!(s && s.passScore !== null), helper: s && s.passScore !== null ? `Pass score ${s.passScore}` : 'No exam: leave empty to pass on attendance' },
          { key: 'notes', label: 'Notes' }]}
        onSubmit={(v) => toast.run(async () => {
          const r = await post(`/training/enrollments/${result.id}/result`, v);
          toast.show(r.passed ? 'Passed: certificate issued' : 'Result recorded: not passed', r.passed ? 'success' : 'info');
          reload();
        })} />
      <ConfirmDialog open={cancel} title="Cancel session" confirmLabel="Cancel session" onClose={() => setCancel(false)}
        text="Everyone enrolled or waiting is told the session is cancelled."
        onConfirm={() => toast.run(async () => { await put(`/training/sessions/${id}`, { status: 'CANCELLED' }); reload(); }, 'Session cancelled')} />
      {cert && <CertificatePrint id={cert} onClose={() => setCert(null)} />}
      {toast.node}
    </Dialog>
  );
}

// ------------------------------------------------------------ certificates
function Certificates() {
  const { can } = useAuth();
  const toast = useToast();
  const [state, setState] = useState('EXPIRING');
  const [add, setAdd] = useState(false);
  const [revoke, setRevoke] = useState<any | null>(null);
  const [print, setPrint] = useState<number | null>(null);
  const { data, loading, error, reload } = useLoad(() => get(`/training/certificates${qs({ state })}`), [state]);
  return (
    <Section title="Certificates and licences" action={
      <Box sx={{ display: 'flex', gap: 1 }}>
        <TextField size="small" select label="State" value={state} onChange={(e) => setState(e.target.value)} sx={{ minWidth: 170 }}>
          <MenuItem value="">All</MenuItem>
          {[['VALID', 'Valid'], ['EXPIRING', 'Expiring in 60 days'], ['EXPIRED', 'Expired'], ['REVOKED', 'Revoked']].map(([v, l]) => <MenuItem key={v} value={v}>{l}</MenuItem>)}
        </TextField>
        {can('training.record') && <Button variant="contained" onClick={() => setAdd(true)}>Record external certificate</Button>}
      </Box>}>
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={data.data} empty="No certificates in this state" columns={[
        { key: 'employee', label: 'Employee', render: (r: any) => person(r) }, { key: 'departmentName', label: 'Department' },
        { key: 'title', label: 'Certificate' }, { key: 'skillCode', label: 'Skill' }, { key: 'issuedOn', label: 'Issued' },
        { key: 'expiresOn', label: 'Expires', render: (r: any) => r.expiresOn || 'No expiry' },
        { key: 'state', label: 'State', render: (r: any) => <StatusChip value={r.state} /> },
        { key: 'x', label: '', render: (r: any) => (
          <Box sx={{ display: 'flex', gap: 0.5 }}>
            <Button size="small" onClick={() => setPrint(r.id)}>Print</Button>
            {r.state !== 'REVOKED' && can('training.manage') && <Button size="small" color="error" onClick={() => setRevoke(r)}>Revoke</Button>}
          </Box>) }]} />}
      <FormDialog open={add} title="Record external certificate or licence" onClose={() => setAdd(false)} initial={{ issuedOn: today() }}
        fields={[{ key: 'employeeNo', label: 'Employee number', required: true }, { key: 'title', label: 'Title', required: true },
          { key: 'issuer', label: 'Issued by' }, { key: 'issuedOn', label: 'Issued on', type: 'date', required: true },
          { key: 'expiresOn', label: 'Expires on', type: 'date' },
          { key: 'skillCode', label: 'Skill it certifies', helper: 'e.g. FORKLIFT; renews that skill for scheduling' },
          { key: 'skillLevel', label: 'Skill level', type: 'select', options: [1, 2, 3, 4, 5].map((n) => ({ value: n, label: String(n) })) }]}
        onSubmit={(v) => toast.run(async () => {
          const emp = await findEmployee(v.employeeNo);
          const { employeeNo: _no, ...rest } = v;
          await post('/training/certificates', { ...rest, employeeId: emp.id, skillLevel: v.skillLevel ? Number(v.skillLevel) : undefined });
          reload();
        }, 'Certificate recorded')} />
      <FormDialog open={!!revoke} title={revoke ? `Revoke ${revoke.certificateNo}` : ''} onClose={() => setRevoke(null)}
        fields={[{ key: 'reason', label: 'Reason', required: true, helper: 'A skill granted by this certificate lapses unless another valid certificate covers it' }]}
        onSubmit={(v) => toast.run(async () => { await post(`/training/certificates/${revoke.id}/revoke`, v); reload(); }, 'Certificate revoked')} />
      {print && <CertificatePrint id={print} onClose={() => setPrint(null)} />}
      {toast.node}
    </Section>
  );
}

// ------------------------------------------------------------ courses
function Courses() {
  const { can } = useAuth();
  const toast = useToast();
  const [edit, setEdit] = useState<any | null>(null);
  const { data, loading, error, reload } = useLoad(() => get('/training/courses?pageSize=200'), []);
  return (
    <Section title="Course catalog" action={can('training.manage') && <Button variant="contained" onClick={() => setEdit({})}>New course</Button>}>
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={data.data} empty="No courses" onRowClick={can('training.manage') ? (r) => setEdit(r) : undefined} columns={[
        { key: 'code', label: 'Code' }, { key: 'title', label: 'Title' }, { key: 'category', label: 'Category', render: (r: any) => label(r.category) },
        { key: 'durationHours', label: 'Hours', align: 'right', render: (r: any) => Number(r.durationHours) },
        { key: 'passScore', label: 'Pass score', align: 'right', render: (r: any) => (r.passScore === null ? '' : Number(r.passScore)) },
        { key: 'validityMonths', label: 'Valid (months)', align: 'right' }, { key: 'grantsSkill', label: 'Grants skill' },
        { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> }]} />}
      <FormDialog open={!!edit} title={edit && edit.id ? `Edit ${edit.code}` : 'New course'} onClose={() => setEdit(null)}
        initial={edit && edit.id ? { ...edit, durationHours: Number(edit.durationHours), passScore: edit.passScore === null ? '' : Number(edit.passScore) } : { category: 'TECHNICAL' }}
        fields={[{ key: 'code', label: 'Code', required: true }, { key: 'title', label: 'Title', required: true },
          { key: 'category', label: 'Category', type: 'select', required: true, options: COURSE_CATEGORIES.map((c) => ({ value: c, label: label(c) })) },
          { key: 'durationHours', label: 'Duration (hours)', type: 'number', required: true },
          { key: 'passScore', label: 'Pass score', type: 'number', helper: 'Empty: attendance is enough' },
          { key: 'validityMonths', label: 'Certificate valid (months)', type: 'number', helper: 'Empty: does not expire' },
          { key: 'grantsSkill', label: 'Grants skill', helper: 'Skill code renewed on passing, e.g. FORKLIFT' },
          { key: 'skillLevel', label: 'Skill level', type: 'select', options: [1, 2, 3, 4, 5].map((n) => ({ value: n, label: String(n) })) },
          { key: 'description', label: 'Description' },
          ...(edit && edit.id ? [{ key: 'status', label: 'Status', type: 'select' as const, options: [{ value: 'ACTIVE', label: 'Active' }, { value: 'INACTIVE', label: 'Inactive' }] }] : [])]}
        onSubmit={(v) => toast.run(async () => {
          const body: Record<string, any> = {};
          for (const k of ['code', 'title', 'category', 'durationHours', 'passScore', 'validityMonths', 'grantsSkill', 'skillLevel', 'description', 'status']) if (v[k] !== undefined) body[k] = v[k];
          for (const k of ['validityMonths', 'skillLevel']) if (body[k] !== undefined) body[k] = Number(body[k]);
          if (body.grantsSkill) body.grantsSkill = String(body.grantsSkill).toUpperCase();
          if (edit && edit.id) await put(`/training/courses/${edit.id}`, body); else await post('/training/courses', body);
          reload();
        }, 'Course saved')} />
      {toast.node}
    </Section>
  );
}

function Overview() {
  const { data } = useLoad(() => get('/training/report').catch(() => null), []);
  if (!data) return null;
  return (
    <Grid container spacing={2} sx={{ mb: 2 }}>
      <Grid item xs={6} md={2.4}><Stat label="Sessions, last 12 months" value={data.totals.sessions} /></Grid>
      <Grid item xs={6} md={2.4}><Stat label="Attendance rate" value={data.totals.attendanceRate === null ? '-' : `${data.totals.attendanceRate}%`} sub={`${data.totals.hours} training hours`} /></Grid>
      <Grid item xs={6} md={2.4}><Stat label="Pass rate" value={data.totals.passRate === null ? '-' : `${data.totals.passRate}%`} /></Grid>
      <Grid item xs={6} md={2.4}><Stat label="Certificates expiring" value={data.certificates.EXPIRING} sub={`${data.certificates.EXPIRED} already expired`} /></Grid>
      <Grid item xs={6} md={2.4}><Stat label="Requests to review" value={data.pendingRequests} /></Grid>
    </Grid>
  );
}

function Training() {
  const [tab, setTab] = useState(0);
  return (
    <>
      <Overview />
      <Tabs value={tab} onChange={(_, t) => setTab(t)} sx={{ mb: 2 }}>
        <Tab label="Sessions" /><Tab label="Certificates" /><Tab label="Courses" />
      </Tabs>
      {tab === 0 && <Sessions />}
      {tab === 1 && <Certificates />}
      {tab === 2 && <Courses />}
    </>
  );
}

export default function Page() {
  return <Layout title="Training and Qualifications"><Training /></Layout>;
}
