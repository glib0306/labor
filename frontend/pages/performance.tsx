import React, { useState } from 'react';
import { Alert, Box, Button, Grid, MenuItem, Tab, Tabs, TextField, Typography } from '@mui/material';
import Layout from '../components/Layout';
import Bars from '../components/Bars';
import ReviewDialog from '../components/ReviewDialog';
import { DataTable, FormDialog, Loading, Section, Stat, StatusChip, ExportButton, exportRows, label, useLoad, useToast } from '../components/ui';
import { opts, useDepartments } from '../components/workForms';
import { addDays, findEmployee, get, post, put, qs, today } from '../lib/api';
import { useAuth } from '../lib/auth';

const SOURCES = ['MANUAL', 'ATTENDANCE_RATE', 'PUNCTUALITY', 'PRODUCTIVITY', 'QUALITY', 'TRAINING_HOURS'];

function useCycles() {
  return useLoad(() => get('/performance/cycles'), []);
}

// ------------------------------------------------------------ reviews
function Reviews() {
  const { can } = useAuth();
  const cycles = useCycles();
  const list = cycles.data ? cycles.data.data : [];
  const [cycleId, setCycleId] = useState('');
  const [status, setStatus] = useState('');
  const [mine, setMine] = useState(!can('performance.read'));
  const [detail, setDetail] = useState<number | null>(null);
  const effectiveCycle = cycleId || (list.find((c: any) => c.status === 'OPEN') || list[0] || {}).id || '';
  const { data, loading, error, reload } = useLoad(() => (effectiveCycle || status === 'PROMOTION' ? get(`/performance/reviews${qs({
    cycleId: status === 'PROMOTION' ? '' : effectiveCycle, status: status === 'PROMOTION' ? '' : status, promotion: status === 'PROMOTION' ? 'PENDING' : '', mine: mine ? 'true' : '' })}`)
    : Promise.resolve({ data: [] })), [effectiveCycle, status, mine]);
  const rows = data ? data.data : [];
  const cols = [
    { key: 'employee', label: 'Employee', render: (r: any) => `${r.lastName}, ${r.firstName} (${r.employeeNo})` }, { key: 'departmentName', label: 'Department' },
    { key: 'reviewerName', label: 'Reviewer' }, { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> },
    { key: 'overallScore', label: 'Score', align: 'right' as const }, { key: 'rating', label: 'Rating', render: (r: any) => (r.rating ? <StatusChip value={r.rating} /> : '') },
    { key: 'promotionRecommendation', label: 'Promotion', render: (r: any) => (r.promotionRecommendation && r.promotionRecommendation !== 'NONE'
      ? <><StatusChip value={r.promotionRecommendation} /> {r.promotionDecision && <StatusChip value={r.promotionDecision} />}</> : '') },
  ];
  return (
    <Section title="Reviews" action={
      <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
        <TextField size="small" select label="Cycle" value={effectiveCycle} onChange={(e) => setCycleId(e.target.value)} sx={{ minWidth: 200 }}>
          {list.map((c: any) => <MenuItem key={c.id} value={c.id}>{c.name} ({label(c.status)})</MenuItem>)}
        </TextField>
        <TextField size="small" select label="Show" value={status} onChange={(e) => setStatus(e.target.value)} sx={{ minWidth: 190 }}>
          <MenuItem value="">All</MenuItem>
          {['SELF_ASSESSMENT', 'SUPERVISOR_REVIEW', 'COMPLETED', 'ACKNOWLEDGED', 'CANCELLED'].map((s) => <MenuItem key={s} value={s}>{label(s)}</MenuItem>)}
          {can('performance.approve') && <MenuItem value="PROMOTION">Promotions to decide</MenuItem>}
        </TextField>
        {can('performance.read') && <TextField size="small" select label="Reviewer" value={mine ? 'me' : 'all'} onChange={(e) => setMine(e.target.value === 'me')} sx={{ minWidth: 130 }}>
          <MenuItem value="all">Anyone</MenuItem><MenuItem value="me">Me</MenuItem>
        </TextField>}
        <ExportButton disabled={!rows.length} onExport={(f) => exportRows(f, 'performance-reviews.csv', rows.map((r: any) => ({ ...r, employee: `${r.lastName}, ${r.firstName}` })),
          [{ key: 'employeeNo', label: 'Employee no' }, { key: 'employee', label: 'Employee' }, { key: 'departmentName', label: 'Department' }, { key: 'reviewerName', label: 'Reviewer' },
            { key: 'status', label: 'Status' }, { key: 'overallScore', label: 'Score' }, { key: 'rating', label: 'Rating' }])} />
      </Box>}>
      <Loading loading={loading || cycles.loading} error={error || cycles.error} />
      {!list.length && !cycles.loading && <Alert severity="info">No evaluation cycles yet{can('performance.manage') ? '; create one under Cycles' : ''}.</Alert>}
      {data && <DataTable rows={rows} columns={cols} empty="No reviews" onRowClick={(r) => setDetail(r.id)} />}
      {detail && <ReviewDialog id={detail} onClose={() => { setDetail(null); reload(); }} />}
    </Section>
  );
}

