import React, { useState } from 'react';
import { useRouter } from 'next/router';
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Divider, MenuItem, Tab, Tabs, TextField, Typography } from '@mui/material';
import Layout from '../components/Layout';
import {
  ConfirmDialog, DataTable, Facts, FormDialog, Loading, PrintDialog, Section, StatusChip, label, useLoad, useToast,
} from '../components/ui';
import { download, fileToBase64, fmtDateTime, fmtMoney, get, post, put, qs, today } from '../lib/api';
import { useAuth } from '../lib/auth';

const CATEGORIES = ['PERMANENT', 'TEMPORARY', 'CONTRACT', 'SEASONAL', 'PART_TIME', 'FULL_TIME', 'CASUAL', 'DAILY_WAGE', 'FREELANCE', 'INTERNSHIP', 'TRAINEE'];
const STAGES = ['APPLIED', 'SCREENING', 'INTERVIEW', 'EXAMINATION', 'SELECTED', 'OFFERED', 'HIRED', 'REJECTED', 'WITHDRAWN'];
const DOC_TYPES = ['CV', 'COVER_LETTER', 'ID', 'CERTIFICATE', 'REFERENCE', 'OTHER'];
const opts = (xs: string[]) => xs.map((x) => ({ value: x, label: label(x) }));
const name = (r: any) => `${r.firstName} ${r.lastName}`;

/** Departments and positions for the forms; empty if the role cannot read the organization structure. */
function useOrgLookups() {
  const depts = useLoad(() => get('/departments?pageSize=200').catch(() => ({ data: [] })), []);
  const positions = useLoad(() => get('/positions?pageSize=200').catch(() => ({ data: [] })), []);
  return {
    departments: (depts.data ? depts.data.data : []).map((d: any) => ({ value: d.id, label: d.name })),
    positions: (positions.data ? positions.data.data : []).map((p: any) => ({ value: p.id, label: p.title })),
  };
}

// ------------------------------------------------------------ recruitment requests
function Requests() {
  const { can, user } = useAuth();
  const toast = useToast();
  const lookups = useOrgLookups();
  const [status, setStatus] = useState('');
  const [create, setCreate] = useState(false);
  const [decide, setDecide] = useState<{ row: any; decision: string } | null>(null);
  const [open, setOpen] = useState<any | null>(null);
  const { data, loading, error, reload } = useLoad(() => get(`/recruitment/requests${qs({ status })}`), [status]);
  return (
    <Section title="Recruitment requests" action={
      <Box sx={{ display: 'flex', gap: 1 }}>
        <TextField size="small" select label="Status" value={status} onChange={(e) => setStatus(e.target.value)} sx={{ minWidth: 150 }}>
          <MenuItem value="">All</MenuItem>{['PENDING', 'APPROVED', 'REJECTED', 'FILLED', 'CANCELLED'].map((x) => <MenuItem key={x} value={x}>{label(x)}</MenuItem>)}
        </TextField>
        {can('recruitment.request') && <Button variant="contained" onClick={() => setCreate(true)}>New request</Button>}
      </Box>}>
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={data.data} empty="No recruitment requests" columns={[
        { key: 'title', label: 'Title' }, { key: 'departmentName', label: 'Department' },
        { key: 'headcount', label: 'Headcount', align: 'right' }, { key: 'employmentCategory', label: 'Category', render: (r: any) => label(r.employmentCategory) },
        { key: 'neededBy', label: 'Needed by' }, { key: 'requestedByName', label: 'Requested by' },
        { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> },
        { key: 'a', label: '', render: (r: any) => (
          <Box sx={{ display: 'flex', gap: 0.5 }}>
            {r.status === 'PENDING' && can('recruitment.approve') && r.requestedBy !== (user && user.id) && <>
              <Button size="small" onClick={() => setDecide({ row: r, decision: 'APPROVED' })}>Approve</Button>
              <Button size="small" color="error" onClick={() => setDecide({ row: r, decision: 'REJECTED' })}>Reject</Button>
            </>}
            {r.status === 'APPROVED' && Number(r.vacancies) === 0 && can('recruitment.manage') && <Button size="small" onClick={() => setOpen(r)}>Open vacancy</Button>}
            {(r.status === 'PENDING' || r.status === 'APPROVED') && (r.requestedBy === (user && user.id) || can('recruitment.manage')) && (
              <Button size="small" color="inherit" onClick={() => toast.run(async () => { await post(`/recruitment/requests/${r.id}/cancel`); reload(); }, 'Request cancelled')}>Cancel</Button>)}
          </Box>) }]} />}
      <FormDialog open={create} title="New recruitment request" onClose={() => setCreate(false)} initial={{ headcount: 1, employmentCategory: 'PERMANENT' }}
        fields={[{ key: 'title', label: 'Job title', required: true },
          { key: 'departmentId', label: 'Department', type: 'select', required: true, options: lookups.departments },
          { key: 'positionId', label: 'Position', type: 'select', options: lookups.positions },
          { key: 'headcount', label: 'Headcount', type: 'number', required: true },
          { key: 'employmentCategory', label: 'Employment category', type: 'select', required: true, options: opts(CATEGORIES) },
          { key: 'neededBy', label: 'Needed by', type: 'date' }, { key: 'justification', label: 'Justification' }]}
        onSubmit={(v) => toast.run(async () => {
          await post('/recruitment/requests', { ...v, departmentId: Number(v.departmentId), positionId: v.positionId ? Number(v.positionId) : undefined, headcount: Number(v.headcount) });
          reload();
        }, 'Request sent for approval')} />
      <ConfirmDialog open={!!decide} withComment title={decide ? `${decide.decision === 'APPROVED' ? 'Approve' : 'Reject'} recruitment request` : ''}
        text={decide ? `${decide.row.departmentName}: ${decide.row.headcount} x ${decide.row.title}${decide.decision === 'REJECTED' ? '. Give the reason below.' : ''}` : ''}
        confirmLabel={decide && decide.decision === 'APPROVED' ? 'Approve' : 'Reject'} onClose={() => setDecide(null)}
        onConfirm={(comment) => toast.run(async () => { await post(`/recruitment/requests/${decide!.row.id}/decide`, { decision: decide!.decision, comment }); reload(); }, 'Decision recorded')} />
      <FormDialog open={!!open} title="Open a vacancy from this request" onClose={() => setOpen(null)}
        initial={open ? { title: open.title, openings: open.headcount } : {}}
        fields={[{ key: 'title', label: 'Vacancy title', required: true }, { key: 'openings', label: 'Openings', type: 'number', required: true },
          { key: 'closingDate', label: 'Closing date', type: 'date' }, { key: 'description', label: 'Description' }, { key: 'requirements', label: 'Requirements' }]}
        onSubmit={(v) => toast.run(async () => { await post('/recruitment/vacancies', { ...v, requestId: open.id, openings: Number(v.openings) }); reload(); }, 'Vacancy opened')} />
      {toast.node}
    </Section>
  );
}

