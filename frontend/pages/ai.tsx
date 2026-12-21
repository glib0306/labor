import React, { useState } from 'react';
import { Alert, Box, Button, Grid, MenuItem, TextField, Typography } from '@mui/material';
import Layout from '../components/Layout';
import LineChart from '../components/LineChart';
import { ConfirmDialog, DataTable, Loading, Section, StatusChip, useLoad, useToast } from '../components/ui';
import { get, post, today, addDays, fmtDateTime } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useOrgOptions } from '../lib/options';

function Explain({ out }: { out: any }) {
  return (
    <Box sx={{ mt: 1.5, p: 1.5, bgcolor: 'action.hover', borderRadius: 1 }}>
      <Typography variant="caption" color="text.secondary" display="block">Model {out.model} v{out.version}: {out.method}</Typography>
      <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
        {out.explanation.map((e: string) => <li key={e}><Typography variant="body2">{e}</Typography></li>)}
      </ul>
    </Box>
  );
}

function ReviewBar({ predictionId, onDone, extra }: { predictionId: number; onDone: () => void; extra?: React.ReactNode }) {
  const { can } = useAuth();
  const toast = useToast();
  const [d, setD] = useState<'' | 'ACCEPTED' | 'REJECTED'>('');
  const [state, setState] = useState('PENDING_REVIEW');
  return (
    <Box sx={{ display: 'flex', gap: 1, alignItems: 'center', mt: 1.5 }}>
      <StatusChip value={state} />
      {state === 'PENDING_REVIEW' && can('ai.review') && <>
        <Button size="small" onClick={() => setD('ACCEPTED')}>Accept</Button>
        <Button size="small" color="error" onClick={() => setD('REJECTED')}>Reject</Button>
      </>}
      {state === 'ACCEPTED' && extra}
      <ConfirmDialog open={!!d} withComment title={d === 'ACCEPTED' ? 'Accept AI output' : 'Reject AI output'}
        text="Your decision and comment are stored with the model version for evaluation and audit." onClose={() => setD('')}
        onConfirm={(comments) => toast.run(async () => { await post('/ai/feedback', { predictionId, decision: d, comments }); setState(d); onDone(); }, 'Review recorded')} />
      {toast.node}
    </Box>
  );
}

function Forecast({ kind }: { kind: 'staffing' | 'absenteeism' }) {
  const opts = useOrgOptions();
  const toast = useToast();
  const [dept, setDept] = useState('');
  const [horizon, setHorizon] = useState('14');
  const [out, setOut] = useState<any>(null);
  const run = () => toast.run(async () => {
    setOut(await post(`/ai/forecast/${kind}`, { horizon: Number(horizon), departmentId: dept ? Number(dept) : undefined }));
  });
  const pct = kind === 'absenteeism';
  const data = out ? [
    ...out.history.slice(-45).map((h: any) => ({ date: h.date, actual: h.value })),
    ...out.result.forecast.map((f: any) => ({ date: f.date, forecast: f.value, low: f.low, high: f.high })),
  ] : [];
  return (
    <Section title={kind === 'staffing' ? 'Staffing forecast (headcount present per day)' : 'Absenteeism forecast (share of scheduled staff absent)'} action={
      <Box sx={{ display: 'flex', gap: 1 }}>
        <TextField size="small" select label="Department" value={dept} onChange={(e) => setDept(e.target.value)} sx={{ minWidth: 160 }}>
          <MenuItem value="">Whole organization</MenuItem>{opts.departments.map((d: any) => <MenuItem key={d.value} value={d.value}>{d.label}</MenuItem>)}
        </TextField>
        <TextField size="small" select label="Days ahead" value={horizon} onChange={(e) => setHorizon(e.target.value)} sx={{ width: 110 }}>
          {['7', '14', '30'].map((h) => <MenuItem key={h} value={h}>{h}</MenuItem>)}
        </TextField>
        <Button variant="contained" onClick={run}>Run forecast</Button>
      </Box>}>
      {!out && <Typography variant="body2" color="text.secondary">Uses the last 90 days of processed attendance. Runs on this server; no data leaves the network.</Typography>}
      {out && <>
        <LineChart data={data} xKey="date" yMin={0} yFormat={pct ? (v) => `${(v * 100).toFixed(1)}%` : undefined}
          series={[{ key: 'actual', label: 'Actual' }, { key: 'forecast', label: 'Forecast', dashed: true }]} band={{ low: 'low', high: 'high', label: '80% range' }} />
        <Explain out={out} />
        <ReviewBar predictionId={out.predictionId} onDone={() => undefined} />
      </>}
      {toast.node}
    </Section>
  );
}

function Anomalies() {
  const toast = useToast();
  const [out, setOut] = useState<any>(null);
  return (
    <Section title="Unusual attendance patterns (last 30 days)" action={<Button variant="contained" onClick={() => toast.run(async () => setOut(await post('/ai/anomalies/attendance', {})))}>Analyse</Button>}>
      <Alert severity="info" sx={{ mb: 1.5 }}>A flag asks a supervisor to look and talk with the employee. It is not evidence of misconduct and must not be used alone for any decision.</Alert>
      {out && <>
        <DataTable rows={out.result.flagged} empty="No unusual patterns found" columns={[
          { key: 'employeeNo', label: 'No.' }, { key: 'name', label: 'Employee' }, { key: 'score', label: 'Score', align: 'right' },
          { key: 'reasons', label: 'Why flagged', render: (r: any) => r.reasons.join('; ') }]} />
        <Explain out={out} />
        <ReviewBar predictionId={out.predictionId} onDone={() => undefined} />
      </>}
      {toast.node}
    </Section>
  );
}

