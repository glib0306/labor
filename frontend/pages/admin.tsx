import React, { useState } from 'react';
import { Alert, Box, Button, Checkbox, Chip, FormControlLabel, Grid, Pagination, Tab, Tabs, TextField, Typography } from '@mui/material';
import Layout from '../components/Layout';
import { ConfirmDialog, DataTable, FormDialog, Loading, Section, Stat, StatusChip, useLoad, useToast } from '../components/ui';
import { get, post, put, qs, fmtDateTime } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useOrgOptions } from '../lib/options';

function Users() {
  const { org, user: me } = useAuth();
  const opts = useOrgOptions();
  const toast = useToast();
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [dlg, setDlg] = useState<'' | 'new' | 'reset' | 'mfa'>('');
  const [sel, setSel] = useState<any | null>(null);
  const users = useLoad(() => get(`/users${qs({ q, page })}`), [q, page]);
  const roles = useLoad(() => get('/roles'), []);
  const detail = useLoad(() => (sel ? get(`/users/${sel.id}`) : Promise.resolve(null)), [sel && sel.id]);
  const [roleEdit, setRoleEdit] = useState<string[] | null>(null);
  const roleOpts = (roles.data ? roles.data.data : []).map((r: any) => ({ value: r.code, label: r.name }));
  return (
    <Grid container spacing={2}>
      <Grid item xs={12} lg={7}>
        <Section title="Users" action={<Box sx={{ display: 'flex', gap: 1 }}>
          <TextField size="small" label="Search" value={q} onChange={(e) => { setPage(1); setQ(e.target.value); }} />
          <Button variant="contained" onClick={() => setDlg('new')}>New user</Button></Box>}>
          <Loading loading={users.loading} error={users.error} />
          {users.data && <>
            <DataTable rows={users.data.data} onRowClick={(r) => { setSel(r); setRoleEdit(null); }} columns={[{ key: 'username', label: 'Username' }, { key: 'displayName', label: 'Name' },
              { key: 'roles', label: 'Roles', render: (r: any) => r.roles.join(', ') }, { key: 'lastLoginAt', label: 'Last sign-in', render: (r: any) => <span style={{ whiteSpace: 'nowrap' }}>{fmtDateTime(r.lastLoginAt)}</span> },
              { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> }]} />
            {users.data.total > users.data.pageSize && <Pagination sx={{ mt: 2 }} count={Math.ceil(users.data.total / users.data.pageSize)} page={page} onChange={(_, p) => setPage(p)} />}
          </>}
        </Section>
      </Grid>
      <Grid item xs={12} lg={5}>
        {detail.data && (
          <Section title={`${detail.data.displayName} (${detail.data.username})`} action={<StatusChip value={detail.data.status} />}>
            <Typography variant="body2" color="text.secondary">Employee: {detail.data.employeeNo || 'not linked'}{detail.data.lockedUntil ? ` · locked until ${fmtDateTime(detail.data.lockedUntil)}` : ''}</Typography>
            <Typography variant="body2" color="text.secondary">Two-step sign-in: {detail.data.mfaEnabled ? `on since ${String(detail.data.mfaEnabledAt || '').slice(0, 10)}` : 'off'}</Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>Scope: {detail.data.scopes.map((s: any) => `${s.organizationName || 'all organizations'}${s.departmentName ? ` / ${s.departmentName}` : ''}`).join('; ')}</Typography>
            {roleEdit === null ? (
              <Box sx={{ mb: 1 }}>{detail.data.roles.map((r: string) => <Chip key={r} label={r} size="small" sx={{ mr: 0.5, mb: 0.5 }} />)}
                {detail.data.id !== (me && me.id) && <Button size="small" onClick={() => setRoleEdit(detail.data.roles)}>Change roles</Button>}</Box>
            ) : (
              <Box sx={{ mb: 1 }}>
                {roleOpts.map((r: any) => <FormControlLabel key={r.value} label={r.label} control={<Checkbox size="small" checked={roleEdit.includes(r.value)}
                  onChange={(e) => setRoleEdit(e.target.checked ? [...roleEdit, r.value] : roleEdit.filter((x) => x !== r.value))} />} />)}
                <Box><Button variant="contained" size="small" onClick={() => toast.run(async () => { await put(`/users/${detail.data.id}`, { roles: roleEdit }); setRoleEdit(null); detail.reload(); users.reload(); }, 'Roles updated')}>Save roles</Button>
                  <Button size="small" onClick={() => setRoleEdit(null)}>Cancel</Button></Box>
              </Box>
            )}
            {detail.data.id !== (me && me.id) && <Box sx={{ display: 'flex', gap: 1 }}>
              <Button size="small" onClick={() => setDlg('reset')}>Reset password</Button>
              {detail.data.mfaEnabled && <Button size="small" onClick={() => setDlg('mfa')}>Reset two-step sign-in</Button>}
              <Button size="small" color={detail.data.status === 'ACTIVE' ? 'error' : 'primary'} onClick={() => toast.run(async () => {
                await put(`/users/${detail.data.id}`, { status: detail.data.status === 'ACTIVE' ? 'DISABLED' : 'ACTIVE' }); detail.reload(); users.reload();
              }, 'Status changed')}>{detail.data.status === 'ACTIVE' ? 'Disable' : 'Enable'}</Button>
            </Box>}
          </Section>
        )}
      </Grid>
      <FormDialog open={dlg === 'new'} title="New user" onClose={() => setDlg('')}
        fields={[{ key: 'username', label: 'Username', required: true }, { key: 'displayName', label: 'Display name', required: true },
          { key: 'password', label: 'Temporary password', type: 'password', required: true, helper: 'Must be changed at first sign-in' },
          { key: 'role', label: 'Role', type: 'select', required: true, options: roleOpts }, { key: 'employeeNo', label: 'Link to employee number' },
          { key: 'departmentId', label: 'Limit to department', type: 'select', options: opts.departments }]}
        onSubmit={(v) => toast.run(async () => {
          let employeeId;
          if (v.employeeNo) {
            const f = await get(`/employees${qs({ q: v.employeeNo, pageSize: 5 })}`);
            const m = f.data.find((x: any) => x.employeeNo.toUpperCase() === String(v.employeeNo).toUpperCase());
            if (!m) throw new Error(`No employee ${v.employeeNo}`);
            employeeId = m.id;
          }
          await post('/users', { username: v.username, displayName: v.displayName, password: v.password, roles: [v.role], employeeId,
            scopes: [{ organizationId: org!.id, departmentId: v.departmentId ? Number(v.departmentId) : undefined }] });
          users.reload();
        }, 'User created')} />
      <FormDialog open={dlg === 'reset'} title="Reset password" onClose={() => setDlg('')}
        fields={[{ key: 'password', label: 'Temporary password', type: 'password', required: true, helper: 'The user must change it at next sign-in; all sessions end' }]}
        onSubmit={(v) => toast.run(async () => { await post(`/users/${sel.id}/reset-password`, v); detail.reload(); }, 'Password reset')} />
      <ConfirmDialog open={dlg === 'mfa'} title="Reset two-step sign-in" confirmLabel="Reset"
        text={<>Use this only when {sel ? sel.displayName : 'the user'} has lost the phone and the recovery codes, and you have confirmed who is asking.
          Two-step sign-in is turned off, the recovery codes stop working and all sessions end. The user can turn it on again from the account menu.</>}
        onClose={() => setDlg('')}
        onConfirm={() => toast.run(async () => { await post(`/users/${sel.id}/reset-mfa`, {}); setDlg(''); detail.reload(); users.reload(); }, 'Two-step sign-in reset')} />
      {toast.node}
    </Grid>
  );
}