// ------------------------------------------------------------ vacancies
function Vacancies({ onShowCandidates }: { onShowCandidates: (vacancyId: number) => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const lookups = useOrgLookups();
  const [status, setStatus] = useState('OPEN');
  const [edit, setEdit] = useState<any | null>(null);
  const [addFor, setAddFor] = useState<any | null>(null);
  const { data, loading, error, reload } = useLoad(() => get(`/recruitment/vacancies${qs({ status })}`), [status]);
  return (
    <Section title="Vacancies" action={
      <Box sx={{ display: 'flex', gap: 1 }}>
        <TextField size="small" select label="Status" value={status} onChange={(e) => setStatus(e.target.value)} sx={{ minWidth: 150 }}>
          <MenuItem value="">All</MenuItem>{['OPEN', 'CLOSED', 'FILLED', 'CANCELLED'].map((x) => <MenuItem key={x} value={x}>{label(x)}</MenuItem>)}
        </TextField>
        {can('recruitment.manage') && <Button variant="contained" onClick={() => setEdit({})}>New vacancy</Button>}
      </Box>}>
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={data.data} empty="No vacancies" columns={[
        { key: 'code', label: 'Code' }, { key: 'title', label: 'Title' }, { key: 'departmentName', label: 'Department' },
        { key: 'openings', label: 'Openings', align: 'right' }, { key: 'closingDate', label: 'Closes' },
        { key: 'applications', label: 'Candidates', align: 'right', render: (r: any) => <Button size="small" onClick={() => onShowCandidates(r.id)}>{r.applications}</Button> },
        { key: 'pipeline', label: 'In progress', render: (r: any) => ['SCREENING', 'INTERVIEW', 'EXAMINATION', 'SELECTED', 'OFFERED', 'HIRED']
          .filter((s) => r.stages[s]).map((s) => `${r.stages[s]} ${label(s)}`).join(' · ') },
        { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> },
        { key: 'a', label: '', render: (r: any) => (can('recruitment.manage') && (r.status === 'OPEN' || r.status === 'CLOSED') ? (
          <Box sx={{ display: 'flex', gap: 0.5 }}>
            {r.status === 'OPEN' && <Button size="small" onClick={() => setAddFor(r)}>Add applicant</Button>}
            <Button size="small" onClick={() => setEdit(r)}>Edit</Button>
            <Button size="small" color="inherit" onClick={() => toast.run(async () => { await put(`/recruitment/vacancies/${r.id}`, { status: r.status === 'OPEN' ? 'CLOSED' : 'OPEN' }); reload(); },
              r.status === 'OPEN' ? 'Vacancy closed' : 'Vacancy reopened')}>{r.status === 'OPEN' ? 'Close' : 'Reopen'}</Button>
          </Box>) : null) }]} />}
      <FormDialog open={!!edit} title={edit && edit.id ? `Edit ${edit.code}` : 'New vacancy'} onClose={() => setEdit(null)}
        initial={edit && edit.id ? { title: edit.title, openings: edit.openings, closingDate: edit.closingDate, description: edit.description, requirements: edit.requirements }
          : { openings: 1, employmentCategory: 'PERMANENT' }}
        fields={edit && edit.id ? [{ key: 'title', label: 'Title', required: true }, { key: 'openings', label: 'Openings', type: 'number', required: true },
          { key: 'closingDate', label: 'Closing date', type: 'date' }, { key: 'description', label: 'Description' }, { key: 'requirements', label: 'Requirements' }]
          : [{ key: 'title', label: 'Title', required: true }, { key: 'departmentId', label: 'Department', type: 'select', required: true, options: lookups.departments },
            { key: 'positionId', label: 'Position', type: 'select', options: lookups.positions },
            { key: 'employmentCategory', label: 'Employment category', type: 'select', required: true, options: opts(CATEGORIES) },
            { key: 'openings', label: 'Openings', type: 'number', required: true }, { key: 'closingDate', label: 'Closing date', type: 'date' },
            { key: 'description', label: 'Description' }, { key: 'requirements', label: 'Requirements' }]}
        onSubmit={(v) => toast.run(async () => {
          const body = { ...v, openings: Number(v.openings), departmentId: v.departmentId ? Number(v.departmentId) : undefined, positionId: v.positionId ? Number(v.positionId) : undefined };
          if (edit && edit.id) await put(`/recruitment/vacancies/${edit.id}`, body); else await post('/recruitment/vacancies', body);
          reload();
        }, 'Vacancy saved')} />
      <ApplicantForm open={!!addFor} vacancy={addFor} onClose={() => setAddFor(null)} onSaved={reload} toast={toast} />
      {toast.node}
    </Section>
  );
}