// ------------------------------------------------------------ cycles (FR-PER-001)
function Cycles() {
  const { can } = useAuth();
  const toast = useToast();
  const departments = useDepartments();
  const { data, loading, error, reload } = useCycles();
  const [create, setCreate] = useState(false);
  const [start, setStart] = useState<any | null>(null);
  return (
    <Section title="Evaluation cycles" action={can('performance.manage') && <Button variant="contained" onClick={() => setCreate(true)}>New cycle</Button>}>
      <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 1 }}>
        Create a cycle, start reviews for the people in it, then open it: employees are asked for their self-assessment, then reviewers score and rate.
      </Typography>
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={data.data} empty="No cycles" columns={[
        { key: 'name', label: 'Cycle' }, { key: 'period', label: 'Period', render: (r: any) => `${r.periodStart} to ${r.periodEnd}` },
        { key: 'selfAssessmentDue', label: 'Self-assessment due' }, { key: 'reviewDue', label: 'Review due' },
        { key: 'reviews', label: 'Reviews', align: 'right' }, { key: 'completed', label: 'Completed', align: 'right' },
        { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> },
        { key: 'x', label: '', render: (r: any) => (can('performance.manage') && r.status !== 'CLOSED' ? <Box sx={{ display: 'flex' }}>
          <Button size="small" onClick={() => setStart(r)}>Start reviews</Button>
          {r.status === 'DRAFT' && <Button size="small" onClick={() => toast.run(async () => { await put(`/performance/cycles/${r.id}`, { status: 'OPEN' }); reload(); }, 'Cycle opened; employees have been asked for their self-assessment')}>Open</Button>}
          {r.status === 'OPEN' && can('performance.approve') && <Button size="small" color="inherit" onClick={() => toast.run(async () => { await put(`/performance/cycles/${r.id}`, { status: 'CLOSED' }); reload(); }, 'Cycle closed')}>Close</Button>}
        </Box> : null) }]} />}
      <FormDialog open={create} title="New evaluation cycle" onClose={() => setCreate(false)}
        initial={{ periodStart: `${today().slice(0, 4)}-01-01`, periodEnd: `${today().slice(0, 4)}-12-31`, selfAssessmentDue: addDays(today(), 14), reviewDue: addDays(today(), 28) }}
        fields={[{ key: 'name', label: 'Name', required: true, helper: 'For example 2026 annual review' }, { key: 'periodStart', label: 'Period from', type: 'date', required: true },
          { key: 'periodEnd', label: 'Period to', type: 'date', required: true }, { key: 'selfAssessmentDue', label: 'Self-assessment due', type: 'date' },
          { key: 'reviewDue', label: 'Review due', type: 'date' }]}
        onSubmit={(v) => toast.run(async () => { await post('/performance/cycles', v); reload(); }, 'Cycle created as a draft')} />
      <FormDialog open={!!start} title={start ? `Start reviews: ${start.name}` : ''} onClose={() => setStart(null)} submitLabel="Start reviews"
        fields={[{ key: 'departmentId', label: 'Department', type: 'select', options: departments, helper: 'Empty: everyone in your scope' },
          { key: 'employeeNos', label: 'Or these employee numbers', helper: 'Separate with commas' }]}
        onSubmit={(v) => toast.run(async () => {
          const employeeIds: number[] = [];
          for (const no of String(v.employeeNos || '').split(/[\s,;]+/).filter(Boolean)) employeeIds.push((await findEmployee(no)).id);
          const r = await post(`/performance/cycles/${start.id}/reviews`, { departmentId: v.departmentId ? Number(v.departmentId) : undefined, employeeIds: employeeIds.length ? employeeIds : undefined });
          toast.show(`${r.created} review(s) started${r.skipped.length ? `, ${r.skipped.length} already had one` : ''}${r.noReviewer.length ? `; no reviewer for ${r.noReviewer.join(', ')}` : ''}`, r.noReviewer.length ? 'info' : 'success');
          reload();
        })} />
      {toast.node}
    </Section>
  );
}

