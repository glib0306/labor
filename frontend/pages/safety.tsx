import React, { useState } from 'react';
import { Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Grid, MenuItem, Tab, Tabs, TextField, Typography } from '@mui/material';
import Layout from '../components/Layout';
import { DataTable, Facts, FieldDef, FormDialog, Loading, Section, Stat, StatusChip, label, useLoad, useToast } from '../components/ui';
import { addDays, findEmployee, fmtDateTime, get, post, put, qs, today } from '../lib/api';
import { HAZARD_TYPES, INCIDENT_TYPES, SEVERITIES, LIKELIHOOD, SEVERITY, opts, hazardFields, incidentFields, incidentBody } from '../components/safetyForms';
import { useAuth } from '../lib/auth';

const level = (score: number) => (score >= 15 ? 'CRITICAL' : score >= 10 ? 'HIGH' : score >= 5 ? 'MEDIUM' : 'LOW');
const Risk = ({ score }: { score: number }) => <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75 }}>
  <Box component="span" sx={{ fontVariantNumeric: 'tabular-nums', minWidth: 18, textAlign: 'right' }}>{score}</Box><StatusChip value={level(score)} /></Box>;

function useDepartments() {
  const d = useLoad(() => get('/departments?pageSize=200').catch(() => ({ data: [] })), []);
  return (d.data ? d.data.data : []).map((x: any) => ({ value: x.id, label: x.name }));
}
function useAssignees() {
  const { can } = useAuth();
  const d = useLoad(() => (can('safety.manage', 'safety.investigate') ? get('/safety/assignees') : Promise.resolve({ data: [] })), []);
  return (d.data ? d.data.data : []).map((u: any) => ({ value: u.id, label: u.displayName }));
}
const actionFields = (assignees: { value: number; label: string }[]): FieldDef[] => [
  { key: 'description', label: 'Corrective action', required: true }, { key: 'ownerUserId', label: 'Owner', type: 'select', options: assignees },
  { key: 'dueDate', label: 'Due', type: 'date', required: true },
];
const actionBody = (v: Record<string, any>) => ({ description: v.description, dueDate: v.dueDate, ownerUserId: v.ownerUserId ? Number(v.ownerUserId) : undefined });

// ------------------------------------------------------------ incidents
function Incidents() {
  const { can } = useAuth();
  const toast = useToast();
  const departments = useDepartments();
  const [type, setType] = useState('');
  const [openOnly, setOpenOnly] = useState('true');
  const [create, setCreate] = useState(false);
  const [detail, setDetail] = useState<number | null>(null);
  const { data, loading, error, reload } = useLoad(() => get(`/safety/incidents${qs({ type, open: openOnly })}`), [type, openOnly]);
  return (
    <Section title="Incidents and near misses" action={
      <Box sx={{ display: 'flex', gap: 1 }}>
        <TextField size="small" select label="Type" value={type} onChange={(e) => setType(e.target.value)} sx={{ minWidth: 170 }}>
          <MenuItem value="">All types</MenuItem>{INCIDENT_TYPES.map((x) => <MenuItem key={x} value={x}>{label(x)}</MenuItem>)}
        </TextField>
        <TextField size="small" select label="Show" value={openOnly} onChange={(e) => setOpenOnly(e.target.value)} sx={{ minWidth: 130 }}>
          <MenuItem value="true">Open</MenuItem><MenuItem value="">All</MenuItem>
        </TextField>
        {can('safety.report') && <Button variant="contained" onClick={() => setCreate(true)}>Report incident</Button>}
      </Box>}>
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={data.data} empty="No incidents" onRowClick={(r) => setDetail(r.id)} columns={[
        { key: 'incidentNo', label: 'Number' }, { key: 'incidentType', label: 'Type', render: (r: any) => label(r.incidentType) },
        { key: 'occurredAt', label: 'When', render: (r: any) => fmtDateTime(r.occurredAt) }, { key: 'location', label: 'Where' },
        { key: 'departmentName', label: 'Department' }, { key: 'injuredName', label: 'Injured' },
        { key: 'severity', label: 'Severity', render: (r: any) => <StatusChip value={r.severity} /> },
        { key: 'lostDays', label: 'Lost days', align: 'right', render: (r: any) => r.lostDays || '' },
        { key: 'openActions', label: 'Open actions', align: 'right', render: (r: any) => r.openActions || '' },
        { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> }]} />}
      <FormDialog open={create} title="Report incident or near miss" onClose={() => setCreate(false)} initial={{ incidentType: 'NEAR_MISS', severity: 'MINOR' }}
        fields={incidentFields(departments, true)}
        onSubmit={(v) => toast.run(async () => { await post('/safety/incidents', await incidentBody(v)); reload(); }, 'Incident reported')} />
      {detail && <IncidentDialog id={detail} onClose={() => { setDetail(null); reload(); }} />}
      {toast.node}
    </Section>
  );
}