function ApplicantForm({ open, vacancy, onClose, onSaved, toast }: { open: boolean; vacancy: any | null; onClose: () => void; onSaved: () => void; toast: ReturnType<typeof useToast> }) {
  return (
    <FormDialog open={open} title={vacancy ? `New applicant for ${vacancy.code}: ${vacancy.title}` : 'New applicant'} onClose={onClose} submitLabel="Save applicant"
      fields={[{ key: 'firstName', label: 'First name', required: true }, { key: 'lastName', label: 'Last name', required: true },
        { key: 'email', label: 'Email' }, { key: 'phone', label: 'Phone' }, { key: 'dateOfBirth', label: 'Date of birth', type: 'date' },
        { key: 'gender', label: 'Gender', type: 'select', options: [{ value: 'FEMALE', label: 'Female' }, { value: 'MALE', label: 'Male' }, { value: 'OTHER', label: 'Other' }] },
        { key: 'nationalId', label: 'National ID', helper: 'Stored encrypted' }, { key: 'address', label: 'Address' },
        { key: 'source', label: 'Source', helper: 'e.g. referral, job board, walk-in' }, { key: 'notes', label: 'Notes' }]}
      onSubmit={(v) => toast.run(async () => { await post('/recruitment/applicants', { ...v, vacancyId: vacancy ? vacancy.id : undefined }); onSaved(); }, 'Applicant saved')} />
  );
}

// ------------------------------------------------------------ candidates (applications) and the pipeline
function Candidates({ vacancyId, setVacancyId }: { vacancyId: string; setVacancyId: (v: string) => void }) {
  const [stage, setStage] = useState('');
  const [openOnly, setOpenOnly] = useState('true');
  const [detail, setDetail] = useState<number | null>(null);
  const vacancies = useLoad(() => get('/recruitment/vacancies'), []);
  const { data, loading, error, reload } = useLoad(() => get(`/recruitment/applications${qs({ vacancyId, stage, open: stage ? '' : openOnly })}`), [vacancyId, stage, openOnly]);
  return (
    <Section title="Candidates" action={
      <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
        <TextField size="small" select label="Vacancy" value={vacancyId} onChange={(e) => setVacancyId(e.target.value)} sx={{ minWidth: 220 }}>
          <MenuItem value="">All vacancies</MenuItem>
          {(vacancies.data ? vacancies.data.data : []).map((v: any) => <MenuItem key={v.id} value={String(v.id)}>{v.code}: {v.title}</MenuItem>)}
        </TextField>
        <TextField size="small" select label="Stage" value={stage} onChange={(e) => setStage(e.target.value)} sx={{ minWidth: 150 }}>
          <MenuItem value="">Any</MenuItem>{STAGES.map((s) => <MenuItem key={s} value={s}>{label(s)}</MenuItem>)}
        </TextField>
        {!stage && (
          <TextField size="small" select label="Show" value={openOnly} onChange={(e) => setOpenOnly(e.target.value)} sx={{ minWidth: 150 }}>
            <MenuItem value="true">In progress</MenuItem><MenuItem value="">All</MenuItem>
          </TextField>)}
      </Box>}>
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={data.data} empty="No candidates" onRowClick={(r) => setDetail(r.id)} columns={[
        { key: 'name', label: 'Candidate', render: (r: any) => name(r) }, { key: 'vacancy', label: 'Vacancy', render: (r: any) => `${r.vacancyCode}: ${r.vacancyTitle}` },
        { key: 'stage', label: 'Stage', render: (r: any) => <StatusChip value={r.stage} /> },
        { key: 'avgScore', label: 'Interview score', align: 'right', render: (r: any) => (r.avgScore === null ? '' : `${r.avgScore} / 5`) },
        { key: 'examScore', label: 'Exam', align: 'right' }, { key: 'nextInterview', label: 'Next interview', render: (r: any) => fmtDateTime(r.nextInterview) },
        { key: 'updatedAt', label: 'Last change', render: (r: any) => String(r.updatedAt).slice(0, 10) }]} />}
      {detail && <ApplicationDialog id={detail} onClose={() => { setDetail(null); reload(); }} />}
    </Section>
  );
}