function Roles() {
  const { can } = useAuth();
  const toast = useToast();
  const roles = useLoad(() => get('/roles'), []);
  const perms = useLoad(() => get('/permissions'), []);
  const [sel, setSel] = useState<any | null>(null);
  const [edit, setEdit] = useState<string[]>([]);
  return (
    <Grid container spacing={2}>
      <Grid item xs={12} md={5}><Section title="Roles">{roles.data && <DataTable rows={roles.data.data} onRowClick={(r) => { setSel(r); setEdit(r.permissions); }}
        columns={[{ key: 'name', label: 'Role' }, { key: 'code', label: 'Code' }, { key: 'n', label: 'Permissions', align: 'right', render: (r: any) => r.permissions.length }]} />}</Section></Grid>
      <Grid item xs={12} md={7}>{sel && perms.data && (
        <Section title={`Permissions: ${sel.name}`} action={can('role.manage') && sel.code !== 'SYSTEM_ADMIN' && (
          <Button variant="contained" onClick={() => toast.run(async () => { await put(`/roles/${sel.id}/permissions`, { permissions: edit }); roles.reload(); }, 'Permissions saved')}>Save</Button>)}>
          {perms.data.data.map((p: any) => <Box key={p.code}><FormControlLabel disabled={!can('role.manage') || sel.code === 'SYSTEM_ADMIN'} control={<Checkbox size="small" checked={edit.includes(p.code)}
            onChange={(e) => setEdit(e.target.checked ? [...edit, p.code] : edit.filter((x) => x !== p.code))} />}
            label={<span><code>{p.code}</code> <Typography component="span" variant="caption" color="text.secondary">{p.description}</Typography></span>} /></Box>)}
        </Section>)}
      </Grid>
      {toast.node}
    </Grid>
  );
}

