import React, { useState } from 'react';
import { Box, Button, Tab, Tabs, Typography } from '@mui/material';
import Layout from '../components/Layout';
import { DataTable, FieldDef, FormDialog, Loading, Section, StatusChip, useLoad, useToast, Column } from '../components/ui';
import { get, post, put, fmtMoney } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useOrgOptions } from '../lib/options';

interface Kind { path: string; title: string; columns: Column<any>[]; fields: (o: any) => FieldDef[] }

function Tree({ nodes, depth = 0 }: { nodes: any[]; depth?: number }) {
  return (
    <>
      {nodes.map((n) => (
        <Box key={n.id}>
          <Box sx={{ display: 'flex', gap: 2, py: 0.5, pl: depth * 3, borderBottom: '1px solid #e7e7e7' }}>
            <Typography variant="body2" sx={{ fontWeight: depth === 0 ? 600 : 400, flexGrow: 1 }}>{n.name} <Typography component="span" variant="caption" color="text.secondary">{n.code}</Typography></Typography>
            <Typography variant="body2" sx={{ width: 120, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{n.headcount} staff</Typography>
            <Typography variant="body2" sx={{ width: 160, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{n.annualBudget ? fmtMoney(n.annualBudget) : ''}</Typography>
          </Box>
          <Tree nodes={n.children} depth={depth + 1} />
        </Box>
      ))}
    </>
  );
}

function ListKind({ kind }: { kind: Kind }) {
  const { can } = useAuth();
  const opts = useOrgOptions();
  const toast = useToast();
  const [edit, setEdit] = useState<any | null>(null);
  const { data, loading, error, reload } = useLoad(() => get(`${kind.path}?pageSize=1000`), [kind.path]);
  return (
    <Section title={kind.title} action={can('org.manage') && <Button variant="contained" onClick={() => setEdit({})}>Add</Button>}>
      <Loading loading={loading} error={error} />
      {data && <DataTable rows={data.data} columns={kind.columns} onRowClick={can('org.manage') ? (r) => setEdit(r) : undefined} />}
      <FormDialog open={!!edit} title={edit && edit.id ? `Edit ${kind.title.toLowerCase()}` : `Add ${kind.title.toLowerCase()}`} onClose={() => setEdit(null)}
        initial={edit || {}} fields={kind.fields(opts)}
        onSubmit={(v) => toast.run(async () => {
          const body: any = {};
          for (const f of kind.fields(opts)) if (v[f.key] !== undefined) body[f.key] = f.type === 'select' && /Id$/.test(f.key) ? Number(v[f.key]) : v[f.key];
          if (edit && edit.id) await put(`${kind.path}/${edit.id}`, body); else await post(kind.path, body);
          reload();
        }, 'Saved')} />
      {toast.node}
    </Section>
  );
}

const KINDS: Kind[] = [
  { path: '/departments', title: 'Departments', columns: [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Name' },
    { key: 'minDailyStaff', label: 'Min daily staff', align: 'right' }, { key: 'annualBudget', label: 'Annual budget', align: 'right', render: (r) => fmtMoney(r.annualBudget) },
    { key: 'status', label: 'Status', render: (r) => <StatusChip value={r.status} /> }],
  fields: (o) => [{ key: 'code', label: 'Code', required: true }, { key: 'name', label: 'Name', required: true },
    { key: 'branchId', label: 'Branch', type: 'select', options: o.branches }, { key: 'parentId', label: 'Parent department', type: 'select', options: o.departments },
    { key: 'annualBudget', label: 'Annual budget' }, { key: 'minDailyStaff', label: 'Minimum staff per day', type: 'number' }] },
  { path: '/branches', title: 'Branches', columns: [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Name' }, { key: 'address', label: 'Address' },
    { key: 'status', label: 'Status', render: (r) => <StatusChip value={r.status} /> }],
  fields: () => [{ key: 'code', label: 'Code', required: true }, { key: 'name', label: 'Name', required: true }, { key: 'address', label: 'Address' }] },
  { path: '/positions', title: 'Positions', columns: [{ key: 'code', label: 'Code' }, { key: 'title', label: 'Title' }],
    fields: (o) => [{ key: 'code', label: 'Code', required: true }, { key: 'title', label: 'Title', required: true },
      { key: 'departmentId', label: 'Department', type: 'select', options: o.departments }] },
  { path: '/job-grades', title: 'Job grades', columns: [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Name' },
    { key: 'minSalary', label: 'Min salary', align: 'right', render: (r) => fmtMoney(r.minSalary) }, { key: 'maxSalary', label: 'Max salary', align: 'right', render: (r) => fmtMoney(r.maxSalary) }],
  fields: () => [{ key: 'code', label: 'Code', required: true }, { key: 'name', label: 'Name', required: true }, { key: 'minSalary', label: 'Min salary' }, { key: 'maxSalary', label: 'Max salary' }] },
  { path: '/cost-centers', title: 'Cost centers', columns: [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Name' }],
    fields: () => [{ key: 'code', label: 'Code', required: true }, { key: 'name', label: 'Name', required: true }] },
  { path: '/holidays', title: 'Holidays', columns: [{ key: 'holidayDate', label: 'Date' }, { key: 'name', label: 'Name' }, { key: 'paid', label: 'Paid', render: (r) => (r.paid ? 'Yes' : 'No') }],
    fields: () => [{ key: 'holidayDate', label: 'Date', type: 'date', required: true }, { key: 'name', label: 'Name', required: true }] },
];

function SettingsPanel() {
  const { can } = useAuth();
  const toast = useToast();
  const [edit, setEdit] = useState<any | null>(null);
  const { data, reload } = useLoad(() => get('/settings'), []);
  return (
    <Section title="Business rules">
      {data && <DataTable rows={data.data} onRowClick={can('org.manage') ? (r) => setEdit(r) : undefined} columns={[{ key: 'description', label: 'Rule' },
        { key: 'value', label: 'Value', align: 'right' }, { key: 'default', label: 'Default', align: 'right' }, { key: 'key', label: 'Key' }]} />}
      <FormDialog open={!!edit} title={edit ? edit.description : ''} onClose={() => setEdit(null)} initial={edit ? { value: edit.value } : {}}
        fields={[{ key: 'value', label: 'Value', required: true, helper: edit ? `Default ${edit.default}` : '' }]}
        onSubmit={(v) => toast.run(async () => { await put(`/settings/${edit.key}`, v); reload(); }, 'Rule updated')} />
      {toast.node}
    </Section>
  );
}

function Organization() {
  const [tab, setTab] = useState(0);
  const tree = useLoad(() => get('/organization-structure'), []);
  return (
    <>
      <Tabs value={tab} onChange={(_, t) => setTab(t)} variant="scrollable" sx={{ mb: 2 }}>
        <Tab label="Structure" />{KINDS.map((k) => <Tab key={k.path} label={k.title} />)}<Tab label="Business rules" />
      </Tabs>
      {tab === 0 && <Section title="Organization structure">{tree.data && <Tree nodes={tree.data.data} />}</Section>}
      {tab > 0 && tab <= KINDS.length && <ListKind key={tab} kind={KINDS[tab - 1]} />}
      {tab === KINDS.length + 1 && <SettingsPanel />}
    </>
  );
}

export default function Page() {
  return <Layout title="Organization Management"><Organization /></Layout>;
}
