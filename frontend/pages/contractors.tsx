import React, { useState } from 'react';
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Grid, MenuItem, Tab, Tabs, TextField, Typography } from '@mui/material';
import Layout from '../components/Layout';
import Bars from '../components/Bars';
import { DataTable, Facts, FormDialog, Loading, Section, Stat, StatusChip, ExportButton, exportRows, label, useLoad, useToast } from '../components/ui';
import { opts, useDepartments } from '../components/workForms';
import { addDays, fmtDateTime, fmtMoney, get, post, put, qs, today } from '../lib/api';
import { useAuth } from '../lib/auth';

const RATE_BASES = ['DAILY', 'HOURLY', 'UNIT', 'FIXED_MONTHLY'];
const BASIS_TEXT: Record<string, string> = { DAILY: 'per worker-day', HOURLY: 'per hour', UNIT: 'per unit', FIXED_MONTHLY: 'per month' };
const workerName = (w: any) => `${w.firstName} ${w.lastName}`;
const agreementFields = (departments: any[], contractors?: any[]) => [
  ...(contractors ? [{ key: 'contractorId', label: 'Contractor', type: 'select' as const, options: contractors, required: true }] : []),
  { key: 'title', label: 'Scope of work', required: true }, { key: 'departmentId', label: 'Department', type: 'select' as const, options: departments },
  { key: 'startDate', label: 'Starts', type: 'date' as const, required: true }, { key: 'endDate', label: 'Ends', type: 'date' as const, required: true },
  { key: 'rateBasis', label: 'Paid', type: 'select' as const, options: RATE_BASES.map((b) => ({ value: b, label: BASIS_TEXT[b] })), required: true },
  { key: 'rate', label: 'Rate', type: 'number' as const, required: true }, { key: 'unit', label: 'Unit (when paid per unit)', helper: 'm2, piece, trip...' },
  { key: 'maxWorkers', label: 'Most workers on site', type: 'number' as const }, { key: 'valueCap', label: 'Value cap', type: 'number' as const },
  { key: 'status', label: 'Status', type: 'select' as const, options: opts(['DRAFT', 'ACTIVE']) }, { key: 'terms', label: 'Terms' },
];
const agreementBody = (v: Record<string, any>) => ({ ...v, contractorId: v.contractorId ? Number(v.contractorId) : undefined, departmentId: v.departmentId ? Number(v.departmentId) : undefined,
  rate: Number(v.rate), maxWorkers: v.maxWorkers ? Number(v.maxWorkers) : undefined, valueCap: v.valueCap ? Number(v.valueCap) : undefined });

// ------------------------------------------------------------ overview (FR-CON-010)
function Overview() {
  const { org } = useAuth();
  const { data: r } = useLoad(() => get('/contractors-report').catch(() => null), []);
  if (!r) return null;
  const cur = org ? org.currency : '';
  return (
    <>
      <Grid container spacing={2} sx={{ mb: 2 }}>
        <Grid item xs={6} md={3}><Stat label="Active contractors" value={r.activeContractors} /></Grid>
        <Grid item xs={6} md={3}><Stat label="Workers with site access" value={r.workersWithAccess} sub={`${r.onSite} on site now`} /></Grid>
        <Grid item xs={6} md={3}><Stat label="Agreements ending in 30 days" value={r.expiringAgreements.filter((a: any) => a.state === 'EXPIRING').length}
          sub={`${r.expiringAgreements.filter((a: any) => a.state === 'EXPIRED').length} already expired`} /></Grid>
        <Grid item xs={6} md={3}><Stat label="Payments to approve" value={r.paymentsToApprove} /></Grid>
      </Grid>
      {(r.expiringAgreements.length > 0 || r.accessExpiring.length > 0) && <Alert severity="warning" sx={{ mb: 2 }}>
        {r.expiringAgreements.map((a: any) => `${a.contractorName}: ${a.agreementNo} ${a.state === 'EXPIRED' ? 'expired' : 'ends'} ${a.endDate}`).join('; ')}
        {r.expiringAgreements.length > 0 && r.accessExpiring.length > 0 ? '. ' : ''}
        {r.accessExpiring.length > 0 && `${r.accessExpiring.length} worker site pass(es) expire within 14 days.`}
      </Alert>}
      <Grid container spacing={2} sx={{ mb: 1 }}>
        <Grid item xs={12} md={6}><Section title={`Worker-days on site, ${r.from} to ${r.to}`}>
          <Bars rows={r.byContractor.filter((c: any) => c.workerDays > 0)} value="workerDays" names />
        </Section></Grid>
        <Grid item xs={12} md={6}><Section title="Approved and paid in the same period">
          <Bars rows={r.byContractor.filter((c: any) => c.paid > 0)} value="paid" names format={(v) => fmtMoney(v, cur)} />
        </Section></Grid>
      </Grid>
    </>
  );
}