// ------------------------------------------------------------ KPI and competency library (FR-PER-002/003)
function Indicators() {
  const { can } = useAuth();
  const toast = useToast();
  const { data, loading, error, reload } = useLoad(() => get('/performance/indicators?pageSize=500'), []);
  const [edit, setEdit] = useState<any | null>(null);
  const rows = data ? data.data : [];
  const activeWeight = rows.filter((r: any) => r.status === 'ACTIVE').reduce((s: number, r: any) => s + Number(r.defaultWeight), 0);
  const fields = [{ key: 'code', label: 'Code', required: true }, { key: 'name', label: 'Name', required: true },
    { key: 'kind', label: 'Kind', type: 'select' as const, options: opts(['KPI', 'COMPETENCY']), required: true },
    { key: 'source', label: 'Measured from', type: 'select' as const, options: opts(SOURCES), required: true, helper: 'Manual: the reviewer enters the result' },
    { key: 'direction', label: 'Better when', type: 'select' as const, options: [{ value: 'HIGHER_BETTER', label: 'higher' }, { value: 'LOWER_BETTER', label: 'lower' }], required: true },
    { key: 'unit', label: 'Unit' }, { key: 'defaultTarget', label: 'Default target', type: 'number' as const }, { key: 'defaultWeight', label: 'Default weight (%)', type: 'number' as const, required: true },
    { key: 'status', label: 'Status', type: 'select' as const, options: opts(['ACTIVE', 'INACTIVE']) }, { key: 'description', label: 'Description' }];
  return (
    <Section title="KPIs and competencies" action={can('performance.manage') && <Button variant="contained" onClick={() => setEdit({ kind: 'KPI', source: 'MANUAL', direction: 'HIGHER_BETTER', defaultWeight: 0 })}>New indicator</Button>}>
      {activeWeight !== 100 && <Alert severity="warning" sx={{ mb: 2 }}>Default weights of active indicators add up to {activeWeight}%, not 100%. Reviews started without listed items need 100%.</Alert>}
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={rows} empty="No indicators" onRowClick={can('performance.manage') ? (r) => setEdit(r) : undefined} columns={[
        { key: 'code', label: 'Code' }, { key: 'name', label: 'Name' }, { key: 'kind', label: 'Kind', render: (r: any) => label(r.kind) },
        { key: 'source', label: 'Measured from', render: (r: any) => label(r.source) }, { key: 'direction', label: 'Better when', render: (r: any) => (r.direction === 'LOWER_BETTER' ? 'lower' : 'higher') },
        { key: 'defaultTarget', label: 'Target', align: 'right', render: (r: any) => (r.defaultTarget === null ? '' : `${Number(r.defaultTarget)} ${r.unit || ''}`) },
        { key: 'defaultWeight', label: 'Weight', align: 'right', render: (r: any) => `${Number(r.defaultWeight)}%` }, { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> }]} />}
      <FormDialog open={!!edit} title={edit && edit.id ? 'Edit indicator' : 'New indicator'} onClose={() => setEdit(null)} initial={edit || {}} fields={fields}
        onSubmit={(v) => toast.run(async () => {
          const body = { code: v.code, name: v.name, kind: v.kind, source: v.source, direction: v.direction, unit: v.unit, description: v.description,
            defaultTarget: v.defaultTarget !== undefined && v.defaultTarget !== null ? Number(v.defaultTarget) : undefined, defaultWeight: Number(v.defaultWeight || 0), status: v.status };
          if (edit.id) await put(`/performance/indicators/${edit.id}`, body); else await post('/performance/indicators', body);
          reload();
        }, 'Saved')} />
      {toast.node}
    </Section>
  );
}

