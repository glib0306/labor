import React, { useState } from 'react';
import { Alert, Box, Button, Grid, MenuItem, Tab, Tabs, TextField, Typography } from '@mui/material';
import Layout from '../components/Layout';
import LineChart from '../components/LineChart';
import Bars from '../components/Bars';
import { DataTable, FormDialog, Loading, Section, Stat, StatusChip, ExportButton, exportRows, useLoad, useToast } from '../components/ui';
import { PRIORITIES, Progress, TaskDialog, num, opts, pct, resolvePeople, useDepartments } from '../components/workForms';
import { addDays, fmtMoney, get, post, qs, today } from '../lib/api';
import { useAuth } from '../lib/auth';

// ------------------------------------------------------------ tasks
function Tasks() {
  const { can } = useAuth();
  const toast = useToast();
  const departments = useDepartments();
  const [status, setStatus] = useState('open');
  const [workOrderId, setWorkOrderId] = useState('');
  const [create, setCreate] = useState(false);
  const [detail, setDetail] = useState<number | null>(null);
  const wos = useLoad(() => get('/work-orders?open=true'), []);
  const woOptions = (wos.data ? wos.data.data : []).map((w: any) => ({ value: w.id, label: `${w.woNo}: ${w.title}` }));
  const { data, loading, error, reload } = useLoad(() => get(`/tasks${qs({ open: status === 'open' ? 'true' : '', status: status === 'open' ? '' : status, workOrderId })}`), [status, workOrderId]);
  return (
    <Section title="Tasks" action={
      <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
        <TextField size="small" select label="Work order" value={workOrderId} onChange={(e) => setWorkOrderId(e.target.value)} sx={{ minWidth: 220 }}>
          <MenuItem value="">All work orders</MenuItem>{woOptions.map((o: any) => <MenuItem key={o.value} value={o.value}>{o.label}</MenuItem>)}
        </TextField>
        <TextField size="small" select label="Show" value={status} onChange={(e) => setStatus(e.target.value)} sx={{ minWidth: 160 }}>
          <MenuItem value="open">Open</MenuItem><MenuItem value="DONE">Waiting for verification</MenuItem><MenuItem value="VERIFIED">Verified</MenuItem>
          <MenuItem value="CANCELLED">Cancelled</MenuItem><MenuItem value="">All</MenuItem>
        </TextField>
        {can('productivity.manage') && <Button variant="contained" onClick={() => setCreate(true)}>New task</Button>}
      </Box>}>
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={data.data} empty="No tasks" onRowClick={(r) => setDetail(r.id)} columns={[
        { key: 'title', label: 'Task' }, { key: 'woNo', label: 'Work order', render: (r: any) => <Box component="span" sx={{ whiteSpace: 'nowrap' }}>{r.woNo}</Box> },
        { key: 'departmentName', label: 'Department' },
        { key: 'assignees', label: 'Assigned to' },
        { key: 'dueDate', label: 'Due', render: (r: any) => (r.overdue ? <><StatusChip value="OVERDUE" /> {r.dueDate}</> : r.dueDate) },
        { key: 'priority', label: 'Priority', render: (r: any) => <StatusChip value={r.priority} /> },
        { key: 'progressPct', label: 'Progress', render: (r: any) => <Progress value={r.progressPct} /> },
        { key: 'unverifiedLogs', label: 'To verify', align: 'right', render: (r: any) => r.unverifiedLogs || '' },
        { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> }]} />}
      <FormDialog open={create} title="New task" onClose={() => setCreate(false)} initial={{ priority: 'NORMAL', dueDate: addDays(today(), 7) }}
        fields={[{ key: 'title', label: 'Task', required: true }, { key: 'workOrderId', label: 'Work order', type: 'select', options: woOptions },
          { key: 'departmentId', label: 'Department', type: 'select', options: departments, helper: 'Needed only without a work order' },
          { key: 'priority', label: 'Priority', type: 'select', options: opts(PRIORITIES) }, { key: 'dueDate', label: 'Due', type: 'date' },
          { key: 'estimatedHours', label: 'Estimated hours', type: 'number' }, { key: 'targetQuantity', label: 'Target quantity', type: 'number' },
          { key: 'employeeNos', label: 'Employee numbers', helper: 'Separate with commas' }, { key: 'workerNos', label: 'Contractor worker numbers' },
          { key: 'description', label: 'Description' }]}
        onSubmit={(v) => toast.run(async () => {
          const people = await resolvePeople(v.employeeNos, v.workerNos);
          await post('/tasks', { title: v.title, description: v.description, priority: v.priority, dueDate: v.dueDate,
            workOrderId: v.workOrderId ? Number(v.workOrderId) : undefined, departmentId: v.departmentId ? Number(v.departmentId) : undefined,
            estimatedHours: v.estimatedHours ? Number(v.estimatedHours) : undefined, targetQuantity: v.targetQuantity ? Number(v.targetQuantity) : undefined, ...people });
          reload();
        }, 'Task created and assignees notified')} />
      {detail && <TaskDialog id={detail} onClose={() => { setDetail(null); reload(); }} />}
      {toast.node}
    </Section>
  );
}