// ------------------------------------------------------------ contractors (FR-CON-001)
function Contractors() {
  const { can } = useAuth();
  const toast = useToast();
  const [q, setQ] = useState('');
  const [create, setCreate] = useState(false);
  const [detail, setDetail] = useState<number | null>(null);
  const { data, loading, error, reload } = useLoad(() => get(`/contractors${qs({ q })}`), [q]);
  return (
    <Section title="Contractors" action={
      <Box sx={{ display: 'flex', gap: 1 }}>
        <TextField size="small" label="Search" value={q} onChange={(e) => setQ(e.target.value)} />
        {can('contractor.manage') && <Button variant="contained" onClick={() => setCreate(true)}>New contractor</Button>}
      </Box>}>
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={data.data} empty="No contractors" onRowClick={(r) => setDetail(r.id)} columns={[
        { key: 'code', label: 'Code' }, { key: 'name', label: 'Contractor' }, { key: 'trade', label: 'Trade' }, { key: 'contactName', label: 'Contact' },
        { key: 'workers', label: 'Workers', align: 'right', render: (r: any) => `${r.workersWithAccess} / ${r.workers}` },
        { key: 'onSite', label: 'On site', align: 'right' },
        { key: 'agreementEnds', label: 'Agreement ends', render: (r: any) => r.agreementEnds || (r.status === 'ACTIVE' ? <StatusChip value="EXPIRED" /> : '') },
        { key: 'lastScore', label: 'Last rating', align: 'right', render: (r: any) => (r.lastScore ? `${Number(r.lastScore)} / 5` : '') },
        { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> }]} />}
      <FormDialog open={create} title="New contractor" onClose={() => setCreate(false)} fields={contractorFields}
        onSubmit={(v) => toast.run(async () => { await post('/contractors', v); reload(); }, 'Contractor added')} />
      {detail && <ContractorDialog id={detail} onClose={() => { setDetail(null); reload(); }} />}
      {toast.node}
    </Section>
  );
}
const contractorFields = [{ key: 'code', label: 'Code', required: true }, { key: 'name', label: 'Name', required: true }, { key: 'trade', label: 'Trade' },
  { key: 'registrationNo', label: 'Registration number' }, { key: 'taxNo', label: 'Tax number' }, { key: 'contactName', label: 'Contact person' },
  { key: 'phone', label: 'Phone' }, { key: 'email', label: 'Email' }, { key: 'address', label: 'Address' }];