// ------------------------------------------------------------ improvement plans (FR-PER-010)
function Plans() {
  const toast = useToast();
  const [status, setStatus] = useState('ACTIVE');
  const [create, setCreate] = useState(false);
  const [close, setClose] = useState<any | null>(null);
  const { data, loading, error, reload } = useLoad(() => get(`/performance/plans${qs({ status })}`), [status]);
  return (
    <Section title="Improvement plans" action={
      <Box sx={{ display: 'flex', gap: 1 }}>
        <TextField size="small" select label="Status" value={status} onChange={(e) => setStatus(e.target.value)} sx={{ minWidth: 140 }}>
          <MenuItem value="ACTIVE">Active</MenuItem><MenuItem value="COMPLETED">Completed</MenuItem><MenuItem value="CANCELLED">Cancelled</MenuItem><MenuItem value="">All</MenuItem>
        </TextField>
        <Button variant="contained" onClick={() => setCreate(true)}>New plan</Button>
      </Box>}>
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={data.data} empty="No improvement plans" columns={[
        { key: 'employee', label: 'Employee', render: (r: any) => `${r.lastName}, ${r.firstName} (${r.employeeNo})` }, { key: 'departmentName', label: 'Department' },
        { key: 'objective', label: 'Objective' }, { key: 'actions', label: 'Actions' }, { key: 'startDate', label: 'Started' },
        { key: 'reviewDate', label: 'Review on', render: (r: any) => (r.overdue ? <><StatusChip value="OVERDUE" /> {r.reviewDate}</> : r.reviewDate) },
        { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> }, { key: 'outcome', label: 'Outcome' },
        { key: 'x', label: '', render: (r: any) => (r.status === 'ACTIVE' ? <Button size="small" onClick={() => setClose(r)}>Close</Button> : null) }]} />}
      <FormDialog open={create} title="New improvement plan" onClose={() => setCreate(false)} initial={{ startDate: today(), reviewDate: addDays(today(), 60) }}
        fields={[{ key: 'employeeNo', label: 'Employee number', required: true }, { key: 'objective', label: 'Objective', required: true },
          { key: 'actions', label: 'Agreed actions', required: true }, { key: 'support', label: 'Support given' },
          { key: 'startDate', label: 'Starts', type: 'date' }, { key: 'reviewDate', label: 'Review on', type: 'date', required: true }]}
        onSubmit={(v) => toast.run(async () => {
          const e = await findEmployee(v.employeeNo);
          await post('/performance/plans', { employeeId: e.id, objective: v.objective, actions: v.actions, support: v.support, startDate: v.startDate, reviewDate: v.reviewDate });
          reload();
        }, 'Plan created; the employee has been told')} />
      <FormDialog open={!!close} title="Close improvement plan" onClose={() => setClose(null)} initial={{ status: 'COMPLETED' }}
        fields={[{ key: 'status', label: 'Result', type: 'select', options: [{ value: 'COMPLETED', label: 'Completed' }, { value: 'CANCELLED', label: 'Cancelled' }], required: true },
          { key: 'outcome', label: 'Outcome', required: true }]}
        onSubmit={(v) => toast.run(async () => { await post(`/performance/plans/${close.id}/close`, v); reload(); }, 'Plan closed')} />
      {toast.node}
    </Section>
  );
}

