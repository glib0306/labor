import React, { useState } from 'react';
import { useRouter } from 'next/router';
import { Alert, Box, Button, Grid, MenuItem, Pagination, Tab, Tabs, TextField, Typography } from '@mui/material';
import Layout from '../components/Layout';
import { ConfirmDialog, DataTable, FormDialog, Loading, Section, Stat, StatusChip, useLoad, useToast, ExportButton, exportRows } from '../components/ui';
import { get, post, qs, today, addDays, fmtDateTime, fmtHours } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useOrgOptions } from '../lib/options';

const EVENT_TYPES = ['IN', 'OUT', 'BREAK_START', 'BREAK_END'].map((t) => ({ value: t, label: t.replace('_', ' ').toLowerCase() }));

function Records() {
  const { can } = useAuth();
  const opts = useOrgOptions();
  const toast = useToast();
  const [date, setDate] = useState(addDays(today(), -1));
  const [dept, setDept] = useState('');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const [manual, setManual] = useState(false);
  const records = useLoad(() => get(`/attendance${qs({ from: date, departmentId: dept, status, page, pageSize: 50 })}`), [date, dept, status, page]);
  const summary = useLoad(() => get(`/attendance/summary${qs({ from: date })}`), [date]);
  const s = summary.data;
  const cols = [
    { key: 'employeeNo', label: 'No.' }, { key: 'name', label: 'Employee', render: (r: any) => `${r.lastName}, ${r.firstName}` },
    { key: 'departmentName', label: 'Department' }, { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> },
    { key: 'firstIn', label: 'In', render: (r: any) => (r.firstIn ? r.firstIn.slice(11, 16) : '') },
    { key: 'lastOut', label: 'Out', render: (r: any) => (r.lastOut ? r.lastOut.slice(11, 16) : '') },
    { key: 'workedMinutes', label: 'Worked', align: 'right' as const, render: (r: any) => fmtHours(r.workedMinutes) },
    { key: 'lateMinutes', label: 'Late (min)', align: 'right' as const },
    { key: 'earlyLeaveMinutes', label: 'Early (min)', align: 'right' as const },
    { key: 'overtimeMinutes', label: 'Overtime', align: 'right' as const, render: (r: any) => (r.overtimeMinutes ? fmtHours(r.overtimeMinutes) : '') },
    { key: 'flags', label: 'Flags', render: (r: any) => <Typography variant="caption" color="text.secondary">{(r.flags || '').replace(/,/g, ', ').toLowerCase()}</Typography> },
  ];
  return (
    <>
      <Section>
        <Box sx={{ display: 'flex', gap: 1.5, flexWrap: 'wrap', alignItems: 'center' }}>
          <TextField size="small" type="date" label="Work date" InputLabelProps={{ shrink: true }} value={date} onChange={(e) => { setPage(1); setDate(e.target.value); }} />
          <TextField size="small" select label="Department" value={dept} onChange={(e) => { setPage(1); setDept(e.target.value); }} sx={{ minWidth: 180 }}>
            <MenuItem value="">All departments</MenuItem>
            {opts.departments.map((d: any) => <MenuItem key={d.value} value={d.value}>{d.label}</MenuItem>)}
          </TextField>
          <TextField size="small" select label="Status" value={status} onChange={(e) => { setPage(1); setStatus(e.target.value); }} sx={{ minWidth: 150 }}>
            <MenuItem value="">Any</MenuItem>
            {['PRESENT', 'ABSENT', 'INCOMPLETE', 'ON_LEAVE', 'HOLIDAY', 'OFF'].map((x) => <MenuItem key={x} value={x}>{x.replace('_', ' ').toLowerCase()}</MenuItem>)}
          </TextField>
          <Box sx={{ flexGrow: 1 }} />
          {records.data && can('report.export') && <ExportButton onExport={(f) => exportRows(f, `attendance-${date}.csv`, records.data.data, cols.filter((c) => !['name', 'status', 'flags'].includes(c.key))
            .concat([{ key: 'firstName', label: 'First name' }, { key: 'lastName', label: 'Last name' }, { key: 'status', label: 'Status' }, { key: 'flags', label: 'Flags' }]) as any)} />}
          {can('attendance.record') && <Button variant="outlined" onClick={() => setManual(true)}>Record event</Button>}
          {can('attendance.process') && (
            <Button variant="contained" onClick={() => toast.run(async () => {
              const r = await post('/attendance/process', { from: date, to: date });
              records.reload(); summary.reload();
              toast.show(`Processed ${r.records} employee-days for ${date}`, 'success');
            })}>Process this day</Button>
          )}
        </Box>
      </Section>
      {s && (
        <Grid container spacing={2} sx={{ mb: 2 }}>
          <Grid item xs={6} md={2}><Stat label="Present" value={s.status.PRESENT || 0} /></Grid>
          <Grid item xs={6} md={2}><Stat label="Absent" value={s.status.ABSENT || 0} /></Grid>
          <Grid item xs={6} md={2}><Stat label="Incomplete" value={s.status.INCOMPLETE || 0} sub="Missing clock-in or out" /></Grid>
          <Grid item xs={6} md={2}><Stat label="On leave" value={s.status.ON_LEAVE || 0} /></Grid>
          <Grid item xs={6} md={2}><Stat label="Late arrivals" value={s.lateCount} /></Grid>
          <Grid item xs={6} md={2}><Stat label="Overtime" value={`${s.overtimeHours.toFixed(1)} h`} /></Grid>
        </Grid>
      )}
      <Section title="Daily records">
        <Loading loading={records.loading} error={records.error} />
        {records.data && records.data.total === 0 && <Alert severity="info">No processed records for this date. Use &quot;Process this day&quot; after events are collected.</Alert>}
        {records.data && records.data.total > 0 && (
          <>
            <DataTable rows={records.data.data} columns={cols} />
            {records.data.total > records.data.pageSize && <Pagination sx={{ mt: 2 }} count={Math.ceil(records.data.total / records.data.pageSize)} page={page} onChange={(_, p) => setPage(p)} />}
          </>
        )}
      </Section>
      <FormDialog open={manual} title="Record attendance event" onClose={() => setManual(false)}
        initial={{ eventType: 'IN', eventTime: `${date}T08:00` }}
        fields={[{ key: 'employeeNo', label: 'Employee number', required: true }, { key: 'eventType', label: 'Event', type: 'select', options: EVENT_TYPES, required: true },
          { key: 'eventTime', label: 'Time (UTC)', type: 'datetime-local', required: true }]}
        onSubmit={(v) => toast.run(async () => {
          const r = await post('/attendance/events', { ...v, source: 'MANUAL' });
          toast.show(r.duplicate ? 'That event was already recorded' : 'Event recorded. Process the day to update the record.', r.duplicate ? 'info' : 'success');
        })} />
      {toast.node}
    </>
  );
}