function ContractorDialog({ id, onClose }: { id: number; onClose: () => void }) {
  const { can, org } = useAuth();
  const toast = useToast();
  const departments = useDepartments();
  const { data: c, loading, error, reload } = useLoad(() => get(`/contractors/${id}`), [id]);
  const [dlg, setDlg] = useState<'' | 'edit' | 'status' | 'agreement' | 'worker' | 'evaluate' | 'terminate'>('');
  const [agreement, setAgreement] = useState<any | null>(null);
  const manage = can('contractor.manage');
  const cur = org ? org.currency : '';
  return (
    <Dialog open onClose={onClose} maxWidth="lg" fullWidth>
      <DialogTitle>{c ? `${c.code}: ${c.name}` : 'Contractor'}</DialogTitle>
      <DialogContent dividers>
        <Loading loading={loading} error={error} />
        {c && <>
          <Box sx={{ display: 'flex', gap: 1, mb: 2, flexWrap: 'wrap', alignItems: 'center' }}>
            <StatusChip value={c.status} /><Box sx={{ flexGrow: 1 }} />
            {manage && <>
              <Button size="small" onClick={() => setDlg('edit')}>Edit</Button>
              <Button size="small" onClick={() => setDlg('status')}>Change status</Button>
              {c.status === 'ACTIVE' && <Button size="small" variant="outlined" onClick={() => setDlg('agreement')}>New agreement</Button>}
              <Button size="small" variant="outlined" onClick={() => setDlg('worker')}>Register worker</Button>
              <Button size="small" onClick={() => setDlg('evaluate')}>Evaluate</Button>
            </>}
          </Box>
          <Facts items={[['Trade', c.trade], ['Registration', c.registrationNo], ['Tax number', c.taxNo], ['Contact', c.contactName], ['Phone', c.phone], ['Email', c.email], ['Address', c.address]]} />
          <Typography variant="subtitle2">Agreements</Typography>
          <DataTable rows={c.agreements} empty="No agreements" columns={[
            { key: 'agreementNo', label: 'Number' }, { key: 'title', label: 'Scope' }, { key: 'departmentName', label: 'Department' },
            { key: 'period', label: 'Period', render: (a: any) => `${a.startDate} to ${a.endDate}` },
            { key: 'rate', label: 'Rate', align: 'right', render: (a: any) => `${fmtMoney(a.rate, a.currency)} ${a.rateBasis === 'UNIT' ? `per ${a.unit}` : BASIS_TEXT[a.rateBasis]}` },
            { key: 'maxWorkers', label: 'Max workers', align: 'right' },
            { key: 'paid', label: 'Paid / cap', align: 'right', render: (a: any) => `${fmtMoney(a.paid, a.currency)}${a.valueCap ? ` / ${fmtMoney(a.valueCap, a.currency)}` : ''}` },
            { key: 'state', label: 'State', render: (a: any) => <StatusChip value={a.state} /> },
            { key: 'x', label: '', render: (a: any) => (manage && a.status !== 'TERMINATED' ? <Box sx={{ display: 'flex' }}>
              {a.status === 'DRAFT' && <Button size="small" onClick={() => toast.run(async () => { await put(`/contractor-agreements/${a.id}`, { status: 'ACTIVE' }); reload(); }, 'Agreement activated')}>Activate</Button>}
              <Button size="small" color="inherit" onClick={() => { setAgreement(a); setDlg('terminate'); }}>Terminate</Button></Box> : null) }]} />
          <Typography variant="subtitle2" sx={{ mt: 2 }}>Workers</Typography>
          <WorkerTable rows={c.workers} reload={reload} />
          <Typography variant="subtitle2" sx={{ mt: 2 }}>Evaluations</Typography>
          <DataTable rows={c.evaluations} empty="Not evaluated yet" columns={[{ key: 'period', label: 'Period', render: (e: any) => `${e.periodStart} to ${e.periodEnd}` },
            { key: 'quality', label: 'Quality', align: 'right' }, { key: 'safety', label: 'Safety', align: 'right' }, { key: 'timeliness', label: 'Timeliness', align: 'right' },
            { key: 'compliance', label: 'Compliance', align: 'right' }, { key: 'overall', label: 'Overall', align: 'right' }, { key: 'comment', label: 'Comment' },
            { key: 'evaluatedByName', label: 'By' }]} />
          <Typography variant="subtitle2" sx={{ mt: 2 }}>Payments</Typography>
          <DataTable rows={c.payments} empty="No payments" columns={[{ key: 'paymentNo', label: 'Number' }, { key: 'period', label: 'Period', render: (p: any) => `${p.periodStart} to ${p.periodEnd}` },
            { key: 'netAmount', label: 'Net', align: 'right', render: (p: any) => fmtMoney(p.netAmount, p.currency || cur) }, { key: 'status', label: 'Status', render: (p: any) => <StatusChip value={p.status} /> }]} />
        </>}
      </DialogContent>
      <DialogActions><Button onClick={onClose}>Close</Button></DialogActions>
      <FormDialog open={dlg === 'edit'} title="Edit contractor" onClose={() => setDlg('')} initial={c || {}} fields={contractorFields}
        onSubmit={(v) => toast.run(async () => {
          const body: any = {}; for (const f of contractorFields) if (v[f.key] !== undefined) body[f.key] = v[f.key];
          await put(`/contractors/${id}`, body); reload();
        }, 'Saved')} />
      <FormDialog open={dlg === 'status'} title="Change contractor status" onClose={() => setDlg('')} initial={{ status: c ? c.status : 'ACTIVE' }}
        fields={[{ key: 'status', label: 'Status', type: 'select', options: opts(['ACTIVE', 'SUSPENDED', 'INACTIVE']), required: true },
          { key: 'reason', label: 'Reason', helper: 'Required when suspending or deactivating' }]}
        onSubmit={(v) => toast.run(async () => { await put(`/contractors/${id}`, v); reload(); }, 'Status changed')} />
      <FormDialog open={dlg === 'agreement'} title="New agreement" onClose={() => setDlg('')}
        initial={{ startDate: today(), endDate: addDays(today(), 180), rateBasis: 'DAILY', status: 'ACTIVE' }} fields={agreementFields(departments)}
        onSubmit={(v) => toast.run(async () => { await post('/contractor-agreements', agreementBody({ ...v, contractorId: id })); reload(); }, 'Agreement created')} />
      <FormDialog open={dlg === 'terminate'} title={agreement ? `Terminate ${agreement.agreementNo}` : ''} onClose={() => setDlg('')} submitLabel="Terminate"
        fields={[{ key: 'reason', label: 'Reason', required: true, helper: 'The agreement ends today' }]}
        onSubmit={(v) => toast.run(async () => { await put(`/contractor-agreements/${agreement.id}`, { status: 'TERMINATED', reason: v.reason }); reload(); }, 'Agreement terminated')} />
      <FormDialog open={dlg === 'worker'} title="Register contractor worker" onClose={() => setDlg('')}
        fields={[{ key: 'firstName', label: 'First name', required: true }, { key: 'lastName', label: 'Last name', required: true }, { key: 'trade', label: 'Trade' },
          { key: 'phone', label: 'Phone' }, { key: 'nationalId', label: 'National ID', helper: 'Stored encrypted' }]}
        onSubmit={(v) => toast.run(async () => { await post('/contractor-workers', { ...v, contractorId: id }); reload(); }, 'Worker registered; grant site access after the safety induction')} />
      <FormDialog open={dlg === 'evaluate'} title="Evaluate contractor" onClose={() => setDlg('')} initial={{ periodStart: addDays(today(), -90), periodEnd: today(), quality: '3', safety: '3', timeliness: '3', compliance: '3' }}
        fields={[{ key: 'periodStart', label: 'Period from', type: 'date', required: true }, { key: 'periodEnd', label: 'Period to', type: 'date', required: true },
          ...['quality', 'safety', 'timeliness', 'compliance'].map((k) => ({ key: k, label: `${k[0].toUpperCase()}${k.slice(1)} (1-5)`, type: 'select' as const,
            options: [1, 2, 3, 4, 5].map((s) => ({ value: String(s), label: String(s) })), required: true })),
          { key: 'comment', label: 'Comment', helper: 'Required for a score of 2 or less' }]}
        onSubmit={(v) => toast.run(async () => {
          await post(`/contractors/${id}/evaluations`, { ...v, quality: Number(v.quality), safety: Number(v.safety), timeliness: Number(v.timeliness), compliance: Number(v.compliance) });
          reload();
        }, 'Evaluation saved')} />
      {toast.node}
    </Dialog>
  );
}

