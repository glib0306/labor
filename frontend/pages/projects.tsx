import React, { useState } from 'react';
import { Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, MenuItem, Tab, Tabs, TextField, Typography } from '@mui/material';
import Layout from '../components/Layout';
import { DataTable, Facts, FormDialog, Loading, Section, StatusChip, label, useLoad, useToast } from '../components/ui';
import { PRIORITIES, Progress, TaskDialog, num, opts, pct, useDepartments } from '../components/workForms';
import { addDays, fmtMoney, get, post, put, qs, today } from '../lib/api';
import { useAuth } from '../lib/auth';

const PROJECT_STATUSES = ['PLANNED', 'ACTIVE', 'ON_HOLD', 'COMPLETED', 'CANCELLED'];

// ------------------------------------------------------------ projects (FR-PRO-001)
function Projects() {
  const { can, user, org } = useAuth();
  const toast = useToast();
  const departments = useDepartments();
  const [status, setStatus] = useState('');
  const [create, setCreate] = useState(false);
  const [detail, setDetail] = useState<number | null>(null);
  const { data, loading, error, reload } = useLoad(() => get(`/projects${qs({ status })}`), [status]);
  const cur = org ? org.currency : '';
  return (
    <Section title="Projects" action={
      <Box sx={{ display: 'flex', gap: 1 }}>
        <TextField size="small" select label="Status" value={status} onChange={(e) => setStatus(e.target.value)} sx={{ minWidth: 150 }}>
          <MenuItem value="">All</MenuItem>{PROJECT_STATUSES.map((s) => <MenuItem key={s} value={s}>{label(s)}</MenuItem>)}
        </TextField>
        {can('productivity.manage') && <Button variant="contained" onClick={() => setCreate(true)}>New project</Button>}
      </Box>}>
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={data.data} empty="No projects" onRowClick={(r) => setDetail(r.id)} columns={[
        { key: 'code', label: 'Code' }, { key: 'name', label: 'Project' }, { key: 'departmentName', label: 'Department', render: (r: any) => r.departmentName || 'Several' },
        { key: 'managerName', label: 'Manager' }, { key: 'endDate', label: 'Ends' },
        { key: 'budget', label: 'Budget', align: 'right', render: (r: any) => (r.budget ? fmtMoney(r.budget, cur) : '') },
        { key: 'workOrders', label: 'Work orders', align: 'right' }, { key: 'openTasks', label: 'Open tasks', align: 'right' },
        { key: 'hours', label: 'Hours', align: 'right' }, { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> }]} />}
      <FormDialog open={create} title="New project" onClose={() => setCreate(false)} initial={{ status: 'PLANNED', startDate: today() }}
        fields={[{ key: 'code', label: 'Code', required: true }, { key: 'name', label: 'Name', required: true }, { key: 'client', label: 'Client' },
          { key: 'departmentId', label: 'Department', type: 'select', options: departments }, { key: 'startDate', label: 'Starts', type: 'date' },
          { key: 'endDate', label: 'Ends', type: 'date' }, { key: 'budget', label: 'Budget', type: 'number' },
          { key: 'status', label: 'Status', type: 'select', options: opts(['PLANNED', 'ACTIVE']) }, { key: 'description', label: 'Description' }]}
        onSubmit={(v) => toast.run(async () => {
          await post('/projects', { ...v, departmentId: v.departmentId ? Number(v.departmentId) : undefined, budget: v.budget ? Number(v.budget) : undefined,
            managerUserId: user ? user.id : undefined });
          reload();
        }, 'Project created')} />
      {detail && <ProjectDialog id={detail} onClose={() => { setDetail(null); reload(); }} />}
      {toast.node}
    </Section>
  );
}