// ------------------------------------------------------------ work log
function WorkLog() {
  const { can, user } = useAuth();
  const toast = useToast();
  const [status, setStatus] = useState('SUBMITTED');
  const [from, setFrom] = useState(addDays(today(), -14));
  const [reject, setReject] = useState<any | null>(null);
  const { data, loading, error, reload } = useLoad(() => get(`/work-logs${qs({ status, from })}`), [status, from]);
  const verify = can('productivity.verify');
  const mayVerify = (r: any) => verify && r.status === 'SUBMITTED' && r.recordedBy !== (user && user.id) && r.employeeId !== (user && user.employeeId);
  const rows = data ? data.data : [];
  return (
    <Section title="Work log" action={
      <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
        <TextField size="small" type="date" label="From" value={from} onChange={(e) => setFrom(e.target.value)} InputLabelProps={{ shrink: true }} />
        <TextField size="small" select label="Status" value={status} onChange={(e) => setStatus(e.target.value)} sx={{ minWidth: 150 }}>
          <MenuItem value="SUBMITTED">To verify</MenuItem><MenuItem value="VERIFIED">Verified</MenuItem><MenuItem value="REJECTED">Rejected</MenuItem><MenuItem value="">All</MenuItem>
        </TextField>
        {verify && status === 'SUBMITTED' && <Button variant="outlined" disabled={!rows.some(mayVerify)} onClick={() => toast.run(async () => {
          for (const r of rows.filter(mayVerify)) await post(`/work-logs/${r.id}/verify`, { decision: 'VERIFIED' });
          reload();
        }, 'All listed entries verified')}>Verify all listed</Button>}
      </Box>}>
      <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 1 }}>
        Only verified work counts toward productivity, contractor payments and performance. Nobody verifies work they did or recorded.
      </Typography>
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={rows} empty="Nothing here" columns={[
        { key: 'workDate', label: 'Day' }, { key: 'person', label: 'Person' }, { key: 'taskTitle', label: 'Task' }, { key: 'woNo', label: 'Work order' },
        { key: 'minutes', label: 'Hours', align: 'right', render: (r: any) => num(r.minutes / 60, 2) },
        { key: 'quantity', label: 'Output', align: 'right', render: (r: any) => (Number(r.quantity) ? `${num(r.quantity, 3)} ${r.unit || ''}` : '') },
        { key: 'rejectedQuantity', label: 'Rejected', align: 'right', render: (r: any) => (Number(r.rejectedQuantity) ? num(r.rejectedQuantity, 3) : '') },
        { key: 'recordedByName', label: 'Recorded by' }, { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> },
        { key: 'x', label: '', render: (r: any) => (mayVerify(r) ? <Box sx={{ display: 'flex' }}>
          <Button size="small" onClick={() => toast.run(async () => { await post(`/work-logs/${r.id}/verify`, { decision: 'VERIFIED' }); reload(); }, 'Entry verified')}>Verify</Button>
          <Button size="small" color="inherit" onClick={() => setReject(r)}>Reject</Button></Box> : null) }]} />}
      <FormDialog open={!!reject} title="Reject work log entry" onClose={() => setReject(null)} fields={[{ key: 'note', label: 'Reason', required: true }]}
        onSubmit={(v) => toast.run(async () => { await post(`/work-logs/${reject.id}/verify`, { decision: 'REJECTED', note: v.note }); reload(); }, 'Entry rejected')} />
      {toast.node}
    </Section>
  );
}

// ------------------------------------------------------------ productivity analysis (FR-PRO-010..014)
const GROUPS = [{ value: 'department', label: 'Department' }, { value: 'workOrder', label: 'Work order' }, { value: 'project', label: 'Project' }, { value: 'employee', label: 'Person' }];