/** Worker rows with site access actions (FR-CON-002/005). */
function WorkerTable({ rows, reload, showContractor = false }: { rows: any[]; reload: () => void; showContractor?: boolean }) {
  const { can } = useAuth();
  const toast = useToast();
  const [grant, setGrant] = useState<any | null>(null);
  const [withdraw, setWithdraw] = useState<{ w: any; access: string } | null>(null);
  const t = today();
  return (
    <>
      <DataTable rows={rows} empty="No workers" columns={[
        { key: 'workerNo', label: 'Number' }, { key: 'name', label: 'Name', render: (w: any) => workerName(w) },
        ...(showContractor ? [{ key: 'contractorName', label: 'Contractor' }] : []), { key: 'trade', label: 'Trade' }, { key: 'nationalId', label: 'National ID' },
        { key: 'inductionDate', label: 'Safety induction', render: (w: any) => w.inductionDate || 'Not done' },
        { key: 'siteAccess', label: 'Site access', render: (w: any) => <StatusChip value={w.siteAccess === 'GRANTED' && w.accessValidUntil && w.accessValidUntil < t ? 'EXPIRED' : w.siteAccess} /> },
        { key: 'accessValidUntil', label: 'Valid until' },
        ...(showContractor ? [{ key: 'onSiteSince', label: 'On site since', render: (w: any) => (w.onSiteSince ? fmtDateTime(w.onSiteSince) : '') }] : []),
        { key: 'x', label: '', render: (w: any) => (can('contractor.manage') && w.status === 'ACTIVE' ? <Box sx={{ display: 'flex' }}>
          <Button size="small" onClick={() => setGrant(w)}>{w.siteAccess === 'GRANTED' ? 'Extend' : 'Grant access'}</Button>
          {w.siteAccess === 'GRANTED' && <Button size="small" color="inherit" onClick={() => setWithdraw({ w, access: 'SUSPENDED' })}>Suspend</Button>}
          {w.siteAccess !== 'REVOKED' && <Button size="small" color="inherit" onClick={() => setWithdraw({ w, access: 'REVOKED' })}>Revoke</Button>}
        </Box> : null) }]} />
      <FormDialog open={!!grant} title={grant ? `Site access: ${workerName(grant)}` : ''} onClose={() => setGrant(null)}
        initial={grant ? { inductionDate: grant.inductionDate || today(), validUntil: '' } : {}}
        fields={[{ key: 'inductionDate', label: 'Safety induction completed', type: 'date', required: true },
          { key: 'validUntil', label: 'Valid until', type: 'date', helper: 'Empty: until the agreement ends' }]}
        onSubmit={(v) => toast.run(async () => { await post(`/contractor-workers/${grant.id}/access`, { siteAccess: 'GRANTED', ...v }); reload(); }, 'Site access granted')} />
      <FormDialog open={!!withdraw} title={withdraw ? `${label(withdraw.access)} access: ${workerName(withdraw.w)}` : ''} onClose={() => setWithdraw(null)}
        fields={[{ key: 'note', label: 'Reason', required: true, helper: 'A worker on site is checked out now' }]}
        onSubmit={(v) => toast.run(async () => { await post(`/contractor-workers/${withdraw!.w.id}/access`, { siteAccess: withdraw!.access, note: v.note }); reload(); }, 'Site access changed')} />
      {toast.node}
    </>
  );
}