function IncidentDialog({ id, onClose }: { id: number; onClose: () => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const assignees = useAssignees();
  const { data: i, loading, error, reload } = useLoad(() => get(`/safety/incidents/${id}`), [id]);
  const [dlg, setDlg] = useState<'' | 'investigate' | 'action' | 'edit'>('');
  const investigate = can('safety.investigate');
  const closed = i && i.status === 'CLOSED';
  return (
    <Dialog open onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle>{i ? `${i.incidentNo}: ${label(i.incidentType)}` : 'Incident'}</DialogTitle>
      <DialogContent dividers>
        <Loading loading={loading} error={error} />
        {i && <>
          <Box sx={{ display: 'flex', gap: 1, mb: 2, flexWrap: 'wrap', alignItems: 'center' }}>
            <StatusChip value={i.status} /><StatusChip value={i.severity} />
            <Box sx={{ flexGrow: 1 }} />
            {investigate && !closed && <>
              <Button size="small" onClick={() => setDlg('edit')}>Edit</Button>
              <Button size="small" variant="outlined" onClick={() => setDlg('investigate')}>{i.rootCause ? 'Update investigation' : 'Investigate'}</Button>
              <Button size="small" onClick={() => setDlg('action')}>Add action</Button>
              <Button size="small" variant="contained" disabled={!i.rootCause}
                onClick={() => toast.run(async () => { await post(`/safety/incidents/${id}/close`); reload(); }, 'Incident closed')}>Close incident</Button>
            </>}
          </Box>
          <Facts items={[['When', fmtDateTime(i.occurredAt)], ['Where', i.location], ['Department', i.departmentName || 'Whole site'],
            ['Injured', i.injuredName ? `${i.injuredName} (${i.employeeNo})` : null], ['Injury', i.injuryType], ['Lost days', i.lostDays || null],
            ['Recordable', i.recordable ? 'Yes' : 'No'], ['Related hazard', i.hazardTitle], ['Reported by', i.reportedByName], ['Investigator', i.investigatorName]]} />
          <Typography variant="subtitle2">What happened</Typography>
          <Typography variant="body2" sx={{ mb: 2, whiteSpace: 'pre-wrap' }}>{i.description}</Typography>
          {i.rootCause && <>
            <Typography variant="subtitle2">Root cause</Typography>
            <Typography variant="body2" sx={{ mb: 1, whiteSpace: 'pre-wrap' }}>{i.rootCause}</Typography>
            {i.investigationFindings && <Typography variant="body2" color="text.secondary" sx={{ mb: 2, whiteSpace: 'pre-wrap' }}>{i.investigationFindings}</Typography>}
          </>}
          <Typography variant="subtitle2" sx={{ mt: 1 }}>Corrective actions</Typography>
          <ActionTable rows={i.actions} reload={reload} toast={toast} />
          {!closed && !i.rootCause && <Typography variant="caption" color="text.secondary">Record the root cause before the incident can be closed.</Typography>}
        </>}
      </DialogContent>
      <DialogActions><Button onClick={onClose}>Close</Button></DialogActions>
      <FormDialog open={dlg === 'investigate'} title="Investigation" onClose={() => setDlg('')}
        initial={i ? { rootCause: i.rootCause, findings: i.investigationFindings, dueDate: addDays(today(), 14) } : {}}
        fields={[{ key: 'rootCause', label: 'Root cause', required: true }, { key: 'findings', label: 'Findings' },
          { key: 'description', label: 'Corrective action (optional)' }, { key: 'ownerUserId', label: 'Action owner', type: 'select', options: assignees },
          { key: 'dueDate', label: 'Action due', type: 'date' }]}
        onSubmit={(v) => toast.run(async () => {
          await post(`/safety/incidents/${id}/investigate`, { rootCause: v.rootCause, findings: v.findings, actions: v.description ? [actionBody(v)] : undefined });
          reload();
        }, 'Investigation saved')} />
      <FormDialog open={dlg === 'action'} title="Add corrective action" onClose={() => setDlg('')} initial={{ dueDate: addDays(today(), 14) }} fields={actionFields(assignees)}
        onSubmit={(v) => toast.run(async () => { await post('/safety/actions', { sourceType: 'INCIDENT', sourceId: id, ...actionBody(v) }); reload(); }, 'Action added')} />
      <FormDialog open={dlg === 'edit'} title="Edit incident" onClose={() => setDlg('')}
        initial={i ? { severity: i.severity, lostDays: i.lostDays, injuryType: i.injuryType, location: i.location, description: i.description } : {}}
        fields={[{ key: 'severity', label: 'Severity', type: 'select', options: opts(SEVERITIES) }, { key: 'lostDays', label: 'Lost work days', type: 'number' },
          { key: 'injuryType', label: 'Injury type' }, { key: 'location', label: 'Where', required: true }, { key: 'description', label: 'What happened', required: true }]}
        onSubmit={(v) => toast.run(async () => { await put(`/safety/incidents/${id}`, { ...v, lostDays: v.lostDays !== undefined ? Number(v.lostDays) : undefined }); reload(); }, 'Incident updated')} />
      {toast.node}
    </Dialog>
  );
}

/** Corrective action rows with the actions the current user may take. */
function ActionTable({ rows, reload, toast, showSource = false }: { rows: any[]; reload: () => void; toast: ReturnType<typeof useToast>; showSource?: boolean }) {
  const { can, user } = useAuth();
  const [complete, setComplete] = useState<any | null>(null);
  const [reopen, setReopen] = useState<any | null>(null);
  const [cancel, setCancel] = useState<any | null>(null);
  const t = today();
  return (
    <>
      <DataTable rows={rows} empty="No corrective actions" columns={[
        ...(showSource ? [{ key: 'sourceLabel', label: 'From', render: (r: any) => `${label(r.sourceType)}: ${r.sourceLabel || ''}` }] : []),
        { key: 'description', label: 'Action' }, { key: 'ownerName', label: 'Owner' },
        { key: 'dueDate', label: 'Due', render: (r: any) => (r.status === 'OPEN' && r.dueDate < t ? <><StatusChip value="OVERDUE" /> {r.dueDate}</> : r.dueDate) },
        { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> },
        { key: 'completionNote', label: 'Note' },
        { key: 'x', label: '', render: (r: any) => (
          <Box sx={{ display: 'flex', gap: 0.5 }}>
            {r.status === 'OPEN' && (r.ownerUserId === (user && user.id) || can('safety.manage')) && <Button size="small" onClick={() => setComplete(r)}>Done</Button>}
            {r.status === 'DONE' && can('safety.investigate') && r.completedBy !== (user && user.id) && <>
              <Button size="small" onClick={() => toast.run(async () => { await post(`/safety/actions/${r.id}/verify`, { decision: 'VERIFIED' }); reload(); }, 'Action verified')}>Verify</Button>
              <Button size="small" color="inherit" onClick={() => setReopen(r)}>Reopen</Button>
            </>}
            {(r.status === 'OPEN' || r.status === 'DONE') && can('safety.manage') && <Button size="small" color="inherit" onClick={() => setCancel(r)}>Cancel</Button>}
          </Box>) }]} />
      <FormDialog open={!!complete} title="Mark action done" onClose={() => setComplete(null)} fields={[{ key: 'note', label: 'What was done?', required: true }]}
        onSubmit={(v) => toast.run(async () => { await post(`/safety/actions/${complete.id}/complete`, v); reload(); }, 'Action marked done; someone else will verify it')} />
      <FormDialog open={!!reopen} title="Reopen action" onClose={() => setReopen(null)} fields={[{ key: 'note', label: 'What still needs doing?', required: true }]}
        onSubmit={(v) => toast.run(async () => { await post(`/safety/actions/${reopen.id}/verify`, { decision: 'REOPENED', note: v.note }); reload(); }, 'Action reopened')} />
      <FormDialog open={!!cancel} title="Cancel action" onClose={() => setCancel(null)} fields={[{ key: 'reason', label: 'Reason', required: true }]}
        onSubmit={(v) => toast.run(async () => { await post(`/safety/actions/${cancel.id}/cancel`, v); reload(); }, 'Action cancelled')} />
    </>
  );
}

// ------------------------------------------------------------ hazards and risk assessments
function Hazards() {
  const { can } = useAuth();
  const toast = useToast();
  const departments = useDepartments();
  const [status, setStatus] = useState('');
  const [create, setCreate] = useState(false);
  const [detail, setDetail] = useState<number | null>(null);
  const { data, loading, error, reload } = useLoad(() => get(`/safety/hazards${qs({ status })}`), [status]);
  return (
    <Section title="Hazard register" action={
      <Box sx={{ display: 'flex', gap: 1 }}>
        <TextField size="small" select label="Status" value={status} onChange={(e) => setStatus(e.target.value)} sx={{ minWidth: 150 }}>
          <MenuItem value="">All</MenuItem>{['OPEN', 'CONTROLLED', 'CLOSED'].map((x) => <MenuItem key={x} value={x}>{label(x)}</MenuItem>)}
        </TextField>
        {can('safety.report') && <Button variant="contained" onClick={() => setCreate(true)}>Report hazard</Button>}
      </Box>}>
      <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 1 }}>
        Risk = likelihood × severity (1-25): low below 5, medium 5-9, high 10-14, critical 15 and above.
      </Typography>
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={data.data} empty="No hazards" onRowClick={(r) => setDetail(r.id)} columns={[
        { key: 'title', label: 'Hazard' }, { key: 'location', label: 'Where' }, { key: 'hazardType', label: 'Type', render: (r: any) => label(r.hazardType) },
        { key: 'departmentName', label: 'Department', render: (r: any) => r.departmentName || 'Whole site' },
        { key: 'riskScore', label: 'Risk', render: (r: any) => <Risk score={r.riskScore} /> },
        { key: 'nextReviewOn', label: 'Next review', render: (r: any) => (r.nextReviewOn && r.nextReviewOn < today() && r.status !== 'CLOSED' ? <><StatusChip value="OVERDUE" /> {r.nextReviewOn}</> : r.nextReviewOn) },
        { key: 'openActions', label: 'Open actions', align: 'right', render: (r: any) => r.openActions || '' },
        { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> }]} />}
      <FormDialog open={create} title="Report hazard" onClose={() => setCreate(false)} fields={hazardFields(departments)}
        onSubmit={(v) => toast.run(async () => {
          await post('/safety/hazards', { ...v, likelihood: Number(v.likelihood), severity: Number(v.severity), departmentId: v.departmentId ? Number(v.departmentId) : undefined });
          reload();
        }, 'Hazard reported')} />
      {detail && <HazardDialog id={detail} onClose={() => { setDetail(null); reload(); }} />}
      {toast.node}
    </Section>
  );
}