// ------------------------------------------------------------ report (FR-PER-009)
function Report() {
  const cycles = useCycles();
  const [cycleId, setCycleId] = useState('');
  const { data: r, loading, error } = useLoad(() => get(`/performance/report${qs({ cycleId })}`), [cycleId]);
  const list = cycles.data ? cycles.data.data : [];
  return (
    <Section title="Performance report" action={
      <TextField size="small" select label="Cycle" value={cycleId || (r && r.cycle ? r.cycle.id : '')} onChange={(e) => setCycleId(e.target.value)} sx={{ minWidth: 200 }}>
        {list.map((c: any) => <MenuItem key={c.id} value={c.id}>{c.name}</MenuItem>)}
      </TextField>}>
      <Loading loading={loading} error={error} />
      {r && !r.cycle && <Alert severity="info">No open or closed cycle yet.</Alert>}
      {r && r.cycle && <>
        <Grid container spacing={2} sx={{ mb: 2 }}>
          <Grid item xs={6} md={3}><Stat label="Reviews" value={r.reviews} sub={`${r.completionPct === null ? 0 : r.completionPct}% completed`} /></Grid>
          <Grid item xs={6} md={3}><Stat label="Average score" value={r.averageScore === null ? '-' : r.averageScore} sub="out of 5, completed reviews" /></Grid>
          <Grid item xs={6} md={3}><Stat label="Promotions recommended" value={r.promotions.recommended} sub={`${r.promotions.considered} to consider`} /></Grid>
          <Grid item xs={6} md={3}><Stat label="Promotion decisions pending" value={r.promotions.pending} sub={`${r.promotions.accepted} accepted`} /></Grid>
        </Grid>
        <Grid container spacing={2}>
          <Grid item xs={12} md={6}><Section title="Rating distribution">
            <Bars rows={Object.entries(r.ratings).map(([name, n]) => ({ name, n }))} />
          </Section></Grid>
          <Grid item xs={12} md={6}><Section title="Average KPI achievement">
            <Bars rows={r.kpis.filter((k: any) => k.averageAchievementPct !== null).map((k: any) => ({ name: k.name, n: k.averageAchievementPct }))} names format={(v) => `${v}%`} />
          </Section></Grid>
          <Grid item xs={12}><Section title="By department">
            <DataTable rows={r.byDepartment} empty="No completed reviews yet" columns={[{ key: 'name', label: 'Department' }, { key: 'reviews', label: 'Completed reviews', align: 'right' },
              { key: 'averageScore', label: 'Average score', align: 'right' }]} />
          </Section></Grid>
        </Grid>
      </>}
    </Section>
  );
}

function Performance() {
  const { can } = useAuth();
  const tabs = [
    { label: 'Reviews', node: <Reviews />, show: true },
    { label: 'Cycles', node: <Cycles />, show: can('performance.read', 'performance.manage') },
    { label: 'KPIs and competencies', node: <Indicators />, show: can('performance.read') },
    { label: 'Improvement plans', node: <Plans />, show: can('performance.read', 'performance.review') },
    { label: 'Report', node: <Report />, show: can('performance.read') },
  ].filter((t) => t.show);
  const [tab, setTab] = useState(0);
  return (
    <>
      <Tabs value={tab} onChange={(_, t) => setTab(t)} sx={{ mb: 2 }} variant="scrollable">{tabs.map((t) => <Tab key={t.label} label={t.label} />)}</Tabs>
      {tabs[tab] && tabs[tab].node}
    </>
  );
}

export default function Page() {
  return <Layout title="Performance Evaluation"><Performance /></Layout>;
}