function Workers() {
  const [access, setAccess] = useState('');
  const [q, setQ] = useState('');
  const { data, loading, error, reload } = useLoad(() => get(`/contractor-workers${qs({ access, q })}`), [access, q]);
  return (
    <Section title="Contractor workers and site access" action={
      <Box sx={{ display: 'flex', gap: 1 }}>
        <TextField size="small" label="Number or name" value={q} onChange={(e) => setQ(e.target.value)} />
        <TextField size="small" select label="Access" value={access} onChange={(e) => setAccess(e.target.value)} sx={{ minWidth: 140 }}>
          <MenuItem value="">All</MenuItem>{['PENDING', 'GRANTED', 'SUSPENDED', 'REVOKED'].map((a) => <MenuItem key={a} value={a}>{label(a)}</MenuItem>)}
        </TextField>
      </Box>}>
      <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 1 }}>
        Site access needs a completed safety induction and an active agreement, and lasts at most until the agreement ends. Register new workers from the contractor&apos;s record.
      </Typography>
      <Loading loading={loading} error={error} />
      {data && <WorkerTable rows={data.data} reload={reload} showContractor />}
    </Section>
  );
}

// ------------------------------------------------------------ gate (FR-CON-006)
function Gate() {
  const { can } = useAuth();
  const toast = useToast();
  const [workerNo, setWorkerNo] = useState('');
  const [gate, setGate] = useState('GATE-01');
  const [date, setDate] = useState(today());
  const [last, setLast] = useState<{ ok: boolean; text: string } | null>(null);
  const onSite = useLoad(() => get('/contractor-attendance?onSite=true'), []);
  const day = useLoad(() => get(`/contractor-attendance${qs({ from: date, to: date })}`), [date]);
  const reload = () => { onSite.reload(); day.reload(); };
  const act = async (kind: 'check-in' | 'check-out') => {
    const no = workerNo.trim().toUpperCase();
    if (!no) return;
    try {
      const r = await post(`/contractor-attendance/${kind}`, { workerNo: no, gate });
      setLast({ ok: true, text: kind === 'check-in' ? `${r.worker} (${r.contractor}) checked in` : `${r.worker} checked out after ${Math.floor(r.minutes / 60)}h ${r.minutes % 60}m` });
      setWorkerNo('');
      reload();
    } catch (e) {
      setLast({ ok: false, text: (e as Error).message });
    }
  };
  return (
    <>
      {can('contractor.gate') && <Section title="Gate">
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center', mb: last ? 2 : 0 }}>
          <TextField size="small" label="Worker number" value={workerNo} onChange={(e) => setWorkerNo(e.target.value)} autoFocus
            onKeyDown={(e) => { if (e.key === 'Enter') act('check-in'); }} helperText="Scan or type, for example CW00001" />
          <TextField size="small" label="Gate" value={gate} onChange={(e) => setGate(e.target.value)} sx={{ width: 120 }} helperText=" " />
          <Button variant="contained" onClick={() => act('check-in')} sx={{ mb: 2.5 }}>Check in</Button>
          <Button variant="outlined" onClick={() => act('check-out')} sx={{ mb: 2.5 }}>Check out</Button>
        </Box>
        {last && <Alert severity={last.ok ? 'success' : 'error'}>{last.text}</Alert>}
      </Section>}
      <Section title={`On site now (${onSite.data ? onSite.data.data.length : 0})`}>
        <Loading loading={onSite.loading} error={onSite.error} />
        {onSite.data && <DataTable rows={onSite.data.data} empty="Nobody on site" columns={[
          { key: 'workerNo', label: 'Number' }, { key: 'name', label: 'Name', render: (r: any) => workerName(r) }, { key: 'contractorName', label: 'Contractor' },
          { key: 'trade', label: 'Trade' }, { key: 'checkIn', label: 'Checked in', render: (r: any) => fmtDateTime(r.checkIn) }, { key: 'gate', label: 'Gate' },
          { key: 'x', label: '', render: (r: any) => (can('contractor.gate') ? <Button size="small" onClick={() => toast.run(async () => { await post('/contractor-attendance/check-out', { workerId: r.workerId }); reload(); }, 'Checked out')}>Check out</Button> : null) }]} />}
      </Section>
      <Section title="Gate log" action={<TextField size="small" type="date" label="Day" value={date} onChange={(e) => setDate(e.target.value)} InputLabelProps={{ shrink: true }} />}>
        <Loading loading={day.loading} error={day.error} />
        {day.data && <DataTable rows={day.data.data} empty="No visits" columns={[
          { key: 'workerNo', label: 'Number' }, { key: 'name', label: 'Name', render: (r: any) => workerName(r) }, { key: 'contractorName', label: 'Contractor' },
          { key: 'agreementNo', label: 'Agreement' }, { key: 'checkIn', label: 'In', render: (r: any) => fmtDateTime(r.checkIn) },
          { key: 'checkOut', label: 'Out', render: (r: any) => (r.checkOut ? fmtDateTime(r.checkOut) : 'On site') },
          { key: 'minutes', label: 'Hours', align: 'right', render: (r: any) => (r.minutes === null ? '' : (r.minutes / 60).toFixed(2)) }, { key: 'recordedByName', label: 'Recorded by' }]} />}
      </Section>
      {toast.node}
    </>
  );
}