function ApplicationDialog({ id, onClose }: { id: number; onClose: () => void }) {
  const { can } = useAuth();
  const router = useRouter();
  const toast = useToast();
  const { data: a, loading, error, reload } = useLoad(() => get(`/recruitment/applications/${id}`), [id]);
  const [dlg, setDlg] = useState<'' | 'move' | 'interview' | 'exam' | 'offer'>('');
  const [move, setMove] = useState('');
  const [evalFor, setEvalFor] = useState<any | null>(null);
  const [letter, setLetter] = useState<number | null>(null);
  const [hire, setHire] = useState(false);
  const manage = can('recruitment.manage');
  const open = a && !['HIRED', 'REJECTED', 'WITHDRAWN'].includes(a.stage);
  const acceptedOffer = a ? a.offers.find((o: any) => o.status === 'ACCEPTED') : null;
  return (
    <Dialog open onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle>{a ? `${name(a.applicant)}: ${a.vacancyCode} ${a.vacancyTitle}` : 'Candidate'}</DialogTitle>
      <DialogContent dividers>
        <Loading loading={loading} error={error} />
        {a && <>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 2, flexWrap: 'wrap' }}>
            <StatusChip value={a.stage} />
            <Box sx={{ flexGrow: 1 }} />
            {manage && open && a.allowedMoves.map((s: string) => (
              <Button key={s} size="small" variant={s === 'REJECTED' || s === 'WITHDRAWN' ? 'text' : 'outlined'} color={s === 'REJECTED' ? 'error' : 'primary'}
                onClick={() => { setMove(s); setDlg('move'); }}>{s === 'REJECTED' ? 'Reject' : s === 'WITHDRAWN' ? 'Withdrawn' : `Move to ${label(s)}`}</Button>))}
            {manage && open && ['APPLIED', 'SCREENING', 'INTERVIEW', 'EXAMINATION'].includes(a.stage) && <>
              <Button size="small" onClick={() => setDlg('interview')}>Schedule interview</Button>
              <Button size="small" onClick={() => setDlg('exam')}>Record exam</Button>
            </>}
            {manage && a.stage === 'SELECTED' && <Button size="small" variant="contained" onClick={() => setDlg('offer')}>Issue offer</Button>}
            {can('recruitment.hire') && a.stage === 'OFFERED' && acceptedOffer && <Button size="small" variant="contained" onClick={() => setHire(true)}>Hire</Button>}
            {a.stage === 'HIRED' && a.employeeId && <Button size="small" onClick={() => router.push(`/employee?id=${a.employeeId}`)}>Open employee record</Button>}
          </Box>
          <Facts items={[['Email', a.applicant.email], ['Phone', a.applicant.phone], ['Date of birth', a.applicant.dateOfBirth], ['National ID', a.applicant.nationalId],
            ['Source', a.applicant.source], ['Applied', String(a.createdAt).slice(0, 10)],
            ['Exam', a.examScore !== null ? `${a.examScore} on ${a.examDate}${a.examNotes ? ` (${a.examNotes})` : ''}` : null],
            ['Interview evaluations', a.evaluationSummary && a.evaluationSummary.count ? `${a.evaluationSummary.count}, average ${a.evaluationSummary.average} / 5 (hire ${a.evaluationSummary.recommendations.HIRE}, maybe ${a.evaluationSummary.recommendations.MAYBE}, no hire ${a.evaluationSummary.recommendations.NO_HIRE})` : null],
            ['Selection note', a.selectionNote], ['Rejection reason', a.rejectionReason]]} />

          <Typography variant="subtitle2" sx={{ mt: 1 }}>Interviews</Typography>
          <DataTable rows={a.interviews} empty="No interviews scheduled" columns={[
            { key: 'scheduledAt', label: 'When', render: (r: any) => fmtDateTime(r.scheduledAt) }, { key: 'mode', label: 'Mode', render: (r: any) => label(r.mode) },
            { key: 'location', label: 'Where' }, { key: 'panel', label: 'Panel' }, { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> },
            { key: 'evaluations', label: 'Evaluations', render: (r: any) => r.evaluations.map((e: any) => `${e.evaluatorName}: ${e.score}/5 ${label(e.recommendation)}`).join('; ') },
            { key: 'x', label: '', render: (r: any) => (
              <Box sx={{ display: 'flex', gap: 0.5 }}>
                {open && (r.status === 'SCHEDULED' || r.status === 'COMPLETED') && (can('recruitment.manage') || can('recruitment.request')) && (
                  <Button size="small" onClick={() => setEvalFor(r)}>Evaluate</Button>)}
                {manage && r.status === 'SCHEDULED' && <>
                  <Button size="small" color="inherit" onClick={() => toast.run(async () => { await post(`/recruitment/interviews/${r.id}/status`, { status: 'NO_SHOW' }); reload(); }, 'Recorded as no-show')}>No-show</Button>
                  <Button size="small" color="inherit" onClick={() => toast.run(async () => { await post(`/recruitment/interviews/${r.id}/status`, { status: 'CANCELLED' }); reload(); }, 'Interview cancelled')}>Cancel</Button>
                </>}
              </Box>) }]} />

          <Typography variant="subtitle2" sx={{ mt: 2 }}>Offers</Typography>
          <DataTable rows={a.offers} empty="No offers" columns={[
            { key: 'offerNo', label: 'Offer' }, { key: 'startDate', label: 'Start' },
            { key: 'baseRate', label: 'Pay', align: 'right', render: (r: any) => `${fmtMoney(r.baseRate, r.currency)} ${label(r.payBasis)}` },
            { key: 'expiresOn', label: 'Expires' }, { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> },
            { key: 'x', label: '', render: (r: any) => (
              <Box sx={{ display: 'flex', gap: 0.5 }}>
                <Button size="small" onClick={() => setLetter(r.id)}>Letter</Button>
                {manage && r.status === 'ISSUED' && ['ACCEPTED', 'DECLINED', 'WITHDRAWN'].map((resp) => (
                  <Button key={resp} size="small" color={resp === 'ACCEPTED' ? 'primary' : 'inherit'}
                    onClick={() => toast.run(async () => { await post(`/recruitment/offers/${r.id}/respond`, { response: resp }); reload(); }, `Offer ${label(resp)}`)}>
                    {resp === 'ACCEPTED' ? 'Accepted' : resp === 'DECLINED' ? 'Declined' : 'Withdraw'}</Button>))}
              </Box>) }]} />

          <Typography variant="subtitle2" sx={{ mt: 2 }}>History</Typography>
          <DataTable rows={a.events} columns={[{ key: 'createdAt', label: 'When', render: (r: any) => fmtDateTime(r.createdAt) },
            { key: 'toStage', label: 'Stage', render: (r: any) => (r.fromStage && r.fromStage !== r.toStage ? `${label(r.fromStage)} → ${label(r.toStage)}` : label(r.toStage)) },
            { key: 'note', label: 'Note' }, { key: 'userName', label: 'By' }]} />
        </>}
      </DialogContent>
      <DialogActions><Button onClick={onClose}>Close</Button></DialogActions>

      <FormDialog open={dlg === 'move'} title={`Move to ${label(move)}`} onClose={() => setDlg('')}
        fields={[{ key: 'note', label: move === 'REJECTED' ? 'Reason for rejection' : move === 'SELECTED' ? 'Why this candidate was selected' : 'Note', required: move === 'REJECTED' }]}
        onSubmit={(v) => toast.run(async () => { await post(`/recruitment/applications/${id}/stage`, { stage: move, note: v.note }); reload(); }, `Moved to ${label(move)}`)} />
      <FormDialog open={dlg === 'interview'} title="Schedule interview" onClose={() => setDlg('')} initial={{ mode: 'IN_PERSON', durationMinutes: 45 }}
        fields={[{ key: 'scheduledAt', label: 'Date and time (UTC)', type: 'datetime-local', required: true },
          { key: 'durationMinutes', label: 'Duration (minutes)', type: 'number' },
          { key: 'mode', label: 'Mode', type: 'select', options: opts(['IN_PERSON', 'PHONE', 'VIDEO']) },
          { key: 'location', label: 'Location' }, { key: 'panel', label: 'Panel members' }]}
        onSubmit={(v) => toast.run(async () => { await post(`/recruitment/applications/${id}/interviews`, { ...v, durationMinutes: v.durationMinutes ? Number(v.durationMinutes) : undefined }); reload(); }, 'Interview scheduled')} />
      <FormDialog open={dlg === 'exam'} title="Record examination result" onClose={() => setDlg('')} initial={{ examDate: today() }}
        fields={[{ key: 'examDate', label: 'Exam date', type: 'date', required: true }, { key: 'score', label: 'Score (0-100)', type: 'number', required: true },
          { key: 'notes', label: 'Notes' }]}
        onSubmit={(v) => toast.run(async () => { await post(`/recruitment/applications/${id}/exam`, v); reload(); }, 'Examination recorded')} />
      <FormDialog open={!!evalFor} title="Interview evaluation" onClose={() => setEvalFor(null)}
        fields={[{ key: 'score', label: 'Score', type: 'select', required: true, options: [1, 2, 3, 4, 5].map((n) => ({ value: n, label: `${n} of 5` })) },
          { key: 'recommendation', label: 'Recommendation', type: 'select', required: true, options: opts(['HIRE', 'MAYBE', 'NO_HIRE']) },
          { key: 'strengths', label: 'Strengths' }, { key: 'concerns', label: 'Concerns' }]}
        onSubmit={(v) => toast.run(async () => { await post(`/recruitment/interviews/${evalFor.id}/evaluations`, { ...v, score: Number(v.score) }); reload(); }, 'Evaluation recorded')} />
      <FormDialog open={dlg === 'offer'} title="Issue job offer" onClose={() => setDlg('')} initial={{ payBasis: 'MONTHLY', hoursPerWeek: 40 }}
        fields={[{ key: 'startDate', label: 'Start date', type: 'date', required: true },
          { key: 'payBasis', label: 'Pay basis', type: 'select', required: true, options: opts(['MONTHLY', 'DAILY', 'HOURLY']) },
          { key: 'baseRate', label: 'Base rate', type: 'number', required: true }, { key: 'hoursPerWeek', label: 'Hours per week', type: 'number' },
          { key: 'contractEndDate', label: 'Contract end date', type: 'date', helper: 'Fixed-term contracts only' },
          { key: 'expiresOn', label: 'Offer expires on', type: 'date', helper: 'Default: 14 days from today' }, { key: 'terms', label: 'Other terms' }]}
        onSubmit={(v) => toast.run(async () => { await post(`/recruitment/applications/${id}/offers`, v); reload(); }, 'Offer issued')} />
      <ConfirmDialog open={hire} title="Hire candidate" confirmLabel="Hire" onClose={() => setHire(false)}
        text={a && acceptedOffer ? `${name(a.applicant)} becomes an employee starting ${acceptedOffer.startDate}, on the terms of offer ${acceptedOffer.offerNo}. Onboarding tasks are created.` : ''}
        onConfirm={() => toast.run(async () => { const r = await post(`/recruitment/applications/${id}/hire`); toast.show(`Hired as ${r.employeeNo}`, 'success'); reload(); })} />
      {letter && <OfferLetter id={letter} onClose={() => setLetter(null)} />}
      {toast.node}
    </Dialog>
  );
}