function Logs() {
  const [kind, setKind] = useState<'audit' | 'login' | 'workflow'>('audit');
  const [entity, setEntity] = useState('');
  const [page, setPage] = useState(1);
  const { data, loading, error } = useLoad(() => get(kind === 'audit' ? `/audit-logs${qs({ entityType: entity, page, pageSize: 50 })}`
    : kind === 'login' ? `/login-history${qs({ page, pageSize: 50 })}` : '/workflow-actions'), [kind, entity, page]);
  return (
    <Section title="Logs" action={<Box sx={{ display: 'flex', gap: 1 }}>
      {(['audit', 'login', 'workflow'] as const).map((k) => <Button key={k} variant={kind === k ? 'contained' : 'outlined'} size="small" onClick={() => { setPage(1); setKind(k); }}>{k}</Button>)}
      {kind === 'audit' && <TextField size="small" label="Entity type" value={entity} onChange={(e) => { setPage(1); setEntity(e.target.value); }} placeholder="e.g. payroll_run" />}
    </Box>}>
      <Loading loading={loading} error={error} />
      {data && kind === 'audit' && <DataTable rows={data.data} columns={[{ key: 'createdAt', label: 'When', render: (r: any) => fmtDateTime(r.createdAt) },
        { key: 'username', label: 'User' }, { key: 'action', label: 'Action' }, { key: 'entityType', label: 'Entity' }, { key: 'entityId', label: 'Id' }, { key: 'ip', label: 'IP' },
        { key: 'afterData', label: 'Details', render: (r: any) => <Typography variant="caption" sx={{ fontFamily: 'monospace', wordBreak: 'break-all' }}>{(r.afterData || '').slice(0, 140)}</Typography> }]} />}
      {data && kind === 'login' && <DataTable rows={data.data} columns={[{ key: 'createdAt', label: 'When', render: (r: any) => fmtDateTime(r.createdAt) },
        { key: 'username', label: 'Username' }, { key: 'success', label: 'Result', render: (r: any) => <StatusChip value={r.success ? 'ACCEPTED' : 'REJECTED'} /> },
        { key: 'reason', label: 'Reason' }, { key: 'ip', label: 'IP' }]} />}
      {data && kind === 'workflow' && <DataTable rows={data.data} columns={[{ key: 'createdAt', label: 'When', render: (r: any) => fmtDateTime(r.createdAt) },
        { key: 'entityType', label: 'Record' }, { key: 'entityId', label: 'Id' }, { key: 'requesterName', label: 'Requester' }, { key: 'approverName', label: 'Approver' },
        { key: 'decision', label: 'Decision' }, { key: 'recordVersion', label: 'Version', align: 'right' }, { key: 'comments', label: 'Comments' }]} />}
      {data && data.total > data.pageSize && <Pagination sx={{ mt: 2 }} count={Math.ceil(data.total / data.pageSize)} page={page} onChange={(_, p) => setPage(p)} />}
    </Section>
  );
}