// ------------------------------------------------------------ agreements (FR-CON-003/004/010)
function Agreements() {
  const { can } = useAuth();
  const toast = useToast();
  const departments = useDepartments();
  const [state, setState] = useState('');
  const [create, setCreate] = useState(false);
  const contractors = useLoad(() => get('/contractors?status=ACTIVE'), []);
  const { data, loading, error, reload } = useLoad(() => get(`/contractor-agreements${qs({ state })}`), [state]);
  const contractorOptions = (contractors.data ? contractors.data.data : []).map((c: any) => ({ value: c.id, label: c.name }));
  return (
    <Section title="Agreements" action={
      <Box sx={{ display: 'flex', gap: 1 }}>
        <TextField size="small" select label="State" value={state} onChange={(e) => setState(e.target.value)} sx={{ minWidth: 150 }}>
          <MenuItem value="">All</MenuItem>{['ACTIVE', 'EXPIRING', 'EXPIRED', 'NOT_STARTED', 'DRAFT', 'TERMINATED'].map((s) => <MenuItem key={s} value={s}>{label(s)}</MenuItem>)}
        </TextField>
        {can('contractor.manage') && <Button variant="contained" onClick={() => setCreate(true)}>New agreement</Button>}
      </Box>}>
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={data.data} empty="No agreements" columns={[
        { key: 'agreementNo', label: 'Number' }, { key: 'contractorName', label: 'Contractor' }, { key: 'title', label: 'Scope' }, { key: 'departmentName', label: 'Department' },
        { key: 'startDate', label: 'Starts' }, { key: 'endDate', label: 'Ends' },
        { key: 'rate', label: 'Rate', align: 'right', render: (a: any) => `${fmtMoney(a.rate, a.currency)} ${a.rateBasis === 'UNIT' ? `per ${a.unit}` : BASIS_TEXT[a.rateBasis]}` },
        { key: 'paid', label: 'Paid', align: 'right', render: (a: any) => fmtMoney(a.paid, a.currency) }, { key: 'state', label: 'State', render: (a: any) => <StatusChip value={a.state} /> }]} />}
      <FormDialog open={create} title="New agreement" onClose={() => setCreate(false)} initial={{ startDate: today(), endDate: addDays(today(), 180), rateBasis: 'DAILY', status: 'ACTIVE' }}
        fields={agreementFields(departments, contractorOptions)}
        onSubmit={(v) => toast.run(async () => { await post('/contractor-agreements', agreementBody(v)); reload(); }, 'Agreement created')} />
      {toast.node}
    </Section>
  );
}

