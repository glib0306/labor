import React, { useState } from 'react';
import { useRouter } from 'next/router';
import { Alert, Box, Button, Chip, MenuItem, Tab, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Tabs, TextField, Typography } from '@mui/material';
import Layout from '../components/Layout';
import { ConfirmDialog, DataTable, FormDialog, Loading, Section, StatusChip, useLoad, useToast } from '../components/ui';
import { get, post, qs, today, addDays } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useOrgOptions } from '../lib/options';

function monday(d: string) {
  const wd = new Date(`${d}T00:00:00Z`).getUTCDay();
  return addDays(d, wd === 0 ? -6 : 1 - wd);
}
const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function Roster() {
  const { can } = useAuth();
  const opts = useOrgOptions();
  const toast = useToast();
  const [from, setFrom] = useState(monday(today()));
  const [dept, setDept] = useState('');
  const [assign, setAssign] = useState(false);
  const to = addDays(from, 6);
  const roster = useLoad(() => get(`/rosters${qs({ from, to, departmentId: dept })}`), [from, dept]);
  const shifts = useLoad(() => get('/shifts?pageSize=200'), []);
  const staffing = useLoad(() => get(`/rosters/staffing-check${qs({ from, to })}`), [from]);
  const r = roster.data;
  return (
    <>
      <Section>
        <Box sx={{ display: 'flex', gap: 1.5, alignItems: 'center', flexWrap: 'wrap' }}>
          <Button onClick={() => setFrom(addDays(from, -7))}>Previous week</Button>
          <Typography variant="body2" sx={{ fontWeight: 600 }}>{from} to {to}</Typography>
          <Button onClick={() => setFrom(addDays(from, 7))}>Next week</Button>
          <TextField size="small" select label="Department" value={dept} onChange={(e) => setDept(e.target.value)} sx={{ minWidth: 180 }}>
            <MenuItem value="">All departments</MenuItem>
            {opts.departments.map((d: any) => <MenuItem key={d.value} value={d.value}>{d.label}</MenuItem>)}
          </TextField>
          <Box sx={{ flexGrow: 1 }} />
          {can('schedule.approve') && <Button variant="outlined" onClick={() => toast.run(async () => {
            const x = await post('/shift-assignments/approve', { from, to, departmentId: dept ? Number(dept) : undefined });
            roster.reload();
            toast.show(`${x.approved} planned shifts approved`, 'success');
          })}>Approve week</Button>}
          {can('schedule.manage') && <Button variant="contained" onClick={() => setAssign(true)}>Assign shifts</Button>}
        </Box>
      </Section>
      {staffing.data && staffing.data.data.length > 0 && (
        <Alert severity="warning" sx={{ mb: 2 }}>
          Below minimum staffing: {staffing.data.data.slice(0, 6).map((s: any) => `${s.department} ${s.date} (${s.assigned}/${s.required})`).join(', ')}
          {staffing.data.data.length > 6 ? ` and ${staffing.data.data.length - 6} more` : ''}
        </Alert>
      )}
      <Section title="Roster">
        <Loading loading={roster.loading} error={roster.error} />
        {r && (
          <TableContainer sx={{ maxHeight: 600 }}>
            <Table size="small" stickyHeader>
              <TableHead>
                <TableRow>
                  <TableCell sx={{ fontWeight: 600 }}>Employee</TableCell>
                  {r.dates.map((d: string) => <TableCell key={d} align="center" sx={{ fontWeight: 600 }}>{WD[new Date(`${d}T00:00:00Z`).getUTCDay()]} {d.slice(5)}</TableCell>)}
                </TableRow>
              </TableHead>
              <TableBody>
                {r.employees.map((e: any) => (
                  <TableRow key={e.id} hover>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>{e.lastName}, {e.firstName}<Typography variant="caption" color="text.secondary" display="block">{e.departmentName}</Typography></TableCell>
                    {r.dates.map((d: string) => {
                      const a = r.assignments.find((x: any) => x.employeeId === e.id && x.workDate === d);
                      const l = r.leaves.find((x: any) => x.employeeId === e.id && x.startDate <= d && x.endDate >= d);
                      return (
                        <TableCell key={d} align="center">
                          {l ? <Chip size="small" label={`Leave ${l.code}`} variant="outlined" />
                            : a ? <Chip size="small" label={a.code} title={`${a.name} ${a.startTime.slice(0, 5)}-${a.endTime.slice(0, 5)} (${a.status.toLowerCase()}${a.source === 'AI' ? ', AI proposal' : ''})`}
                              variant={a.status === 'APPROVED' ? 'filled' : 'outlined'} color={a.status === 'APPROVED' ? 'primary' : 'default'} />
                              : <Typography variant="caption" color="text.secondary">-</Typography>}
                        </TableCell>
                      );
                    })}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1 }}>Filled chips are approved shifts; outlined chips are planned.</Typography>
      </Section>
      <FormDialog open={assign} title="Assign shifts" onClose={() => setAssign(false)} submitLabel="Assign"
        initial={{ from, to, weekdays: '1,2,3,4,5' }}
        fields={[
          { key: 'shiftTemplateId', label: 'Shift', type: 'select', required: true, options: (shifts.data ? shifts.data.data : []).filter((s: any) => s.status === 'ACTIVE')
            .map((s: any) => ({ value: s.id, label: `${s.name} (${s.startTime.slice(0, 5)}-${s.endTime.slice(0, 5)})` })) },
          { key: 'employeeNos', label: 'Employee numbers', required: true, helper: 'Comma-separated, e.g. DM000001, DM000002' },
          { key: 'from', label: 'From', type: 'date', required: true }, { key: 'to', label: 'To', type: 'date', required: true },
          { key: 'weekdays', label: 'Weekdays', helper: '0=Sun ... 6=Sat, comma-separated' },
          { key: 'replace', label: 'Replace existing', type: 'select', options: [{ value: 'false', label: 'No' }, { value: 'true', label: 'Yes' }] },
        ]}
        onSubmit={(v) => toast.run(async () => {
          const nos = String(v.employeeNos).split(/[\s,]+/).filter(Boolean);
          const ids: number[] = [];
          for (const no of nos) {
            const found = await get(`/employees${qs({ q: no, pageSize: 5 })}`);
            const m = found.data.find((x: any) => x.employeeNo.toUpperCase() === no.toUpperCase());
            if (!m) throw new Error(`No employee ${no} in your scope`);
            ids.push(m.id);
          }
          const res = await post('/shift-assignments', { shiftTemplateId: Number(v.shiftTemplateId), employeeIds: ids, from: v.from, to: v.to,
            weekdays: String(v.weekdays || '0,1,2,3,4,5,6').split(',').map(Number), replace: v.replace === 'true' });
          roster.reload(); staffing.reload();
          toast.show(`${res.assigned} shifts assigned`, 'success');
        })} />
      {toast.node}
    </>
  );
}

function ShiftTemplates() {
  const { can } = useAuth();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const { data, loading, error, reload } = useLoad(() => get('/shifts?pageSize=200'), []);
  return (
    <Section title="Shift templates" action={can('schedule.manage') && <Button variant="contained" onClick={() => setOpen(true)}>New shift</Button>}>
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={data.data} columns={[
        { key: 'code', label: 'Code' }, { key: 'name', label: 'Name' }, { key: 'shiftType', label: 'Type' },
        { key: 'hours', label: 'Hours', render: (r: any) => `${r.startTime.slice(0, 5)}-${r.endTime.slice(0, 5)}${r.endTime <= r.startTime ? ' (+1 day)' : ''}` },
        { key: 'breakMinutes', label: 'Break (min)', align: 'right' }, { key: 'graceMinutes', label: 'Grace (min)', align: 'right' },
        { key: 'requiredSkill', label: 'Required skill' }, { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> }]} />}
      <FormDialog open={open} title="New shift template" onClose={() => setOpen(false)} initial={{ shiftType: 'DAY', breakMinutes: '60', graceMinutes: '5' }}
        fields={[{ key: 'code', label: 'Code', required: true }, { key: 'name', label: 'Name', required: true },
          { key: 'shiftType', label: 'Type', type: 'select', required: true, options: ['DAY', 'NIGHT', 'ROTATING', 'FLEXIBLE'].map((x) => ({ value: x, label: x.toLowerCase() })) },
          { key: 'startTime', label: 'Start', type: 'time', required: true }, { key: 'endTime', label: 'End', type: 'time', required: true },
          { key: 'breakMinutes', label: 'Break minutes', type: 'number' }, { key: 'graceMinutes', label: 'Grace minutes', type: 'number' },
          { key: 'requiredSkill', label: 'Required skill code' }]}
        onSubmit={(v) => toast.run(async () => { await post('/shifts', { ...v, breakMinutes: Number(v.breakMinutes || 0), graceMinutes: Number(v.graceMinutes || 0) }); reload(); }, 'Shift created')} />
      {toast.node}
    </Section>
  );
}

function Overtime() {
  const { can, user } = useAuth();
  const toast = useToast();
  const [decide, setDecide] = useState<{ row: any; decision: string } | null>(null);
  const { data, loading, error, reload } = useLoad(() => get('/overtime-requests'), []);
  return (
    <Section title="Overtime requests">
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={data.data} columns={[
        { key: 'employee', label: 'Employee', render: (r: any) => `${r.lastName}, ${r.firstName}` }, { key: 'workDate', label: 'Date' },
        { key: 'plannedMinutes', label: 'Planned (min)', align: 'right' }, { key: 'reason', label: 'Reason' },
        { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> },
        { key: 'a', label: '', render: (r: any) => (r.status === 'PENDING' && can('overtime.approve') && r.requestedBy !== (user && user.id) ? (
          <Box sx={{ display: 'flex', gap: 1 }}>
            <Button size="small" onClick={() => setDecide({ row: r, decision: 'APPROVED' })}>Approve</Button>
            <Button size="small" color="error" onClick={() => setDecide({ row: r, decision: 'REJECTED' })}>Reject</Button>
          </Box>) : null) }]} />}
      <ConfirmDialog open={!!decide} withComment title="Overtime decision" text={decide ? `${decide.decision.toLowerCase()} ${decide.row.plannedMinutes} minutes on ${decide.row.workDate}?` : ''}
        onClose={() => setDecide(null)} onConfirm={(comment) => toast.run(async () => { await post(`/overtime-requests/${decide!.row.id}/decide`, { decision: decide!.decision, comment }); reload(); }, 'Decision recorded')} />
      {toast.node}
    </Section>
  );
}

function Scheduling() {
  const router = useRouter();
  const tabs = ['roster', 'shifts', 'overtime'];
  const tab = Math.max(0, tabs.indexOf(String(router.query.tab || 'roster')));
  return (
    <>
      <Tabs value={tab} onChange={(_, t) => router.replace({ pathname: '/scheduling', query: { tab: tabs[t] } }, undefined, { shallow: true })} sx={{ mb: 2 }}>
        <Tab label="Roster" /><Tab label="Shift templates" /><Tab label="Overtime" />
      </Tabs>
      {tab === 0 && <Roster />}
      {tab === 1 && <ShiftTemplates />}
      {tab === 2 && <Overtime />}
    </>
  );
}

export default function Page() {
  return <Layout title="Workforce Scheduling"><Scheduling /></Layout>;
}