function SystemStatus() {
  const { data, loading, error } = useLoad(() => get('/system/status'), []);
  const backups = useLoad(() => get('/system/backups'), []);
  return (
    <>
      <Loading loading={loading} error={error} />
      {data && <>
        <Grid container spacing={2} sx={{ mb: 2 }}>
          <Grid item xs={6} md={3}><Stat label="Server" value={data.server.node} sub={`${data.server.platform}, up ${Math.round(data.server.uptimeSec / 60)} min, ${data.server.memoryMb} MB`} /></Grid>
          <Grid item xs={6} md={3}><Stat label="Database" value={data.database.version.split('-')[0]} sub={`${data.database.migrations.length} migrations applied`} /></Grid>
          <Grid item xs={6} md={3}><Stat label="AI engine" value={data.aiEngine.online ? 'Online' : 'Offline'} sub={data.aiEngine.online ? `numpy ${data.aiEngine.numpy ? 'available' : 'missing'}` : 'Start ai-engine/server.py'} /></Grid>
          <Grid item xs={6} md={3}><Stat label="Last backup" value={data.lastBackup ? data.lastBackup.status.toLowerCase() : 'never'} sub={data.lastBackup ? fmtDateTime(data.lastBackup.createdAt) : 'Run scripts/backup.ps1'} /></Grid>
        </Grid>
        {!data.lastBackup && <Alert severity="warning" sx={{ mb: 2 }}>No backup has been recorded. Schedule scripts/backup.ps1 daily (SRS 9.7).</Alert>}
      </>}
      <Section title="Backup history">{backups.data && <DataTable rows={backups.data.data} empty="No backups yet" columns={[{ key: 'createdAt', label: 'When', render: (r: any) => fmtDateTime(r.createdAt) },
        { key: 'operation', label: 'Operation' }, { key: 'backupType', label: 'Type' }, { key: 'fileName', label: 'File' },
        { key: 'sizeBytes', label: 'Size', align: 'right', render: (r: any) => (r.sizeBytes ? `${(r.sizeBytes / 1048576).toFixed(1)} MB` : '') },
        { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status === 'SUCCESS' ? 'ACCEPTED' : 'REJECTED'} /> }, { key: 'message', label: 'Message' }]} />}</Section>
    </>
  );
}

function Admin() {
  const { can } = useAuth();
  const [tab, setTab] = useState(0);
  const tabs = [can('user.manage') && 'Users', can('user.manage', 'role.manage') && 'Roles', can('audit.read') && 'Logs', can('system.admin') && 'System'].filter(Boolean) as string[];
  const cur = tabs[tab] || tabs[0];
  return (
    <>
      <Tabs value={Math.min(tab, tabs.length - 1)} onChange={(_, t) => setTab(t)} sx={{ mb: 2 }}>{tabs.map((t) => <Tab key={t} label={t} />)}</Tabs>
      {cur === 'Users' && <Users />}
      {cur === 'Roles' && <Roles />}
      {cur === 'Logs' && <Logs />}
      {cur === 'System' && <SystemStatus />}
    </>
  );
}

export default function Page() {
  return <Layout title="System Administration"><Admin /></Layout>;
}