function ScheduleOptimizer() {
  const { can } = useAuth();
  const opts = useOrgOptions();
  const toast = useToast();
  const shifts = useLoad(() => get('/shifts?pageSize=200'), []);
  const [dept, setDept] = useState('');
  const [shift, setShift] = useState('');
  const [count, setCount] = useState('5');
  const [from, setFrom] = useState(addDays(today(), 7));
  const [out, setOut] = useState<any>(null);
  const to = addDays(from, 6);
  const shiftName = (id: number) => { const s = (shifts.data ? shifts.data.data : []).find((x: any) => x.id === id); return s ? s.code : id; };
  return (
    <Section title="Schedule optimizer (proposal only)">
      <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', mb: 1.5 }}>
        <TextField size="small" select label="Department" value={dept} onChange={(e) => setDept(e.target.value)} sx={{ minWidth: 160 }}>
          {opts.departments.map((d: any) => <MenuItem key={d.value} value={d.value}>{d.label}</MenuItem>)}
        </TextField>
        <TextField size="small" select label="Shift" value={shift} onChange={(e) => setShift(e.target.value)} sx={{ minWidth: 160 }}>
          {(shifts.data ? shifts.data.data : []).map((s: any) => <MenuItem key={s.id} value={s.id}>{s.name}</MenuItem>)}
        </TextField>
        <TextField size="small" label="People per weekday" value={count} onChange={(e) => setCount(e.target.value)} sx={{ width: 150 }} />
        <TextField size="small" type="date" label="Week starting" InputLabelProps={{ shrink: true }} value={from} onChange={(e) => setFrom(e.target.value)} />
        <Button variant="contained" disabled={!dept || !shift} onClick={() => toast.run(async () => setOut(await post('/ai/optimize/schedule', {
          from, to, departmentId: Number(dept), requirements: [{ shiftTemplateId: Number(shift), count: Number(count), weekdays: [1, 2, 3, 4, 5] }] })))}>Propose roster</Button>
      </Box>
      {out && <>
        {out.result.unmet.length > 0 && <Alert severity="warning" sx={{ mb: 1 }}>Unfilled: {out.result.unmet.map((u: any) => `${u.date} ${shiftName(u.shiftId)} x${u.missing}`).join(', ')}</Alert>}
        <Box sx={{ maxHeight: 320, overflow: 'auto' }}>
          <DataTable rows={out.result.assignments} columns={[{ key: 'date', label: 'Date' }, { key: 'employeeId', label: 'Employee id', align: 'right' },
            { key: 'shiftId', label: 'Shift', render: (r: any) => shiftName(r.shiftId) }]} />
        </Box>
        <Explain out={out} />
        <ReviewBar predictionId={out.predictionId} onDone={() => undefined} extra={can('schedule.manage') && (
          <Button size="small" variant="contained" onClick={() => toast.run(async () => {
            const r = await post(`/ai/predictions/${out.predictionId}/apply-schedule`);
            toast.show(`${r.created} planned shifts created${r.skipped ? `, ${r.skipped} skipped (already assigned)` : ''}. Review them in Scheduling.`, 'success');
          })}>Create planned shifts</Button>)} />
      </>}
      {toast.node}
    </Section>
  );
}

function History() {
  const { data, loading, error } = useLoad(() => get('/ai/predictions'), []);
  const models = useLoad(() => get('/ai/models'), []);
  return (
    <Grid container spacing={2}>
      <Grid item xs={12} lg={5}>
        <Section title="Model registry">
          {models.data && !models.data.engineOnline && <Alert severity="error" sx={{ mb: 1 }}>The local AI engine is not running.</Alert>}
          {models.data && <DataTable rows={models.data.data} columns={[{ key: 'name', label: 'Model' }, { key: 'currentVersion', label: 'Version' },
            { key: 'predictions', label: 'Runs', align: 'right' }, { key: 'accepted', label: 'Accepted', align: 'right' }, { key: 'rejected', label: 'Rejected', align: 'right' }]} />}
        </Section>
      </Grid>
      <Grid item xs={12} lg={7}>
        <Section title="Recent AI outputs">
          <Loading loading={loading} error={error} />
          {data && <DataTable rows={data.data.slice(0, 20)} columns={[{ key: 'id', label: 'Id' }, { key: 'modelCode', label: 'Model' }, { key: 'modelVersion', label: 'Version' },
            { key: 'createdAt', label: 'When', render: (r: any) => fmtDateTime(r.createdAt) }, { key: 'createdByName', label: 'By' },
            { key: 'reviewStatus', label: 'Review', render: (r: any) => <StatusChip value={r.reviewStatus} /> }]} />}
        </Section>
      </Grid>
    </Grid>
  );
}

export default function Page() {
  return (
    <Layout title="AI Intelligence">
      <Alert severity="info" sx={{ mb: 2 }}>
        AI here forecasts, flags and proposes. It never hires, rejects, disciplines, promotes, changes pay or ends employment. Every output is stored with its model version and waits for human review.
      </Alert>
      <Forecast kind="staffing" />
      <Forecast kind="absenteeism" />
      <Anomalies />
      <ScheduleOptimizer />
      <History />
    </Layout>
  );
}