function HazardDialog({ id, onClose }: { id: number; onClose: () => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const assignees = useAssignees();
  const { data: h, loading, error, reload } = useLoad(() => get(`/safety/hazards/${id}`), [id]);
  const [dlg, setDlg] = useState<'' | 'assess' | 'action'>('');
  const manage = can('safety.manage');
  return (
    <Dialog open onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle>{h ? h.title : 'Hazard'}</DialogTitle>
      <DialogContent dividers>
        <Loading loading={loading} error={error} />
        {h && <>
          <Box sx={{ display: 'flex', gap: 1, mb: 2, alignItems: 'center', flexWrap: 'wrap' }}>
            <StatusChip value={h.status} /><Risk score={h.riskScore} />
            <Box sx={{ flexGrow: 1 }} />
            {manage && h.status !== 'CLOSED' && <>
              <Button size="small" variant="outlined" onClick={() => setDlg('assess')}>Risk assessment</Button>
              <Button size="small" onClick={() => setDlg('action')}>Add action</Button>
              <Button size="small" color="inherit" onClick={() => toast.run(async () => { await put(`/safety/hazards/${id}`, { status: 'CLOSED' }); reload(); }, 'Hazard closed')}>Close hazard</Button>
            </>}
            {manage && h.status === 'CLOSED' && <Button size="small" onClick={() => toast.run(async () => { await put(`/safety/hazards/${id}`, { status: 'OPEN' }); reload(); }, 'Hazard reopened')}>Reopen</Button>}
          </Box>
          <Facts items={[['Where', h.location], ['Type', label(h.hazardType)], ['Likelihood', h.likelihood], ['Severity', h.severity],
            ['Description', h.description], ['Controls', h.controls]]} />
          <Typography variant="subtitle2">Risk assessments</Typography>
          <DataTable rows={h.assessments} empty="Not assessed yet" columns={[{ key: 'assessedOn', label: 'Date' },
            { key: 'riskScore', label: 'Before controls', render: (r: any) => <Risk score={r.riskScore} /> },
            { key: 'residualScore', label: 'After controls', render: (r: any) => <Risk score={r.residualScore} /> },
            { key: 'additionalControls', label: 'Additional controls' }, { key: 'nextReviewOn', label: 'Next review' }, { key: 'assessedByName', label: 'By' }]} />
          <Typography variant="subtitle2" sx={{ mt: 2 }}>Corrective actions</Typography>
          <ActionTable rows={h.actions} reload={reload} toast={toast} />
          {h.incidents.length > 0 && <>
            <Typography variant="subtitle2" sx={{ mt: 2 }}>Related incidents</Typography>
            <DataTable rows={h.incidents} columns={[{ key: 'incidentNo', label: 'Number' }, { key: 'incidentType', label: 'Type', render: (r: any) => label(r.incidentType) },
              { key: 'occurredAt', label: 'When', render: (r: any) => fmtDateTime(r.occurredAt) }, { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> }]} />
          </>}
        </>}
      </DialogContent>
      <DialogActions><Button onClick={onClose}>Close</Button></DialogActions>
      <FormDialog open={dlg === 'assess'} title="Risk assessment" onClose={() => setDlg('')}
        initial={h ? { assessedOn: today(), likelihood: h.likelihood, severity: h.severity, existingControls: h.controls } : {}}
        fields={[{ key: 'assessedOn', label: 'Date', type: 'date', required: true }, { key: 'existingControls', label: 'Existing controls' },
          { key: 'likelihood', label: 'Likelihood before controls', type: 'select', required: true, options: LIKELIHOOD },
          { key: 'severity', label: 'Severity before controls', type: 'select', required: true, options: SEVERITY },
          { key: 'additionalControls', label: 'Additional controls' }, { key: 'nextReviewOn', label: 'Next review', type: 'date', helper: 'Empty: set from the residual risk level' },
          { key: 'residualLikelihood', label: 'Likelihood after controls', type: 'select', required: true, options: LIKELIHOOD },
          { key: 'residualSeverity', label: 'Severity after controls', type: 'select', required: true, options: SEVERITY }]}
        onSubmit={(v) => toast.run(async () => {
          const body: Record<string, any> = { ...v };
          for (const k of ['likelihood', 'severity', 'residualLikelihood', 'residualSeverity']) body[k] = Number(v[k]);
          await post(`/safety/hazards/${id}/assessments`, body);
          reload();
        }, 'Assessment recorded')} />
      <FormDialog open={dlg === 'action'} title="Add corrective action" onClose={() => setDlg('')} initial={{ dueDate: addDays(today(), 14) }} fields={actionFields(assignees)}
        onSubmit={(v) => toast.run(async () => { await post('/safety/actions', { sourceType: 'HAZARD', sourceId: id, ...actionBody(v) }); reload(); }, 'Action added')} />
      {toast.node}
    </Dialog>
  );
}

// ------------------------------------------------------------ inspections
function Inspections() {
  const { can } = useAuth();
  const toast = useToast();
  const departments = useDepartments();
  const assignees = useAssignees();
  const [status, setStatus] = useState('');
  const [create, setCreate] = useState(false);
  const [complete, setComplete] = useState<any | null>(null);
  const { data, loading, error, reload } = useLoad(() => get(`/safety/inspections${qs({ status })}`), [status]);
  const t = today();
  return (
    <Section title="Inspections" action={
      <Box sx={{ display: 'flex', gap: 1 }}>
        <TextField size="small" select label="Status" value={status} onChange={(e) => setStatus(e.target.value)} sx={{ minWidth: 150 }}>
          <MenuItem value="">All</MenuItem>{['SCHEDULED', 'COMPLETED', 'CANCELLED'].map((x) => <MenuItem key={x} value={x}>{label(x)}</MenuItem>)}
        </TextField>
        {can('safety.manage') && <Button variant="contained" onClick={() => setCreate(true)}>Schedule inspection</Button>}
      </Box>}>
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={data.data} empty="No inspections" columns={[
        { key: 'scheduledOn', label: 'Date', render: (r: any) => (r.status === 'SCHEDULED' && r.scheduledOn < t ? <><StatusChip value="OVERDUE" /> {r.scheduledOn}</> : r.scheduledOn) },
        { key: 'inspectionType', label: 'Inspection' }, { key: 'location', label: 'Where' },
        { key: 'departmentName', label: 'Department', render: (r: any) => r.departmentName || 'Whole site' }, { key: 'inspectorName', label: 'Inspector' },
        { key: 'result', label: 'Result', render: (r: any) => (r.result ? <StatusChip value={r.result} /> : '') }, { key: 'findings', label: 'Findings' },
        { key: 'actions', label: 'Actions', align: 'right', render: (r: any) => r.actions || '' },
        { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> },
        { key: 'x', label: '', render: (r: any) => (r.status === 'SCHEDULED' && can('safety.manage') ? (
          <Box sx={{ display: 'flex', gap: 0.5 }}>
            {r.scheduledOn <= t && <Button size="small" onClick={() => setComplete(r)}>Record result</Button>}
            <Button size="small" color="inherit" onClick={() => toast.run(async () => { await post(`/safety/inspections/${r.id}/cancel`); reload(); }, 'Inspection cancelled')}>Cancel</Button>
          </Box>) : null) }]} />}
      <FormDialog open={create} title="Schedule inspection" onClose={() => setCreate(false)} initial={{ scheduledOn: today() }}
        fields={[{ key: 'inspectionType', label: 'Inspection type', required: true, helper: 'e.g. Fire equipment, Housekeeping, Forklift pre-use' },
          { key: 'location', label: 'Where', required: true }, { key: 'scheduledOn', label: 'Date', type: 'date', required: true },
          { key: 'departmentId', label: 'Department', type: 'select', options: departments },
          { key: 'inspectorId', label: 'Inspector', type: 'select', options: assignees, helper: 'Empty: you' }]}
        onSubmit={(v) => toast.run(async () => {
          await post('/safety/inspections', { ...v, departmentId: v.departmentId ? Number(v.departmentId) : undefined, inspectorId: v.inspectorId ? Number(v.inspectorId) : undefined });
          reload();
        }, 'Inspection scheduled')} />
      <FormDialog open={!!complete} title={complete ? `Result: ${complete.inspectionType}, ${complete.location}` : ''} onClose={() => setComplete(null)}
        initial={{ result: 'PASS', dueDate: addDays(today(), 14) }}
        fields={[{ key: 'result', label: 'Result', type: 'select', required: true, options: opts(['PASS', 'PASS_WITH_FINDINGS', 'FAIL']) },
          { key: 'findings', label: 'Findings', helper: 'Required unless it passed' },
          { key: 'description', label: 'Corrective action', helper: 'Required when it failed' }, { key: 'ownerUserId', label: 'Action owner', type: 'select', options: assignees },
          { key: 'dueDate', label: 'Action due', type: 'date' }]}
        onSubmit={(v) => toast.run(async () => {
          await post(`/safety/inspections/${complete.id}/complete`, { result: v.result, findings: v.findings, actions: v.description ? [actionBody(v)] : undefined });
          reload();
        }, 'Inspection recorded')} />
      {toast.node}
    </Section>
  );
}