function Corrections() {
  const { can, user } = useAuth();
  const toast = useToast();
  const [status, setStatus] = useState('PENDING');
  const [decide, setDecide] = useState<{ row: any; decision: string } | null>(null);
  const { data, loading, error, reload } = useLoad(() => get(`/attendance/corrections${qs({ status })}`), [status]);
  return (
    <Section title="Attendance corrections" action={
      <TextField size="small" select label="Status" value={status} onChange={(e) => setStatus(e.target.value)} sx={{ minWidth: 150 }}>
        <MenuItem value="">All</MenuItem>{['PENDING', 'APPROVED', 'REJECTED'].map((x) => <MenuItem key={x} value={x}>{x.toLowerCase()}</MenuItem>)}
      </TextField>}>
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={data.data} columns={[
        { key: 'employee', label: 'Employee', render: (r: any) => `${r.lastName}, ${r.firstName} (${r.employeeNo})` },
        { key: 'workDate', label: 'Work date' }, { key: 'eventType', label: 'Event' },
        { key: 'eventTime', label: 'Corrected time', render: (r: any) => fmtDateTime(r.eventTime) }, { key: 'reason', label: 'Reason' },
        { key: 'requestedByName', label: 'Requested by' }, { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> },
        { key: 'actions', label: '', render: (r: any) => (r.status === 'PENDING' && can('attendance.correct.approve') && r.requestedBy !== (user && user.id) ? (
          <Box sx={{ display: 'flex', gap: 1 }}>
            <Button size="small" onClick={() => setDecide({ row: r, decision: 'APPROVED' })}>Approve</Button>
            <Button size="small" color="error" onClick={() => setDecide({ row: r, decision: 'REJECTED' })}>Reject</Button>
          </Box>) : null) },
      ]} />}
      <ConfirmDialog open={!!decide} withComment title={decide ? `${decide.decision === 'APPROVED' ? 'Approve' : 'Reject'} correction` : ''}
        text={decide ? `${decide.row.eventType} at ${fmtDateTime(decide.row.eventTime)} for ${decide.row.firstName} ${decide.row.lastName}. Approval adds the event and reprocesses that day.` : ''}
        confirmLabel={decide && decide.decision === 'APPROVED' ? 'Approve' : 'Reject'} onClose={() => setDecide(null)}
        onConfirm={(comment) => toast.run(async () => { await post(`/attendance/${decide!.row.id}/approve`, { decision: decide!.decision, comment }); reload(); }, 'Decision recorded')} />
      {toast.node}
    </Section>
  );
}