// ------------------------------------------------------------ payments (FR-CON-008)
function Payments() {
  const { can, user, org } = useAuth();
  const toast = useToast();
  const [status, setStatus] = useState('');
  const [calc, setCalc] = useState(false);
  const [preview, setPreview] = useState<any | null>(null);
  const [form, setForm] = useState<Record<string, any>>({});
  const [paid, setPaid] = useState<any | null>(null);
  const [cancel, setCancel] = useState<any | null>(null);
  const ags = useLoad(() => get('/contractor-agreements'), []);
  const { data, loading, error, reload } = useLoad(() => get(`/contractor-payments${qs({ status })}`), [status]);
  const agOptions = (ags.data ? ags.data.data : []).filter((a: any) => a.status !== 'DRAFT').map((a: any) => ({ value: a.id, label: `${a.contractorName}: ${a.agreementNo} (${BASIS_TEXT[a.rateBasis]})` }));
  const rows = data ? data.data : [];
  const cur = org ? org.currency : '';
  return (
    <Section title="Payments" action={
      <Box sx={{ display: 'flex', gap: 1 }}>
        <TextField size="small" select label="Status" value={status} onChange={(e) => setStatus(e.target.value)} sx={{ minWidth: 150 }}>
          <MenuItem value="">All</MenuItem>{['CALCULATED', 'APPROVED', 'PAID', 'CANCELLED'].map((s) => <MenuItem key={s} value={s}>{label(s)}</MenuItem>)}
        </TextField>
        <ExportButton disabled={!rows.length} onExport={(f) => exportRows(f, 'contractor-payments.csv', rows, [{ key: 'paymentNo', label: 'Payment' }, { key: 'contractorName', label: 'Contractor' },
          { key: 'agreementNo', label: 'Agreement' }, { key: 'periodStart', label: 'From' }, { key: 'periodEnd', label: 'To' }, { key: 'workerDays', label: 'Worker-days' },
          { key: 'hours', label: 'Hours' }, { key: 'units', label: 'Units' }, { key: 'amount', label: 'Amount' }, { key: 'deductions', label: 'Deductions' },
          { key: 'netAmount', label: 'Net' }, { key: 'status', label: 'Status' }, { key: 'paymentReference', label: 'Reference' }])} />
        {can('contractor.manage') && <Button variant="contained" onClick={() => { setForm({ periodStart: `${addDays(today(), -1).slice(0, 7)}-01`, periodEnd: addDays(today(), -1) }); setPreview(null); setCalc(true); }}>Calculate payment</Button>}
      </Box>}>
      <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 1 }}>
        Payments come from the gate log (days and hours) or verified work (units). The person who calculates a payment cannot approve it.
      </Typography>
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={rows} empty="No payments" columns={[
        { key: 'paymentNo', label: 'Number' }, { key: 'contractorName', label: 'Contractor' }, { key: 'agreementNo', label: 'Agreement' },
        { key: 'period', label: 'Period', render: (p: any) => `${p.periodStart} to ${p.periodEnd}` },
        { key: 'basis', label: 'Quantity', align: 'right', render: (p: any) => (p.rateBasis === 'DAILY' ? `${Number(p.workerDays)} worker-days` : p.rateBasis === 'HOURLY' ? `${Number(p.hours)} h`
          : p.rateBasis === 'UNIT' ? `${Number(p.units)} ${p.unit}` : 'monthly') },
        { key: 'netAmount', label: 'Net', align: 'right', render: (p: any) => fmtMoney(p.netAmount, p.currency) },
        { key: 'calculatedByName', label: 'Calculated by' }, { key: 'approvedByName', label: 'Approved by' },
        { key: 'status', label: 'Status', render: (p: any) => <StatusChip value={p.status} /> },
        { key: 'x', label: '', render: (p: any) => <Box sx={{ display: 'flex' }}>
          {p.status === 'CALCULATED' && can('contractor.pay.approve') && p.calculatedBy !== (user && user.id) &&
            <Button size="small" onClick={() => toast.run(async () => { await post(`/contractor-payments/${p.id}/approve`); reload(); }, 'Payment approved')}>Approve</Button>}
          {p.status === 'APPROVED' && can('contractor.pay.approve') && <Button size="small" onClick={() => setPaid(p)}>Mark paid</Button>}
          {['CALCULATED', 'APPROVED'].includes(p.status) && can('contractor.manage', 'contractor.pay.approve') && <Button size="small" color="inherit" onClick={() => setCancel(p)}>Cancel</Button>}
        </Box> }]} />}
      <Dialog open={calc} onClose={() => setCalc(false)} maxWidth="sm" fullWidth>
        <DialogTitle>Calculate contractor payment</DialogTitle>
        <DialogContent>
          <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 2, pt: 1 }}>
            <TextField select size="small" label="Agreement" value={form.agreementId || ''} onChange={(e) => { setForm({ ...form, agreementId: e.target.value }); setPreview(null); }} sx={{ gridColumn: '1 / -1' }}>
              {agOptions.map((o: any) => <MenuItem key={o.value} value={o.value}>{o.label}</MenuItem>)}
            </TextField>
            <TextField size="small" type="date" label="From" value={form.periodStart || ''} InputLabelProps={{ shrink: true }} onChange={(e) => { setForm({ ...form, periodStart: e.target.value }); setPreview(null); }} />
            <TextField size="small" type="date" label="To" value={form.periodEnd || ''} InputLabelProps={{ shrink: true }} onChange={(e) => { setForm({ ...form, periodEnd: e.target.value }); setPreview(null); }} />
            <TextField size="small" type="number" label="Deductions" value={form.deductions || ''} onChange={(e) => setForm({ ...form, deductions: e.target.value })} />
            <TextField size="small" label="Note" value={form.note || ''} onChange={(e) => setForm({ ...form, note: e.target.value })} helperText="Required with deductions" />
          </Box>
          {preview && <Box sx={{ mt: 2 }}>
            <Facts items={[['Worker-days', preview.workerDays], ['Hours', preview.hours], ['Verified units', preview.units], ['Months', preview.months],
              ['Rate', `${fmtMoney(preview.rate, preview.currency)} ${BASIS_TEXT[preview.rateBasis]}`], ['Amount', fmtMoney(preview.amount, preview.currency)]]} />
            {preview.capped && <Alert severity="warning" sx={{ mb: 1 }}>The amount is limited by the agreement value cap.</Alert>}
            {preview.openVisits > 0 && <Alert severity="error" sx={{ mb: 1 }}>{preview.openVisits} visit(s) in the period have no check-out.</Alert>}
            {preview.unverifiedWork > 0 && <Alert severity="warning">{preview.unverifiedWork} work log entries in the period are not verified and are not paid.</Alert>}
          </Box>}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setCalc(false)}>Cancel</Button>
          <Button disabled={!form.agreementId} onClick={() => toast.run(async () => {
            setPreview(await post('/contractor-payments/preview', { agreementId: Number(form.agreementId), periodStart: form.periodStart, periodEnd: form.periodEnd }));
          })}>Preview</Button>
          <Button variant="contained" disabled={!preview} onClick={async () => {
            const ok = await toast.run(async () => {
              await post('/contractor-payments', { agreementId: Number(form.agreementId), periodStart: form.periodStart, periodEnd: form.periodEnd,
                deductions: form.deductions ? Number(form.deductions) : undefined, note: form.note || undefined });
              reload();
            }, 'Payment calculated; finance has been asked to approve it');
            if (ok) setCalc(false);
          }}>Calculate</Button>
        </DialogActions>
      </Dialog>
      <FormDialog open={!!paid} title={paid ? `Mark ${paid.paymentNo} paid (${fmtMoney(paid.netAmount, paid.currency || cur)})` : ''} onClose={() => setPaid(null)}
        fields={[{ key: 'reference', label: 'Payment reference', required: true }]}
        onSubmit={(v) => toast.run(async () => { await post(`/contractor-payments/${paid.id}/paid`, v); reload(); }, 'Marked paid')} />
      <FormDialog open={!!cancel} title="Cancel payment" onClose={() => setCancel(null)} fields={[{ key: 'reason', label: 'Reason', required: true }]}
        onSubmit={(v) => toast.run(async () => { await post(`/contractor-payments/${cancel.id}/cancel`, v); reload(); }, 'Payment cancelled')} />
      {toast.node}
    </Section>
  );
}

function ContractorsPage() {
  const { can } = useAuth();
  const tabs = [
    { label: 'Contractors', node: <Contractors />, show: can('contractor.read') },
    { label: 'Workers and site access', node: <Workers />, show: can('contractor.read') },
    { label: 'Gate', node: <Gate />, show: can('contractor.read', 'contractor.gate') },
    { label: 'Agreements', node: <Agreements />, show: can('contractor.read') },
    { label: 'Payments', node: <Payments />, show: can('contractor.read') },
  ].filter((t) => t.show);
  const [tab, setTab] = useState(0);
  return (
    <>
      {can('contractor.read') && <Overview />}
      <Tabs value={tab} onChange={(_, t) => setTab(t)} sx={{ mb: 2 }} variant="scrollable">{tabs.map((t) => <Tab key={t.label} label={t.label} />)}</Tabs>
      {tabs[tab] && tabs[tab].node}
    </>
  );
}

export default function Page() {
  return <Layout title="Contractor Management"><ContractorsPage /></Layout>;
}