// ------------------------------------------------------------ corrective actions
function Actions() {
  const toast = useToast();
  const [filter, setFilter] = useState('open');
  const params = filter === 'open' ? { open: 'true' } : filter === 'overdue' ? { overdue: 'true' } : filter === 'mine' ? { mine: 'true', open: 'true' } : { status: 'DONE' };
  const { data, loading, error, reload } = useLoad(() => get(`/safety/actions${qs(params)}`), [filter]);
  return (
    <Section title="Corrective actions" action={
      <TextField size="small" select label="Show" value={filter} onChange={(e) => setFilter(e.target.value)} sx={{ minWidth: 190 }}>
        <MenuItem value="open">Open</MenuItem><MenuItem value="overdue">Overdue</MenuItem>
        <MenuItem value="verify">Done, awaiting verification</MenuItem><MenuItem value="mine">Assigned to me</MenuItem>
      </TextField>}>
      <Loading loading={loading} error={error} />
      {data && <ActionTable rows={data.data} reload={reload} toast={toast} showSource />}
      {toast.node}
    </Section>
  );
}

// ------------------------------------------------------------ protective equipment
function Equipment() {
  const { can } = useAuth();
  const toast = useToast();
  const [edit, setEdit] = useState<any | null>(null);
  const [issue, setIssue] = useState(false);
  const [due, setDue] = useState('false');
  const items = useLoad(() => get('/safety/equipment?pageSize=200'), []);
  const issues = useLoad(() => get(`/safety/equipment-issues${qs({ current: 'true', due: due === 'true' ? 'true' : '' })}`), [due]);
  const manage = can('safety.manage');
  const t = today();
  return (
    <>
      <Section title="Protective equipment stock" action={manage && <Box sx={{ display: 'flex', gap: 1 }}>
        <Button variant="outlined" onClick={() => setEdit({})}>New item</Button><Button variant="contained" onClick={() => setIssue(true)}>Issue equipment</Button></Box>}>
        <Loading loading={items.loading} error={items.error} />
        {items.data && <DataTable rows={items.data.data} empty="No equipment items" onRowClick={manage ? (r) => setEdit(r) : undefined} columns={[
          { key: 'code', label: 'Code' }, { key: 'name', label: 'Item' }, { key: 'category', label: 'Category' },
          { key: 'replacementMonths', label: 'Replace every (months)', align: 'right' },
          { key: 'stockQuantity', label: 'In stock', align: 'right', render: (r: any) => (r.stockQuantity <= 5 ? <><StatusChip value="LOW_STOCK" /> {r.stockQuantity}</> : r.stockQuantity) },
          { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> }]} />}
      </Section>
      <Section title="Issued to employees" action={
        <TextField size="small" select label="Show" value={due} onChange={(e) => setDue(e.target.value)} sx={{ minWidth: 220 }}>
          <MenuItem value="false">All in use</MenuItem><MenuItem value="true">Due for replacement (30 days)</MenuItem>
        </TextField>}>
        <Loading loading={issues.loading} error={issues.error} />
        {issues.data && <DataTable rows={issues.data.data} empty="Nothing issued" columns={[
          { key: 'employee', label: 'Employee', render: (r: any) => `${r.lastName}, ${r.firstName} (${r.employeeNo})` }, { key: 'departmentName', label: 'Department' },
          { key: 'equipmentName', label: 'Item' }, { key: 'quantity', label: 'Qty', align: 'right' }, { key: 'size', label: 'Size' }, { key: 'issuedOn', label: 'Issued' },
          { key: 'replaceBy', label: 'Replace by', render: (r: any) => (r.replaceBy && r.replaceBy < t ? <><StatusChip value="OVERDUE" /> {r.replaceBy}</> : r.replaceBy) },
          { key: 'x', label: '', render: (r: any) => (manage ? <Box sx={{ display: 'flex', gap: 0.5 }}>
            <Button size="small" onClick={() => toast.run(async () => { await post(`/safety/equipment-issues/${r.id}/return`, { restock: true }); issues.reload(); items.reload(); }, 'Returned to stock')}>Return to stock</Button>
            <Button size="small" color="inherit" onClick={() => toast.run(async () => { await post(`/safety/equipment-issues/${r.id}/return`, { restock: false }); issues.reload(); }, 'Returned and discarded')}>Discard</Button>
          </Box> : null) }]} />}
      </Section>
      <FormDialog open={!!edit} title={edit && edit.id ? `Edit ${edit.code}` : 'New equipment item'} onClose={() => setEdit(null)} initial={edit || {}}
        fields={[{ key: 'code', label: 'Code', required: true }, { key: 'name', label: 'Name', required: true }, { key: 'category', label: 'Category' },
          { key: 'replacementMonths', label: 'Replace every (months)', type: 'number' }, { key: 'stockQuantity', label: 'In stock', type: 'number' },
          ...(edit && edit.id ? [{ key: 'status', label: 'Status', type: 'select' as const, options: [{ value: 'ACTIVE', label: 'Active' }, { value: 'INACTIVE', label: 'Inactive' }] }] : [])]}
        onSubmit={(v) => toast.run(async () => {
          const body: Record<string, any> = {};
          for (const k of ['code', 'name', 'category', 'replacementMonths', 'stockQuantity', 'status']) if (v[k] !== undefined && v[k] !== null) body[k] = v[k];
          for (const k of ['replacementMonths', 'stockQuantity']) if (body[k] !== undefined) body[k] = Number(body[k]);
          if (edit && edit.id) await put(`/safety/equipment/${edit.id}`, body); else await post('/safety/equipment', body);
          items.reload();
        }, 'Item saved')} />
      <FormDialog open={issue} title="Issue protective equipment" onClose={() => setIssue(false)} initial={{ quantity: 1, issuedOn: today() }}
        fields={[{ key: 'employeeNo', label: 'Employee number', required: true },
          { key: 'equipmentId', label: 'Item', type: 'select', required: true,
            options: (items.data ? items.data.data : []).filter((x: any) => x.status === 'ACTIVE').map((x: any) => ({ value: x.id, label: `${x.name} (${x.stockQuantity} in stock)` })) },
          { key: 'quantity', label: 'Quantity', type: 'number' }, { key: 'size', label: 'Size' }, { key: 'issuedOn', label: 'Issued on', type: 'date' }]}
        onSubmit={(v) => toast.run(async () => {
          const emp = await findEmployee(v.employeeNo);
          await post('/safety/equipment-issues', { employeeId: emp.id, equipmentId: Number(v.equipmentId), quantity: v.quantity ? Number(v.quantity) : undefined, size: v.size, issuedOn: v.issuedOn });
          issues.reload(); items.reload();
        }, 'Equipment issued')} />
      {toast.node}
    </>
  );
}