function OfferLetter({ id, onClose }: { id: number; onClose: () => void }) {
  const { data: o, error } = useLoad(() => get(`/recruitment/offers/${id}/letter`), [id]);
  return (
    <PrintDialog open title="Offer letter" onClose={onClose}>
      {error && <Alert severity="error">{error}</Alert>}
      {o && (
        <Box sx={{ fontSize: 14, lineHeight: 1.6, '& p': { my: 1.5 } }}>
          <Typography variant="h6" sx={{ fontWeight: 700 }}>{o.legalName || o.organizationName}</Typography>
          <Typography variant="body2" color="text.secondary">Offer {o.offerNo} · {String(o.createdAt).slice(0, 10)}</Typography>
          <Divider sx={{ my: 2 }} />
          <p>{o.applicant.firstName} {o.applicant.lastName}{o.applicant.address ? <><br />{o.applicant.address}</> : null}</p>
          <p>Dear {o.applicant.firstName} {o.applicant.lastName},</p>
          <p>We are pleased to offer you employment as <b>{o.positionTitle || o.vacancyTitle}</b> in the {o.departmentName} department of {o.organizationName},
            on a {label(o.employmentCategory)} basis, starting on <b>{o.startDate}</b>{o.contractEndDate ? <> and ending on <b>{o.contractEndDate}</b></> : null}.</p>
          <p>Your pay will be <b>{fmtMoney(o.baseRate, o.currency)}</b> {o.payBasis === 'MONTHLY' ? 'per month' : o.payBasis === 'DAILY' ? 'per day' : 'per hour'},
            for {Number(o.hoursPerWeek)} hours of work per week.</p>
          {o.terms && <p>{o.terms}</p>}
          <p>This offer is open until <b>{o.expiresOn}</b>. Please confirm your acceptance by signing below.</p>
          <p>Yours sincerely,<br />{o.issuedByName}<br />{o.organizationName}</p>
          <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, mt: 6 }}>
            <Box sx={{ borderTop: '1px solid #191919', pt: 0.5 }}>For {o.organizationName}</Box>
            <Box sx={{ borderTop: '1px solid #191919', pt: 0.5 }}>Accepted by {o.applicant.firstName} {o.applicant.lastName}, date</Box>
          </Box>
          {o.status !== 'ISSUED' && <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 3 }}>Offer status: {label(o.status)}</Typography>}
        </Box>
      )}
    </PrintDialog>
  );
}

