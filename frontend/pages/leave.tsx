import React, { useState } from 'react';
import { Box, Button, MenuItem, Tab, Tabs, TextField } from '@mui/material';
import Layout from '../components/Layout';
import { ConfirmDialog, DataTable, FormDialog, Loading, Section, StatusChip, useLoad, useToast } from '../components/ui';
import { get, post, put, qs } from '../lib/api';
import { useAuth } from '../lib/auth';

const CATS = ['ANNUAL', 'SICK', 'CASUAL', 'EMERGENCY', 'MATERNITY', 'PARENTAL', 'UNPAID', 'OTHER'];

function Requests() {
  const { can, user } = useAuth();
  const toast = useToast();
  const [status, setStatus] = useState('PENDING');
  const [decide, setDecide] = useState<{ row: any; decision: string } | null>(null);
  const [create, setCreate] = useState(false);
  const types = useLoad(() => get('/leave/types'), []);
  const { data, loading, error, reload } = useLoad(() => get(`/leave/requests${qs({ status })}`), [status]);
  return (
    <Section title="Leave requests" action={
      <Box sx={{ display: 'flex', gap: 1 }}>
        <TextField size="small" select label="Status" value={status} onChange={(e) => setStatus(e.target.value)} sx={{ minWidth: 150 }}>
          <MenuItem value="">All</MenuItem>{['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'].map((x) => <MenuItem key={x} value={x}>{x.toLowerCase()}</MenuItem>)}
        </TextField>
        {can('leave.request') && <Button variant="contained" onClick={() => setCreate(true)}>Enter leave</Button>}
      </Box>}>
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={data.data} columns={[
        { key: 'employee', label: 'Employee', render: (r: any) => `${r.lastName}, ${r.firstName} (${r.employeeNo})` },
        { key: 'departmentName', label: 'Department' }, { key: 'leaveTypeName', label: 'Type' },
        { key: 'startDate', label: 'From' }, { key: 'endDate', label: 'To' }, { key: 'days', label: 'Days', align: 'right' },
        { key: 'reason', label: 'Reason' }, { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> },
        { key: 'a', label: '', render: (r: any) => (r.status === 'PENDING' && can('leave.approve') && r.employeeId !== (user && user.employeeId) ? (
          <Box sx={{ display: 'flex', gap: 1 }}>
            <Button size="small" onClick={() => setDecide({ row: r, decision: 'APPROVED' })}>Approve</Button>
            <Button size="small" color="error" onClick={() => setDecide({ row: r, decision: 'REJECTED' })}>Reject</Button>
          </Box>) : null) }]} />}
      <ConfirmDialog open={!!decide} withComment title={decide ? `${decide.decision === 'APPROVED' ? 'Approve' : 'Reject'} leave` : ''}
        text={decide ? `${decide.row.firstName} ${decide.row.lastName}: ${decide.row.leaveTypeName}, ${decide.row.startDate} to ${decide.row.endDate} (${decide.row.days} days)` : ''}
        confirmLabel={decide && decide.decision === 'APPROVED' ? 'Approve' : 'Reject'} onClose={() => setDecide(null)}
        onConfirm={(comment) => toast.run(async () => { await post(`/leave/${decide!.row.id}/approve`, { decision: decide!.decision, comment }); reload(); }, 'Decision recorded')} />
      <FormDialog open={create} title="Enter leave for an employee" onClose={() => setCreate(false)}
        fields={[{ key: 'employeeNo', label: 'Employee number', required: true },
          { key: 'leaveTypeId', label: 'Leave type', type: 'select', required: true, options: (types.data ? types.data.data : []).map((t: any) => ({ value: t.id, label: t.name })) },
          { key: 'startDate', label: 'From', type: 'date', required: true }, { key: 'endDate', label: 'To', type: 'date', required: true },
          { key: 'reason', label: 'Reason' }]}
        onSubmit={(v) => toast.run(async () => {
          const found = await get(`/employees${qs({ q: v.employeeNo, pageSize: 5 })}`);
          const m = found.data.find((x: any) => x.employeeNo.toUpperCase() === String(v.employeeNo).toUpperCase());
          if (!m) throw new Error(`No employee ${v.employeeNo} in your scope`);
          await post('/leave/requests', { employeeId: m.id, leaveTypeId: Number(v.leaveTypeId), startDate: v.startDate, endDate: v.endDate, reason: v.reason });
          reload();
        }, 'Leave request submitted')} />
      {toast.node}
    </Section>
  );
}

function Types() {
  const { can } = useAuth();
  const toast = useToast();
  const [edit, setEdit] = useState<any | null>(null);
  const { data, loading, error, reload } = useLoad(() => get('/leave/types'), []);
  return (
    <Section title="Leave types" action={can('leave.configure') && <Button variant="contained" onClick={() => setEdit({})}>New leave type</Button>}>
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={data.data} onRowClick={can('leave.configure') ? (r) => setEdit(r) : undefined} columns={[
        { key: 'code', label: 'Code' }, { key: 'name', label: 'Name' }, { key: 'category', label: 'Category' },
        { key: 'paid', label: 'Paid', render: (r: any) => (r.paid ? 'Yes' : 'No') }, { key: 'annualEntitlement', label: 'Days per year', align: 'right' },
        { key: 'requiresApproval', label: 'Needs approval', render: (r: any) => (r.requiresApproval ? 'Yes' : 'No') }]} />}
      <FormDialog open={!!edit} title={edit && edit.id ? 'Edit leave type' : 'New leave type'} onClose={() => setEdit(null)}
        initial={edit ? { code: edit.code, name: edit.name, category: edit.category || 'ANNUAL', paid: edit.paid === 0 ? 'false' : 'true',
          annualEntitlement: edit.annualEntitlement, requiresApproval: edit.requiresApproval === 0 ? 'false' : 'true' } : {}}
        fields={[{ key: 'code', label: 'Code', required: true }, { key: 'name', label: 'Name', required: true },
          { key: 'category', label: 'Category', type: 'select', required: true, options: CATS.map((c) => ({ value: c, label: c.toLowerCase() })) },
          { key: 'annualEntitlement', label: 'Days per year', required: true, helper: '0 = no balance tracking' },
          { key: 'paid', label: 'Paid', type: 'select', options: [{ value: 'true', label: 'Yes' }, { value: 'false', label: 'No' }] },
          { key: 'requiresApproval', label: 'Needs approval', type: 'select', options: [{ value: 'true', label: 'Yes' }, { value: 'false', label: 'No' }] }]}
        onSubmit={(v) => toast.run(async () => { if (edit && edit.id) await put(`/leave/types/${edit.id}`, v); else await post('/leave/types', v); reload(); }, 'Leave type saved')} />
      {toast.node}
    </Section>
  );
}

function Leave() {
  const [tab, setTab] = useState(0);
  return (
    <>
      <Tabs value={tab} onChange={(_, t) => setTab(t)} sx={{ mb: 2 }}><Tab label="Requests" /><Tab label="Leave types" /></Tabs>
      {tab === 0 ? <Requests /> : <Types />}
    </>
  );
}

export default function Page() {
  return <Layout title="Leave Management"><Leave /></Layout>;
}