function Devices() {
  const { can } = useAuth();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const { data, loading, error, reload } = useLoad(() => get('/attendance/devices'), []);
  return (
    <Section title="Attendance devices" action={can('device.manage') && <Button variant="contained" onClick={() => setOpen(true)}>Register device</Button>}>
      {secret && <Alert severity="warning" sx={{ mb: 2 }} onClose={() => setSecret(null)}>
        Device secret (shown once, store it in the device configuration): <code>{secret}</code></Alert>}
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={data.data} columns={[
        { key: 'deviceCode', label: 'Code' }, { key: 'name', label: 'Name' }, { key: 'deviceType', label: 'Type' }, { key: 'protocol', label: 'Protocol' },
        { key: 'location', label: 'Location' }, { key: 'lastSeenAt', label: 'Last seen', render: (r: any) => fmtDateTime(r.lastSeenAt) },
        { key: 'lastSequence', label: 'Last sequence', align: 'right' }, { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> },
        { key: 'a', label: '', render: (r: any) => (r.status === 'ACTIVE' && can('device.manage') ? (
          <Button size="small" color="error" onClick={() => toast.run(async () => { await post(`/attendance/devices/${r.id}/revoke`); reload(); }, 'Device revoked')}>Revoke</Button>) : null) },
      ]} />}
      <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1 }}>
        Devices post events to /api/v1/device/events (or /device/events/batch after working offline) with X-Device-Code and X-Device-Secret headers.
      </Typography>
      <FormDialog open={open} title="Register device" onClose={() => setOpen(false)} initial={{ deviceType: 'RFID', protocol: 'HTTP' }}
        fields={[{ key: 'deviceCode', label: 'Device code', required: true }, { key: 'name', label: 'Name', required: true },
          { key: 'deviceType', label: 'Type', type: 'select', required: true, options: ['RFID', 'QR', 'FINGERPRINT', 'FACE', 'WEB', 'MOBILE', 'OTHER'].map((x) => ({ value: x, label: x })) },
          { key: 'protocol', label: 'Protocol', type: 'select', options: ['HTTP', 'TCP', 'USB_SERIAL', 'SDK'].map((x) => ({ value: x, label: x })) },
          { key: 'location', label: 'Location' }]}
        onSubmit={(v) => toast.run(async () => { const r = await post('/attendance/devices', v); setSecret(r.deviceSecret); reload(); })} />
      {toast.node}
    </Section>
  );
}

function Attendance() {
  const router = useRouter();
  const { can } = useAuth();
  const tabs = ['records', 'corrections', 'devices'];
  const tab = Math.max(0, tabs.indexOf(String(router.query.tab || 'records')));
  return (
    <>
      <Tabs value={tab} onChange={(_, t) => router.replace({ pathname: '/attendance', query: { tab: tabs[t] } }, undefined, { shallow: true })} sx={{ mb: 2 }}>
        <Tab label="Daily records" disabled={!can('attendance.read')} /><Tab label="Corrections" /><Tab label="Devices" />
      </Tabs>
      {tab === 0 && can('attendance.read') && <Records />}
      {tab === 1 && <Corrections />}
      {tab === 2 && <Devices />}
    </>
  );
}

export default function Page() {
  return <Layout title="Attendance"><Attendance /></Layout>;
}