// ------------------------------------------------------------ applicants
function Applicants() {
  const { can } = useAuth();
  const toast = useToast();
  const [q, setQ] = useState('');
  const [create, setCreate] = useState(false);
  const [detail, setDetail] = useState<number | null>(null);
  const { data, loading, error, reload } = useLoad(() => get(`/recruitment/applicants${qs({ q })}`), [q]);
  return (
    <Section title="Applicants" action={
      <Box sx={{ display: 'flex', gap: 1 }}>
        <TextField size="small" label="Search name, email or phone" value={q} onChange={(e) => setQ(e.target.value)} sx={{ minWidth: 260 }} />
        {can('recruitment.manage') && <Button variant="contained" onClick={() => setCreate(true)}>New applicant</Button>}
      </Box>}>
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={data.data} empty="No applicants" onRowClick={(r) => setDetail(r.id)} columns={[
        { key: 'name', label: 'Name', render: (r: any) => name(r) }, { key: 'email', label: 'Email' }, { key: 'phone', label: 'Phone' },
        { key: 'source', label: 'Source' }, { key: 'applications', label: 'Applications', align: 'right' }, { key: 'documents', label: 'Documents', align: 'right' },
        { key: 'createdAt', label: 'Added', render: (r: any) => String(r.createdAt).slice(0, 10) }]} />}
      <ApplicantForm open={create} vacancy={null} onClose={() => setCreate(false)} onSaved={reload} toast={toast} />
      {detail && <ApplicantDialog id={detail} onClose={() => { setDetail(null); reload(); }} />}
      {toast.node}
    </Section>
  );
}