// ------------------------------------------------------------ safety training coverage
function Coverage() {
  const { data, loading, error } = useLoad(() => get('/safety/training-coverage'), []);
  return (
    <>
      <Loading loading={loading} error={error} />
      {data && <>
        <Grid container spacing={2} sx={{ mb: 2 }}>
          <Grid item xs={6} md={3}><Stat label="Safety training coverage" value={data.coverage === null ? '-' : `${data.coverage}%`} sub={`${data.covered} of ${data.employees} active employees`} /></Grid>
          <Grid item xs={6} md={3}><Stat label="Without valid safety training" value={data.missing.length} /></Grid>
          <Grid item xs={6} md={3}><Stat label="Expiring in 60 days" value={data.expiring.length} /></Grid>
        </Grid>
        <Grid container spacing={2}>
          <Grid item xs={12} lg={6}><Section title="No valid safety certificate">
            <DataTable rows={data.missing} empty="Everyone is covered" columns={[{ key: 'employee', label: 'Employee', render: (r: any) => `${r.lastName}, ${r.firstName} (${r.employeeNo})` },
              { key: 'departmentName', label: 'Department' }]} />
          </Section></Grid>
          <Grid item xs={12} lg={6}><Section title="Safety certificate expiring soon">
            <DataTable rows={data.expiring} empty="Nothing expiring" columns={[{ key: 'employee', label: 'Employee', render: (r: any) => `${r.lastName}, ${r.firstName} (${r.employeeNo})` },
              { key: 'departmentName', label: 'Department' }, { key: 'validUntil', label: 'Valid until' }]} />
          </Section></Grid>
        </Grid>
      </>}
    </>
  );
}

