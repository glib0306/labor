import React, { useState } from 'react';
import { useRouter } from 'next/router';
import { Box, Button, Grid, Tab, Tabs, Typography } from '@mui/material';
import Layout from '../components/Layout';
import { DataTable, FormDialog, Loading, Section, StatusChip, useLoad, useToast } from '../components/ui';
import { get, post, put, fmtMoney } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useOrgOptions, CATEGORIES, PAY_BASIS } from '../lib/options';

function Field({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <Box>
      <Typography variant="caption" color="text.secondary">{label}</Typography>
      <Typography variant="body2">{value === null || value === undefined || value === '' ? '-' : value}</Typography>
    </Box>
  );
}

function Employee() {
  const router = useRouter();
  const id = Number(router.query.id);
  const { can, org } = useAuth();
  const opts = useOrgOptions();
  const toast = useToast();
  const [tab, setTab] = useState(0);
  const [dialog, setDialog] = useState<'' | 'edit' | 'transfer' | 'terminate' | 'contract' | 'skill'>('');
  const { data: e, loading, error, reload } = useLoad(() => (id ? get(`/employees/${id}`) : Promise.resolve(null)), [id]);
  const today = new Date().toISOString().slice(0, 10);
  const separated = e && ['TERMINATED', 'RETIRED'].includes(e.status);

  const act = async (fn: () => Promise<unknown>, msg: string) => {
    const ok = await toast.run(fn, msg);
    if (ok) reload();
    return ok;
  };

  return (
    <>
      <Loading loading={loading} error={error} />
      {e && (
        <>
          <Section title={`${e.firstName} ${e.lastName} (${e.employeeNo})`} action={
            <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
              <StatusChip value={e.status} />
              {can('employee.write') && !separated && <Button size="small" onClick={() => setDialog('edit')}>Edit</Button>}
              {can('employee.write') && !separated && <Button size="small" onClick={() => setDialog('transfer')}>Transfer / promote</Button>}
              {can('employee.write') && <Button size="small" onClick={() => setDialog('contract')}>New contract</Button>}
              {can('employee.write') && <Button size="small" onClick={() => setDialog('skill')}>Set skill</Button>}
              {can('employee.terminate') && !separated && <Button size="small" color="error" onClick={() => setDialog('terminate')}>Terminate / retire</Button>}
            </Box>
          }>
            <Grid container spacing={2}>
              {[
                ['Department', e.assignments[0] && e.assignments[0].departmentName], ['Position', e.assignments[0] && e.assignments[0].positionTitle],
                ['Branch', e.assignments[0] && e.assignments[0].branchName], ['Category', e.employmentCategory.replace(/_/g, ' ').toLowerCase()],
                ['Hire date', e.hireDate], ['Termination date', e.terminationDate], ['Email', e.email], ['Phone', e.phone],
                ['Date of birth', e.dateOfBirth], ['National ID', e.nationalId], ['Address', e.address], ['Record version', e.version],
              ].map(([l, v]) => <Grid item xs={6} md={3} key={l as string}><Field label={l as string} value={v as any} /></Grid>)}
            </Grid>
          </Section>
          <Tabs value={tab} onChange={(_, t) => setTab(t)} sx={{ mb: 1 }}>
            <Tab label="Employment history" /><Tab label="Contracts" /><Tab label="Contacts" /><Tab label="Skills" /><Tab label="Status history" />
          </Tabs>
          <Section>
            {tab === 0 && <DataTable rows={e.assignments} columns={[
              { key: 'effectiveFrom', label: 'From' }, { key: 'effectiveTo', label: 'To', render: (r: any) => r.effectiveTo || 'current' },
              { key: 'reason', label: 'Reason' }, { key: 'departmentName', label: 'Department' }, { key: 'positionTitle', label: 'Position' },
              { key: 'branchName', label: 'Branch' }, { key: 'notes', label: 'Notes' }]} />}
            {tab === 1 && <DataTable rows={e.contracts} columns={[
              { key: 'startDate', label: 'Start' }, { key: 'endDate', label: 'End', render: (r: any) => r.endDate || 'open-ended' },
              { key: 'payBasis', label: 'Pay basis' },
              { key: 'baseRate', label: 'Base rate', align: 'right', render: (r: any) => (r.baseRate === null ? 'restricted' : fmtMoney(r.baseRate, r.currency)) },
              { key: 'hoursPerWeek', label: 'Hours/week', align: 'right' }, { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> }]} />}
            {tab === 2 && <DataTable rows={e.contacts} columns={[
              { key: 'contactType', label: 'Type' }, { key: 'name', label: 'Name' }, { key: 'relationship', label: 'Relationship' },
              { key: 'phone', label: 'Phone' }, { key: 'email', label: 'Email' }]} />}
            {tab === 3 && <DataTable rows={e.skills} columns={[
              { key: 'skillCode', label: 'Skill' }, { key: 'level', label: 'Level (1-5)', align: 'right' }, { key: 'certifiedUntil', label: 'Certified until' }]} />}
            {tab === 4 && <DataTable rows={e.statusHistory} columns={[
              { key: 'effectiveDate', label: 'Effective' }, { key: 'oldStatus', label: 'From' }, { key: 'newStatus', label: 'To' }, { key: 'reason', label: 'Reason' }]} />}
          </Section>

          <FormDialog open={dialog === 'edit'} title="Edit employee" onClose={() => setDialog('')}
            initial={{ firstName: e.firstName, lastName: e.lastName, email: e.email, phone: e.phone, address: e.address, gender: e.gender,
              dateOfBirth: e.dateOfBirth, employmentCategory: e.employmentCategory }}
            fields={[{ key: 'firstName', label: 'First name', required: true }, { key: 'lastName', label: 'Last name', required: true },
              { key: 'email', label: 'Email' }, { key: 'phone', label: 'Phone' }, { key: 'address', label: 'Address' }, { key: 'gender', label: 'Gender' },
              { key: 'dateOfBirth', label: 'Date of birth', type: 'date' },
              { key: 'employmentCategory', label: 'Category', type: 'select', options: CATEGORIES },
              { key: 'nationalId', label: 'New national ID', helper: 'Leave empty to keep the current value' }]}
            onSubmit={(v) => act(() => put(`/employees/${id}`, { ...v, version: e.version }), 'Employee updated')} />
          <FormDialog open={dialog === 'transfer'} title="Transfer or promote" onClose={() => setDialog('')} submitLabel="Apply"
            initial={{ effectiveFrom: today, reason: 'TRANSFER', departmentId: e.departmentId, positionId: e.positionId, branchId: e.branchId }}
            fields={[{ key: 'effectiveFrom', label: 'Effective from', type: 'date', required: true },
              { key: 'reason', label: 'Reason', type: 'select', required: true, options: ['TRANSFER', 'PROMOTION', 'REORGANIZATION'].map((x) => ({ value: x, label: x.toLowerCase() })) },
              { key: 'departmentId', label: 'Department', type: 'select', options: opts.departments },
              { key: 'positionId', label: 'Position', type: 'select', options: opts.positions },
              { key: 'branchId', label: 'Branch', type: 'select', options: opts.branches }, { key: 'notes', label: 'Notes' }]}
            onSubmit={(v) => act(() => post(`/employees/${id}/transfer`, { ...v, departmentId: v.departmentId && Number(v.departmentId),
              positionId: v.positionId && Number(v.positionId), branchId: v.branchId && Number(v.branchId) }), 'Assignment changed')} />
          <FormDialog open={dialog === 'terminate'} title="End employment" onClose={() => setDialog('')} submitLabel="Confirm separation"
            initial={{ effectiveDate: today, type: 'TERMINATED' }}
            fields={[{ key: 'type', label: 'Type', type: 'select', required: true, options: [{ value: 'TERMINATED', label: 'Termination' }, { value: 'RETIRED', label: 'Retirement' }] },
              { key: 'effectiveDate', label: 'Effective date', type: 'date', required: true },
              { key: 'reason', label: 'Reason', required: true, helper: 'Recorded in the employee history and audit log' }]}
            onSubmit={(v) => act(() => post(`/employees/${id}/terminate`, v), 'Employment ended; user account disabled')} />
          <FormDialog open={dialog === 'contract'} title="New contract" onClose={() => setDialog('')}
            initial={{ startDate: today, payBasis: 'MONTHLY', hoursPerWeek: '40' }}
            fields={[{ key: 'startDate', label: 'Start date', type: 'date', required: true }, { key: 'endDate', label: 'End date', type: 'date' },
              { key: 'payBasis', label: 'Pay basis', type: 'select', options: PAY_BASIS, required: true },
              { key: 'baseRate', label: `Base rate (${org ? org.currency : ''})`, required: true }, { key: 'hoursPerWeek', label: 'Hours per week' },
              { key: 'contractNo', label: 'Contract number' }]}
            onSubmit={(v) => act(() => post(`/employees/${id}/contracts`, v), 'Contract added; the previous one was closed')} />
          <FormDialog open={dialog === 'skill'} title="Set skill" onClose={() => setDialog('')} initial={{ level: '3' }}
            fields={[{ key: 'skillCode', label: 'Skill code', required: true, helper: 'e.g. FORKLIFT, WELDING, FIRST_AID' },
              { key: 'level', label: 'Level 1-5', type: 'number', required: true }, { key: 'certifiedUntil', label: 'Certified until', type: 'date' }]}
            onSubmit={(v) => act(() => put(`/employees/${id}/skills`, { ...v, level: Number(v.level) }), 'Skill saved')} />
        </>
      )}
      {toast.node}
    </>
  );
}

export default function Page() {
  return <Layout title="Employee profile"><Employee /></Layout>;
}