function ProjectDialog({ id, onClose }: { id: number; onClose: () => void }) {
  const { can, org } = useAuth();
  const toast = useToast();
  const { data: p, loading, error, reload } = useLoad(() => get(`/projects/${id}`), [id]);
  const [edit, setEdit] = useState(false);
  const cur = org ? org.currency : '';
  return (
    <Dialog open onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle>{p ? `${p.code}: ${p.name}` : 'Project'}</DialogTitle>
      <DialogContent dividers>
        <Loading loading={loading} error={error} />
        {p && <>
          <Box sx={{ display: 'flex', gap: 1, mb: 2, alignItems: 'center' }}>
            <StatusChip value={p.status} /><Box sx={{ flexGrow: 1 }} />
            {can('productivity.manage') && !['COMPLETED', 'CANCELLED'].includes(p.status) && <Button size="small" variant="outlined" onClick={() => setEdit(true)}>Edit</Button>}
          </Box>
          <Facts items={[['Client', p.client], ['Department', p.departmentName || 'Several'], ['Manager', p.managerName], ['Dates', `${p.startDate || '?'} to ${p.endDate || '?'}`],
            ['Budget', p.budget ? fmtMoney(p.budget, cur) : null], ['Labor cost so far', p.metrics.laborCost === null ? null : fmtMoney(p.metrics.laborCost, cur)],
            ['Budget used', p.budgetUsedPct === null ? null : `${p.budgetUsedPct}%`], ['Hours', num(p.metrics.hours)],
            ['Efficiency', pct(p.metrics.efficiencyPct)], ['Quality', pct(p.metrics.qualityPct)]]} />
          {p.description && <Typography variant="body2" sx={{ mb: 2 }}>{p.description}</Typography>}
          {p.budgetUsedPct !== null && <Box sx={{ mb: 2 }}><Typography variant="caption" color="text.secondary">Labor cost against budget</Typography><Progress value={p.budgetUsedPct} /></Box>}
          <Typography variant="subtitle2">Work orders</Typography>
          <DataTable rows={p.workOrders} empty="No work orders" columns={[{ key: 'woNo', label: 'Number' }, { key: 'title', label: 'Work order' },
            { key: 'targetQuantity', label: 'Target', align: 'right', render: (r: any) => `${num(r.targetQuantity, 0)} ${r.unit}` }, { key: 'plannedEnd', label: 'Planned end' },
            { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> }]} />
        </>}
      </DialogContent>
      <DialogActions><Button onClick={onClose}>Close</Button></DialogActions>
      <FormDialog open={edit} title="Edit project" onClose={() => setEdit(false)}
        initial={p ? { name: p.name, client: p.client, startDate: p.startDate, endDate: p.endDate, budget: p.budget, status: p.status, description: p.description } : {}}
        fields={[{ key: 'name', label: 'Name', required: true }, { key: 'client', label: 'Client' }, { key: 'startDate', label: 'Starts', type: 'date' },
          { key: 'endDate', label: 'Ends', type: 'date' }, { key: 'budget', label: 'Budget', type: 'number' },
          { key: 'status', label: 'Status', type: 'select', options: opts(PROJECT_STATUSES) }, { key: 'description', label: 'Description' }]}
        onSubmit={(v) => toast.run(async () => { await put(`/projects/${id}`, { ...v, budget: v.budget ? Number(v.budget) : undefined }); reload(); }, 'Project updated')} />
      {toast.node}
    </Dialog>
  );
}