function Overview() {
  const { data } = useLoad(() => get('/safety/report').catch(() => null), []);
  if (!data) return null;
  const rate = (v: number | null) => (v === null || v === undefined ? '-' : String(v));
  return (
    <Grid container spacing={2} sx={{ mb: 2 }}>
      <Grid item xs={6} md={2}><Stat label="Open incidents" value={data.incidents.open} sub={`${data.incidents.total} in the last 12 months`} /></Grid>
      <Grid item xs={6} md={2}><Stat label="Lost-time injuries" value={data.lostTimeInjuries} sub={`${data.lostDays} days lost`} /></Grid>
      <Grid item xs={6} md={2}><Stat label="LTIFR" value={rate(data.rates.ltifr)} sub="per 1,000,000 hours" /></Grid>
      <Grid item xs={6} md={2}><Stat label="TRIR" value={rate(data.rates.trir)} sub="per 200,000 hours" /></Grid>
      <Grid item xs={6} md={2}><Stat label="High or critical risks" value={data.openHazards.HIGH + data.openHazards.CRITICAL} /></Grid>
      <Grid item xs={6} md={2}><Stat label="Overdue actions" value={data.actions.overdue} sub={`${data.actions.awaitingVerification} awaiting verification`} /></Grid>
    </Grid>
  );
}

function Safety() {
  const [tab, setTab] = useState(0);
  return (
    <>
      <Overview />
      <Tabs value={tab} onChange={(_, t) => setTab(t)} sx={{ mb: 2 }} variant="scrollable">
        <Tab label="Incidents" /><Tab label="Hazards" /><Tab label="Inspections" /><Tab label="Corrective actions" />
        <Tab label="Protective equipment" /><Tab label="Training coverage" />
      </Tabs>
      {tab === 0 && <Incidents />}
      {tab === 1 && <Hazards />}
      {tab === 2 && <Inspections />}
      {tab === 3 && <Actions />}
      {tab === 4 && <Equipment />}
      {tab === 5 && <Coverage />}
    </>
  );
}

export default function Page() {
  return <Layout title="Occupational Safety"><Safety /></Layout>;
}