function Analysis() {
  const { org } = useAuth();
  const [from, setFrom] = useState(addDays(today(), -90));
  const [to, setTo] = useState(today());
  const [groupBy, setGroupBy] = useState('department');
  const { data: s, loading, error } = useLoad(() => get(`/productivity/summary${qs({ from, to, groupBy })}`), [from, to, groupBy]);
  const cur = org ? org.currency : '';
  const cols = [
    { key: 'name', label: GROUPS.find((g) => g.value === groupBy)!.label }, { key: 'hours', label: 'Hours', align: 'right' as const },
    { key: 'goodQuantity', label: 'Good output', align: 'right' as const, render: (r: any) => num(r.goodQuantity, 0) },
    { key: 'efficiencyPct', label: 'Efficiency', align: 'right' as const, render: (r: any) => pct(r.efficiencyPct) },
    { key: 'qualityPct', label: 'Quality', align: 'right' as const, render: (r: any) => pct(r.qualityPct) },
    ...(s && s.costShown ? [{ key: 'laborCost', label: 'Labor cost', align: 'right' as const, render: (r: any) => (r.laborCost === null ? '-' : fmtMoney(r.laborCost, cur)) },
      { key: 'costPerUnit', label: 'Cost per unit', align: 'right' as const, render: (r: any) => (r.costPerUnit === null ? '-' : fmtMoney(r.costPerUnit, cur)) }] : []),
    { key: 'entries', label: 'Entries', align: 'right' as const },
  ];
  return (
    <>
      <Section title="Productivity" action={
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
          <TextField size="small" type="date" label="From" value={from} onChange={(e) => setFrom(e.target.value)} InputLabelProps={{ shrink: true }} />
          <TextField size="small" type="date" label="To" value={to} onChange={(e) => setTo(e.target.value)} InputLabelProps={{ shrink: true }} />
          <TextField size="small" select label="Group by" value={groupBy} onChange={(e) => setGroupBy(e.target.value)} sx={{ minWidth: 150 }}>
            {GROUPS.map((g) => <MenuItem key={g.value} value={g.value}>{g.label}</MenuItem>)}
          </TextField>
          <ExportButton disabled={!s} onExport={(f) => exportRows(f, `productivity-${groupBy}-${from}-${to}.csv`, s.groups, cols.map((c) => ({ key: c.key, label: c.label })))} />
        </Box>}>
        <Loading loading={loading} error={error} />
        {s && <>
          {s.unverifiedEntries > 0 && <Alert severity="info" sx={{ mb: 2 }}>{s.unverifiedEntries} work log entries are waiting for verification and are not counted yet.</Alert>}
          <Grid container spacing={2} sx={{ mb: 2 }}>
            <Grid item xs={6} md={2}><Stat label="Hours worked" value={num(s.totals.hours, 0)} sub={`${s.totals.entries} verified entries`} /></Grid>
            <Grid item xs={6} md={2}><Stat label="Efficiency" value={pct(s.totals.efficiencyPct)} sub={`${num(s.totals.earnedHours, 0)} earned hours`} /></Grid>
            <Grid item xs={6} md={2}><Stat label="First-pass quality" value={pct(s.totals.qualityPct)} sub={`${num(s.totals.rejectedQuantity, 0)} rejected`} /></Grid>
            <Grid item xs={6} md={2}><Stat label="Open tasks" value={s.tasks.open} sub={`${s.tasks.overdue} overdue`} /></Grid>
            <Grid item xs={6} md={2}><Stat label="Awaiting verification" value={s.tasks.awaitingVerification} sub="completed tasks" /></Grid>
            {s.costShown && <Grid item xs={6} md={2}><Stat label="Labor cost" value={s.totals.laborCost === null ? '-' : fmtMoney(s.totals.laborCost, cur)} /></Grid>}
          </Grid>
          <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 1 }}>
            Efficiency is earned hours (good output at each work order&apos;s standard rate) over hours worked on rated work. Quality is good output over total output.
            {!s.costShown && ' Labor cost by person needs payroll access.'}
          </Typography>
          <DataTable rows={s.groups} columns={cols} empty="No verified work in this period" />
        </>}
      </Section>
      {s && s.byMonth.length > 0 && <Grid container spacing={2}>
        <Grid item xs={12} lg={6}><Section title="Efficiency and quality by month">
          <LineChart data={s.byMonth} xKey="month" yFormat={(v) => `${Math.round(v)}%`}
            series={[{ key: 'efficiencyPct', label: 'Efficiency' }, { key: 'qualityPct', label: 'Quality' }]} />
        </Section></Grid>
        <Grid item xs={12} lg={6}><Section title={`Hours by ${GROUPS.find((g) => g.value === groupBy)!.label.toLowerCase()}`}>
          <Bars rows={s.groups.slice(0, 12)} value="hours" names format={(v) => num(v, 0)} />
        </Section></Grid>
      </Grid>}
    </>
  );
}

function Productivity() {
  const { can } = useAuth();
  const [tab, setTab] = useState(0);
  return (
    <>
      <Tabs value={tab} onChange={(_, t) => setTab(t)} sx={{ mb: 2 }}>
        <Tab label="Tasks" /><Tab label="Work log" /><Tab label="Productivity" />
      </Tabs>
      {tab === 0 && <Tasks />}
      {tab === 1 && <WorkLog />}
      {tab === 2 && (can('productivity.read') ? <Analysis /> : null)}
    </>
  );
}

export default function Page() {
  return <Layout title="Tasks and Productivity"><Productivity /></Layout>;
}

