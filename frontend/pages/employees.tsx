import React, { useState } from 'react';
import { useRouter } from 'next/router';
import { Box, Button, MenuItem, Pagination, TextField, Typography } from '@mui/material';
import AddIcon from '@mui/icons-material/PersonAdd';
import Layout from '../components/Layout';
import { DataTable, FormDialog, Loading, Section, StatusChip, useLoad, useToast, ExportButton, exportRows } from '../components/ui';
import { get, post, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useOrgOptions, CATEGORIES, PAY_BASIS } from '../lib/options';

function Employees() {
  const router = useRouter();
  const { can } = useAuth();
  const opts = useOrgOptions();
  const toast = useToast();
  const [q, setQ] = useState('');
  const [search, setSearch] = useState('');
  const [dept, setDept] = useState('');
  const [status, setStatus] = useState('ACTIVE');
  const [page, setPage] = useState(1);
  const [createOpen, setCreateOpen] = useState(false);
  const { data, loading, error, reload } = useLoad(
    () => get(`/employees${qs({ q: search, departmentId: dept, status, page, pageSize: 25 })}`), [search, dept, status, page]);

  const columns = [
    { key: 'employeeNo', label: 'No.' },
    { key: 'name', label: 'Name', render: (r: any) => `${r.lastName}, ${r.firstName}` },
    { key: 'departmentName', label: 'Department' },
    { key: 'positionTitle', label: 'Position' },
    { key: 'employmentCategory', label: 'Category', render: (r: any) => r.employmentCategory.replace(/_/g, ' ').toLowerCase() },
    { key: 'hireDate', label: 'Hired' },
    { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> },
  ];

  return (
    <>
      <Section>
        <Box component="form" onSubmit={(e) => { e.preventDefault(); setPage(1); setSearch(q); }} sx={{ display: 'flex', gap: 1.5, flexWrap: 'wrap', alignItems: 'center' }}>
          <TextField size="small" label="Search name, number or email" value={q} onChange={(e) => setQ(e.target.value)} sx={{ minWidth: 260 }} />
          <TextField size="small" select label="Department" value={dept} onChange={(e) => { setPage(1); setDept(e.target.value); }} sx={{ minWidth: 180 }}>
            <MenuItem value="">All departments</MenuItem>
            {opts.departments.map((d: any) => <MenuItem key={d.value} value={d.value}>{d.label}</MenuItem>)}
          </TextField>
          <TextField size="small" select label="Status" value={status} onChange={(e) => { setPage(1); setStatus(e.target.value); }} sx={{ minWidth: 150 }}>
            <MenuItem value="">Any status</MenuItem>
            {['ACTIVE', 'ON_LEAVE', 'SUSPENDED', 'TERMINATED', 'RETIRED'].map((s) => <MenuItem key={s} value={s}>{s.replace('_', ' ').toLowerCase()}</MenuItem>)}
          </TextField>
          <Button type="submit" variant="outlined">Search</Button>
          <Box sx={{ flexGrow: 1 }} />
          {data && can('report.export') && (
            <ExportButton onExport={(f) => exportRows(f, 'employees.csv', data.data, columns.filter((c) => c.key !== 'name').concat([{ key: 'firstName', label: 'First name' }, { key: 'lastName', label: 'Last name' }]) as any)} />
          )}
          {can('employee.write') && <Button variant="contained" startIcon={<AddIcon />} onClick={() => setCreateOpen(true)}>Register employee</Button>}
        </Box>
      </Section>
      <Section title={data ? `${data.total} employees` : 'Employees'}>
        <Loading loading={loading} error={error} />
        {data && (
          <>
            <DataTable rows={data.data} columns={columns} onRowClick={(r) => router.push(`/employee?id=${r.id}`)} />
            {data.total > data.pageSize && (
              <Pagination sx={{ mt: 2 }} count={Math.ceil(data.total / data.pageSize)} page={page} onChange={(_, p) => setPage(p)} />
            )}
          </>
        )}
      </Section>
      <FormDialog open={createOpen} title="Register employee" onClose={() => setCreateOpen(false)} submitLabel="Register"
        initial={{ employmentCategory: 'FULL_TIME', hireDate: new Date().toISOString().slice(0, 10), payBasis: 'MONTHLY', hoursPerWeek: '40' }}
        fields={[
          { key: 'firstName', label: 'First name', required: true },
          { key: 'lastName', label: 'Last name', required: true },
          { key: 'employmentCategory', label: 'Employment category', type: 'select', options: CATEGORIES, required: true },
          { key: 'hireDate', label: 'Hire date', type: 'date', required: true },
          { key: 'departmentId', label: 'Department', type: 'select', options: opts.departments },
          { key: 'positionId', label: 'Position', type: 'select', options: opts.positions },
          { key: 'branchId', label: 'Branch', type: 'select', options: opts.branches },
          { key: 'email', label: 'Email' },
          { key: 'phone', label: 'Phone' },
          { key: 'nationalId', label: 'National ID (stored encrypted)' },
          { key: 'payBasis', label: 'Pay basis', type: 'select', options: PAY_BASIS },
          { key: 'baseRate', label: 'Base rate', helper: 'Monthly salary, daily or hourly rate' },
          { key: 'hoursPerWeek', label: 'Contract hours per week' },
          { key: 'emergencyName', label: 'Emergency contact name' },
          { key: 'emergencyPhone', label: 'Emergency contact phone' },
        ]}
        onSubmit={async (v) => {
          const body: any = { ...v };
          for (const k of ['departmentId', 'positionId', 'branchId']) if (body[k]) body[k] = Number(body[k]);
          delete body.payBasis; delete body.baseRate; delete body.hoursPerWeek; delete body.emergencyName; delete body.emergencyPhone;
          if (v.baseRate) body.contract = { payBasis: v.payBasis, baseRate: v.baseRate, hoursPerWeek: v.hoursPerWeek };
          if (v.emergencyName) body.emergencyContact = { name: v.emergencyName, phone: v.emergencyPhone, relationship: 'Emergency' };
          let created: any = null;
          const ok = await toast.run(async () => { created = await post('/employees', body); }, 'Employee registered');
          if (ok && created) router.push(`/employee?id=${created.id}`);
          return ok;
        }} />
      {toast.node}
      <Typography variant="caption" color="text.secondary">Results are limited to the departments you are allowed to see.</Typography>
    </>
  );
}

export default function Page() {
  return <Layout title="Human Resources"><Employees /></Layout>;
}