function ApplicantDialog({ id, onClose }: { id: number; onClose: () => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const { data: ap, loading, error, reload } = useLoad(() => get(`/recruitment/applicants/${id}`), [id]);
  const vacancies = useLoad(() => get('/recruitment/vacancies?status=OPEN'), []);
  const [docType, setDocType] = useState('CV');
  const [apply, setApply] = useState(false);
  const manage = can('recruitment.manage');
  const upload = async (file: File | undefined) => {
    if (!file) return;
    await toast.run(async () => {
      await post(`/recruitment/applicants/${id}/documents`, { docType, fileName: file.name, content: await fileToBase64(file) });
      reload();
    }, 'Document uploaded');
  };
  return (
    <Dialog open onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle>{ap ? name(ap) : 'Applicant'}</DialogTitle>
      <DialogContent dividers>
        <Loading loading={loading} error={error} />
        {ap && <>
          <Facts items={[['Email', ap.email], ['Phone', ap.phone], ['Date of birth', ap.dateOfBirth], ['Gender', label(ap.gender)], ['National ID', ap.nationalId],
            ['Address', ap.address], ['Source', ap.source], ['Notes', ap.notes]]} />
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mt: 1 }}>
            <Typography variant="subtitle2" sx={{ flexGrow: 1 }}>Applications</Typography>
            {manage && <Button size="small" onClick={() => setApply(true)}>Apply to a vacancy</Button>}
          </Box>
          <DataTable rows={ap.applications} empty="No applications" columns={[{ key: 'vacancyCode', label: 'Vacancy', render: (r: any) => `${r.vacancyCode}: ${r.vacancyTitle}` },
            { key: 'stage', label: 'Stage', render: (r: any) => <StatusChip value={r.stage} /> }, { key: 'createdAt', label: 'Applied', render: (r: any) => String(r.createdAt).slice(0, 10) }]} />
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mt: 2 }}>
            <Typography variant="subtitle2" sx={{ flexGrow: 1 }}>Documents</Typography>
            {manage && <>
              <TextField size="small" select label="Type" value={docType} onChange={(e) => setDocType(e.target.value)} sx={{ minWidth: 150 }}>
                {DOC_TYPES.map((t) => <MenuItem key={t} value={t}>{label(t)}</MenuItem>)}
              </TextField>
              <Button size="small" variant="outlined" component="label">Upload file
                <input hidden type="file" accept=".pdf,.png,.jpg,.jpeg,.docx" onChange={(e) => { upload(e.target.files ? e.target.files[0] : undefined); e.target.value = ''; }} />
              </Button>
            </>}
          </Box>
          <Typography variant="caption" color="text.secondary">PDF, PNG, JPEG or DOCX, up to 4 MB. Files are stored encrypted.</Typography>
          <DataTable rows={ap.documents} empty="No documents" columns={[{ key: 'docType', label: 'Type', render: (r: any) => label(r.docType) }, { key: 'fileName', label: 'File' },
            { key: 'sizeBytes', label: 'Size', align: 'right', render: (r: any) => `${Math.max(1, Math.round(r.sizeBytes / 1024))} KB` },
            { key: 'uploadedByName', label: 'Uploaded by' }, { key: 'createdAt', label: 'When', render: (r: any) => String(r.createdAt).slice(0, 10) },
            { key: 'x', label: '', render: (r: any) => <Button size="small" onClick={() => toast.run(() => download(`/recruitment/documents/${r.id}/download`, r.fileName))}>Download</Button> }]} />
        </>}
      </DialogContent>
      <DialogActions><Button onClick={onClose}>Close</Button></DialogActions>
      <FormDialog open={apply} title="Apply to a vacancy" onClose={() => setApply(false)}
        fields={[{ key: 'vacancyId', label: 'Open vacancy', type: 'select', required: true,
          options: (vacancies.data ? vacancies.data.data : []).map((v: any) => ({ value: v.id, label: `${v.code}: ${v.title}` })) }]}
        onSubmit={(v) => toast.run(async () => { await post('/recruitment/applications', { applicantId: id, vacancyId: Number(v.vacancyId) }); reload(); }, 'Application added')} />
      {toast.node}
    </Dialog>
  );
}