// ------------------------------------------------------------ work orders (FR-PRO-002, FR-PRO-011)
function WorkOrders() {
  const { can } = useAuth();
  const toast = useToast();
  const departments = useDepartments();
  const projects = useLoad(() => get('/projects'), []);
  const projectOptions = (projects.data ? projects.data.data : []).filter((p: any) => !['COMPLETED', 'CANCELLED'].includes(p.status))
    .map((p: any) => ({ value: p.id, label: `${p.code}: ${p.name}` }));
  const [show, setShow] = useState('open');
  const [create, setCreate] = useState(false);
  const [detail, setDetail] = useState<number | null>(null);
  const { data, loading, error, reload } = useLoad(() => get(`/work-orders${qs({ open: show === 'open' ? 'true' : '', status: show === 'open' ? '' : show })}`), [show]);
  return (
    <Section title="Work orders" action={
      <Box sx={{ display: 'flex', gap: 1 }}>
        <TextField size="small" select label="Show" value={show} onChange={(e) => setShow(e.target.value)} sx={{ minWidth: 140 }}>
          <MenuItem value="open">Open</MenuItem><MenuItem value="COMPLETED">Completed</MenuItem><MenuItem value="CANCELLED">Cancelled</MenuItem><MenuItem value="">All</MenuItem>
        </TextField>
        {can('productivity.manage') && <Button variant="contained" onClick={() => setCreate(true)}>New work order</Button>}
      </Box>}>
      <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 1 }}>
        Target quantity over standard hours sets the standard rate that efficiency is measured against. Progress counts verified good output only.
      </Typography>
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={data.data} empty="No work orders" onRowClick={(r) => setDetail(r.id)} columns={[
        { key: 'woNo', label: 'Number', render: (r: any) => <Box component="span" sx={{ whiteSpace: 'nowrap' }}>{r.woNo}</Box> }, { key: 'title', label: 'Work order' },
        { key: 'departmentName', label: 'Department' }, { key: 'projectCode', label: 'Project' },
        { key: 'target', label: 'Done / target', align: 'right', render: (r: any) => `${num(r.goodQuantity, 0)} / ${num(r.targetQuantity, 0)} ${r.unit}` },
        { key: 'completionPct', label: 'Progress', render: (r: any) => <Progress value={r.completionPct} /> },
        { key: 'efficiencyPct', label: 'Efficiency', align: 'right', render: (r: any) => pct(r.efficiencyPct) },
        { key: 'qualityPct', label: 'Quality', align: 'right', render: (r: any) => pct(r.qualityPct) },
        { key: 'plannedEnd', label: 'Planned end', render: (r: any) => (r.late ? <><StatusChip value="OVERDUE" /> {r.plannedEnd}</> : r.plannedEnd) },
        { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> }]} />}
      <FormDialog open={create} title="New work order" onClose={() => setCreate(false)} initial={{ priority: 'NORMAL', plannedStart: today(), plannedEnd: addDays(today(), 30) }}
        fields={[{ key: 'title', label: 'Title', required: true }, { key: 'departmentId', label: 'Department', type: 'select', options: departments, required: true },
          { key: 'projectId', label: 'Project', type: 'select', options: projectOptions }, { key: 'unit', label: 'Unit of output', required: true, helper: 'pcs, m2, boxes...' },
          { key: 'targetQuantity', label: 'Target quantity', type: 'number', required: true }, { key: 'standardHours', label: 'Standard hours for the target', type: 'number' },
          { key: 'qualityTargetPct', label: 'Quality target (%)', type: 'number' }, { key: 'priority', label: 'Priority', type: 'select', options: opts(PRIORITIES) },
          { key: 'plannedStart', label: 'Planned start', type: 'date' }, { key: 'plannedEnd', label: 'Planned end', type: 'date' }, { key: 'description', label: 'Description' }]}
        onSubmit={(v) => toast.run(async () => {
          await post('/work-orders', { ...v, departmentId: Number(v.departmentId), projectId: v.projectId ? Number(v.projectId) : undefined, targetQuantity: Number(v.targetQuantity),
            standardHours: v.standardHours ? Number(v.standardHours) : undefined, qualityTargetPct: v.qualityTargetPct ? Number(v.qualityTargetPct) : undefined });
          reload();
        }, 'Work order created')} />
      {detail && <WorkOrderDialog id={detail} onClose={() => { setDetail(null); reload(); }} />}
      {toast.node}
    </Section>
  );
}