// ------------------------------------------------------------ onboarding
function Onboarding() {
  const { can } = useAuth();
  const toast = useToast();
  const [status, setStatus] = useState('PENDING');
  const [waive, setWaive] = useState<any | null>(null);
  const { data, loading, error, reload } = useLoad(() => get(`/recruitment/onboarding${qs({ status })}`), [status]);
  const t = today();
  return (
    <Section title="Onboarding tasks" action={
      <TextField size="small" select label="Status" value={status} onChange={(e) => setStatus(e.target.value)} sx={{ minWidth: 150 }}>
        <MenuItem value="">All</MenuItem>{['PENDING', 'DONE', 'WAIVED'].map((x) => <MenuItem key={x} value={x}>{label(x)}</MenuItem>)}
      </TextField>}>
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={data.data} empty="No onboarding tasks" columns={[
        { key: 'employee', label: 'New hire', render: (r: any) => `${r.lastName}, ${r.firstName} (${r.employeeNo})` }, { key: 'departmentName', label: 'Department' },
        { key: 'hireDate', label: 'Starts' }, { key: 'task', label: 'Task' },
        { key: 'dueDate', label: 'Due', render: (r: any) => (r.status === 'PENDING' && r.dueDate < t ? <><StatusChip value="OVERDUE" /> {r.dueDate}</> : r.dueDate) },
        { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> }, { key: 'completedByName', label: 'By' }, { key: 'note', label: 'Note' },
        { key: 'x', label: '', render: (r: any) => (can('recruitment.manage') ? (r.status === 'PENDING' ? (
          <Box sx={{ display: 'flex', gap: 0.5 }}>
            <Button size="small" onClick={() => toast.run(async () => { await post(`/recruitment/onboarding/${r.id}`, { status: 'DONE' }); reload(); }, 'Task done')}>Done</Button>
            <Button size="small" color="inherit" onClick={() => setWaive(r)}>Waive</Button>
          </Box>) : <Button size="small" color="inherit" onClick={() => toast.run(async () => { await post(`/recruitment/onboarding/${r.id}`, { status: 'PENDING' }); reload(); }, 'Task reopened')}>Reopen</Button>) : null) }]} />}
      <FormDialog open={!!waive} title={waive ? `Waive: ${waive.task}` : ''} onClose={() => setWaive(null)} fields={[{ key: 'note', label: 'Why is it not needed?', required: true }]}
        onSubmit={(v) => toast.run(async () => { await post(`/recruitment/onboarding/${waive.id}`, { status: 'WAIVED', note: v.note }); reload(); }, 'Task waived')} />
      {toast.node}
    </Section>
  );
}

function Recruitment() {
  const { can } = useAuth();
  const [tab, setTab] = useState(can('recruitment.read') ? 2 : 0);
  const [vacancyId, setVacancyId] = useState('');
  const full = can('recruitment.read');
  return (
    <>
      <Tabs value={tab} onChange={(_, t) => setTab(t)} sx={{ mb: 2 }} variant="scrollable">
        <Tab label="Requests" value={0} />
        {full && <Tab label="Vacancies" value={1} />}
        {full && <Tab label="Candidates" value={2} />}
        {full && <Tab label="Applicants" value={3} />}
        {full && <Tab label="Onboarding" value={4} />}
      </Tabs>
      {tab === 0 && <Requests />}
      {tab === 1 && <Vacancies onShowCandidates={(v) => { setVacancyId(String(v)); setTab(2); }} />}
      {tab === 2 && <Candidates vacancyId={vacancyId} setVacancyId={setVacancyId} />}
      {tab === 3 && <Applicants />}
      {tab === 4 && <Onboarding />}
    </>
  );
}

export default function Page() {
  return <Layout title="Recruitment"><Recruitment /></Layout>;
}