function WorkOrderDialog({ id, onClose }: { id: number; onClose: () => void }) {
  const { can, org } = useAuth();
  const toast = useToast();
  const { data: w, loading, error, reload } = useLoad(() => get(`/work-orders/${id}`), [id]);
  const [task, setTask] = useState<number | null>(null);
  const [cancel, setCancel] = useState(false);
  const cur = org ? org.currency : '';
  const open = w && ['OPEN', 'IN_PROGRESS'].includes(w.status);
  return (
    <Dialog open onClose={onClose} maxWidth="lg" fullWidth>
      <DialogTitle>{w ? `${w.woNo}: ${w.title}` : 'Work order'}</DialogTitle>
      <DialogContent dividers>
        <Loading loading={loading} error={error} />
        {w && <>
          <Box sx={{ display: 'flex', gap: 1, mb: 2, alignItems: 'center' }}>
            <StatusChip value={w.status} /><StatusChip value={w.priority} /><Box sx={{ flexGrow: 1 }} />
            {can('productivity.manage') && open && <>
              <Button size="small" variant="contained" onClick={() => toast.run(async () => { await put(`/work-orders/${id}`, { status: 'COMPLETED' }); reload(); }, 'Work order completed')}>Complete</Button>
              <Button size="small" color="inherit" onClick={() => setCancel(true)}>Cancel</Button>
            </>}
          </Box>
          <Progress value={w.metrics.completionPct} />
          <Box sx={{ mt: 2 }} />
          <Facts items={[['Department', w.departmentName], ['Project', w.projectCode ? `${w.projectCode}: ${w.projectName}` : null],
            ['Target', `${num(w.targetQuantity, 3)} ${w.unit}`], ['Standard rate', w.targetRate ? `${num(w.targetRate, 2)} ${w.unit} per hour` : 'Not set'],
            ['Quality target', w.qualityTargetPct ? `${w.qualityTargetPct}%` : null], ['Planned', `${w.plannedStart || '?'} to ${w.plannedEnd || '?'}`],
            ['Good output', `${num(w.metrics.goodQuantity, 3)} ${w.unit}`], ['Hours', num(w.metrics.hours)], ['Actual rate', w.metrics.unitsPerHour === null ? null : `${w.metrics.unitsPerHour} per hour`],
            ['Efficiency', pct(w.metrics.efficiencyPct)], ['Quality', pct(w.metrics.qualityPct)],
            ['Labor cost', w.metrics.laborCost === null ? null : fmtMoney(w.metrics.laborCost, cur)], ['Cost per unit', w.metrics.costPerUnit === null ? null : fmtMoney(w.metrics.costPerUnit, cur)]]} />
          <Typography variant="subtitle2">Tasks</Typography>
          <DataTable rows={w.tasks} empty="No tasks yet; add them under Tasks and Productivity" onRowClick={(r) => setTask(r.id)} columns={[
            { key: 'title', label: 'Task' }, { key: 'assignees', label: 'Assigned to' }, { key: 'dueDate', label: 'Due' },
            { key: 'progressPct', label: 'Progress', render: (r: any) => <Progress value={r.progressPct} /> }, { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> }]} />
          <Typography variant="subtitle2" sx={{ mt: 2 }}>Contributors (verified work)</Typography>
          <DataTable rows={w.contributors} empty="No verified work yet" columns={[
            { key: 'name', label: 'Person' }, { key: 'hours', label: 'Hours', align: 'right' },
            { key: 'goodQuantity', label: 'Good output', align: 'right', render: (r: any) => num(r.goodQuantity, 0) },
            { key: 'unitsPerHour', label: 'Per hour', align: 'right' }, { key: 'efficiencyPct', label: 'Efficiency', align: 'right', render: (r: any) => pct(r.efficiencyPct) },
            { key: 'qualityPct', label: 'Quality', align: 'right', render: (r: any) => pct(r.qualityPct) }]} />
        </>}
      </DialogContent>
      <DialogActions><Button onClick={onClose}>Close</Button></DialogActions>
      <FormDialog open={cancel} title="Cancel work order" onClose={() => setCancel(false)} submitLabel="Cancel work order"
        fields={[{ key: 'description', label: 'Reason', required: true, helper: 'Open tasks are cancelled too' }]}
        onSubmit={(v) => toast.run(async () => { await put(`/work-orders/${id}`, { status: 'CANCELLED', description: `Cancelled: ${v.description}` }); reload(); }, 'Work order cancelled')} />
      {task && <TaskDialog id={task} onClose={() => { setTask(null); reload(); }} />}
      {toast.node}
    </Dialog>
  );
}

function ProjectsPage() {
  const [tab, setTab] = useState(0);
  return (
    <>
      <Tabs value={tab} onChange={(_, t) => setTab(t)} sx={{ mb: 2 }}><Tab label="Work orders" /><Tab label="Projects" /></Tabs>
      {tab === 0 && <WorkOrders />}
      {tab === 1 && <Projects />}
    </>
  );
}

export default function Page() {
  return <Layout title="Projects and Work Orders"><ProjectsPage /></Layout>;
}
