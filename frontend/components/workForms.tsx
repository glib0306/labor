import React, { useState } from 'react';
import { Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, LinearProgress, Typography } from '@mui/material';
import { DataTable, Facts, FieldDef, FormDialog, Loading, StatusChip, label, useLoad, useToast } from './ui';
import { findEmployee, get, post, today } from '../lib/api';
import { useAuth } from '../lib/auth';

export const PRIORITIES = ['LOW', 'NORMAL', 'HIGH', 'URGENT'];
export const opts = (xs: string[]) => xs.map((x) => ({ value: x, label: label(x) }));

export function useDepartments() {
  const d = useLoad(() => get('/departments?pageSize=200').catch(() => ({ data: [] })), []);
  return (d.data ? d.data.data : []).map((x: any) => ({ value: x.id, label: x.name }));
}

/** Resolves "DM000002, DM000005" to employee ids and "CW00001" to contractor worker ids. */
export async function resolvePeople(employeeNos?: string, workerNos?: string) {
  const split = (s?: string) => (s || '').split(/[\s,;]+/).map((x) => x.trim().toUpperCase()).filter(Boolean);
  const employeeIds: number[] = [];
  for (const no of split(employeeNos)) employeeIds.push((await findEmployee(no)).id);
  const workerIds: number[] = [];
  for (const no of split(workerNos)) {
    const r = await get(`/contractor-workers?q=${encodeURIComponent(no)}`);
    const w = r.data.find((x: any) => x.workerNo === no);
    if (!w) throw new Error(`No contractor worker ${no}`);
    workerIds.push(w.id);
  }
  return { employeeIds, workerIds };
}

export const Progress = ({ value }: { value: number | null | undefined }) => (
  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 110 }}>
    <LinearProgress variant="determinate" value={Math.min(100, Number(value || 0))} sx={{ flexGrow: 1, height: 6, borderRadius: 3 }} />
    <Box component="span" sx={{ fontSize: 12, fontVariantNumeric: 'tabular-nums', minWidth: 34, textAlign: 'right' }}>{Number(value || 0)}%</Box>
  </Box>
);

export const pct = (v: number | null | undefined) => (v === null || v === undefined ? '-' : `${v}%`);
export const num = (v: number | string | null | undefined, digits = 1) => (v === null || v === undefined || v === '' ? '-' : String(Math.round(Number(v) * 10 ** digits) / 10 ** digits));

export const logFields: FieldDef[] = [
  { key: 'workDate', label: 'Day worked', type: 'date', required: true },
  { key: 'hours', label: 'Hours', type: 'number', required: true, helper: 'For example 7.5' },
  { key: 'quantity', label: 'Output quantity', type: 'number' },
  { key: 'rejectedQuantity', label: 'Of which rejected', type: 'number' },
  { key: 'progressPct', label: 'Progress now (%)', type: 'number', helper: 'Leave empty to work it out from output' },
  { key: 'note', label: 'Note' },
];
export const logBody = (v: Record<string, any>) => ({
  workDate: v.workDate, minutes: Math.round(Number(v.hours || 0) * 60), quantity: v.quantity !== undefined ? Number(v.quantity) : undefined,
  rejectedQuantity: v.rejectedQuantity !== undefined ? Number(v.rejectedQuantity) : undefined,
  progressPct: v.progressPct !== undefined ? Number(v.progressPct) : undefined, note: v.note,
});

/** Task detail with assignments, work log and the actions the current user may take. */
export function TaskDialog({ id, onClose }: { id: number; onClose: () => void }) {
  const { can, user } = useAuth();
  const toast = useToast();
  const { data: t, loading, error, reload } = useLoad(() => get(`/tasks/${id}`), [id]);
  const [dlg, setDlg] = useState<'' | 'log' | 'assign' | 'reject' | 'rejectLog'>('');
  const [logRow, setLogRow] = useState<any | null>(null);
  const manage = can('productivity.manage');
  const verify = can('productivity.verify');
  const record = can('productivity.record');
  const move = (status: string, ok: string) => toast.run(async () => { await post(`/tasks/${id}/status`, { status }); reload(); }, ok);
  const assigneeOptions = t ? t.assignments.map((a: any) => ({ value: a.employeeId ? `E${a.employeeId}` : `W${a.contractorWorkerId}`, label: a.name })) : [];
  return (
    <Dialog open onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle>{t ? t.title : 'Task'}</DialogTitle>
      <DialogContent dividers>
        <Loading loading={loading} error={error} />
        {t && <>
          <Box sx={{ display: 'flex', gap: 1, mb: 2, flexWrap: 'wrap', alignItems: 'center' }}>
            <StatusChip value={t.status} /><StatusChip value={t.priority} />
            <Box sx={{ flexGrow: 1 }} />
            {(t.mine || record) && ['TODO', 'IN_PROGRESS'].includes(t.status) && <Button size="small" variant="outlined" onClick={() => setDlg('log')}>Record work</Button>}
            {t.allowedMoves.includes('IN_PROGRESS') && t.status === 'TODO' && (t.mine || record) && <Button size="small" onClick={() => move('IN_PROGRESS', 'Task started')}>Start</Button>}
            {t.allowedMoves.includes('DONE') && (t.mine || record) && <Button size="small" onClick={() => move('DONE', 'Task marked done; someone else will verify it')}>Mark done</Button>}
            {t.status === 'DONE' && verify && !t.mine && t.completedBy !== (user && user.id) && <>
              <Button size="small" variant="contained" onClick={() => toast.run(async () => { await post(`/tasks/${id}/verify`, { decision: 'VERIFIED' }); reload(); }, 'Task verified')}>Verify</Button>
              <Button size="small" color="inherit" onClick={() => setDlg('reject')}>Send back</Button>
            </>}
            {manage && ['TODO', 'IN_PROGRESS', 'DONE'].includes(t.status) && <>
              <Button size="small" onClick={() => setDlg('assign')}>Assign</Button>
              <Button size="small" color="inherit" onClick={() => move('CANCELLED', 'Task cancelled')}>Cancel task</Button>
            </>}
          </Box>
          <Progress value={t.progressPct} />
          <Box sx={{ mt: 2 }} />
          <Facts items={[['Department', t.departmentName], ['Work order', t.woNo ? `${t.woNo}: ${t.woTitle}` : null], ['Project', t.projectCode ? `${t.projectCode}: ${t.projectName}` : null],
            ['Due', t.dueDate], ['Estimated hours', t.estimatedHours], ['Target', t.targetQuantity ? `${num(t.targetQuantity, 3)} ${t.unit || ''}` : null],
            ['Hours logged', num(t.metrics.hours)], ['Good output', t.metrics.goodQuantity ? `${num(t.metrics.goodQuantity, 3)} ${t.unit || ''}` : null],
            ['Units per hour', t.metrics.unitsPerHour], ['Efficiency', t.metrics.efficiencyPct === null ? null : `${t.metrics.efficiencyPct}%`],
            ['Quality', t.metrics.qualityPct === null ? null : `${t.metrics.qualityPct}%`], ['Completed by', t.completedByName], ['Verified by', t.verifiedByName],
            ['Verifier note', t.verificationNote]]} />
          {t.description && <Typography variant="body2" sx={{ mb: 2, whiteSpace: 'pre-wrap' }}>{t.description}</Typography>}
          <Typography variant="subtitle2">Assigned to</Typography>
          <Typography variant="body2" sx={{ mb: 2 }}>{t.assignments.length ? t.assignments.map((a: any) => a.name).join(', ') : 'Nobody yet'}</Typography>
          <Typography variant="subtitle2">Work log</Typography>
          <DataTable rows={t.logs} empty="No work recorded" columns={[
            { key: 'workDate', label: 'Day' }, { key: 'person', label: 'Person' },
            { key: 'minutes', label: 'Hours', align: 'right', render: (r: any) => num(r.minutes / 60, 2) },
            { key: 'quantity', label: 'Output', align: 'right', render: (r: any) => num(r.quantity, 3) },
            { key: 'rejectedQuantity', label: 'Rejected', align: 'right', render: (r: any) => (Number(r.rejectedQuantity) ? num(r.rejectedQuantity, 3) : '') },
            { key: 'note', label: 'Note', render: (r: any) => r.verificationNote ? `${r.note || ''} (${r.verificationNote})` : r.note },
            { key: 'status', label: 'Status', render: (r: any) => <StatusChip value={r.status} /> },
            { key: 'x', label: '', render: (r: any) => (r.status === 'SUBMITTED' && verify && r.recordedBy !== (user && user.id) && r.employeeId !== (user && user.employeeId) ? <Box sx={{ display: 'flex' }}>
              <Button size="small" onClick={() => toast.run(async () => { await post(`/work-logs/${r.id}/verify`, { decision: 'VERIFIED' }); reload(); }, 'Entry verified')}>Verify</Button>
              <Button size="small" color="inherit" onClick={() => { setLogRow(r); setDlg('rejectLog'); }}>Reject</Button></Box> : null) }]} />
        </>}
      </DialogContent>
      <DialogActions><Button onClick={onClose}>Close</Button></DialogActions>
      <FormDialog open={dlg === 'log'} title="Record work" onClose={() => setDlg('')} initial={{ workDate: today(), person: t && t.mine ? '' : undefined }}
        fields={[...(record ? [{ key: 'person', label: 'Who did the work', type: 'select' as const, options: assigneeOptions, helper: t && t.mine ? 'Leave empty for yourself' : undefined }] : []), ...logFields]}
        onSubmit={(v) => toast.run(async () => {
          const who = v.person ? (String(v.person).startsWith('E') ? { employeeId: Number(String(v.person).slice(1)) } : { contractorWorkerId: Number(String(v.person).slice(1)) }) : {};
          await post(`/tasks/${id}/progress`, { ...logBody(v), ...who });
          reload();
        }, 'Work recorded; a supervisor will verify it')} />
      <FormDialog open={dlg === 'assign'} title="Assign people" onClose={() => setDlg('')}
        fields={[{ key: 'employeeNos', label: 'Employee numbers', helper: 'Separate with commas' }, { key: 'workerNos', label: 'Contractor worker numbers', helper: 'For example CW00005' }]}
        onSubmit={(v) => toast.run(async () => { await post(`/tasks/${id}/assignments`, await resolvePeople(v.employeeNos, v.workerNos)); reload(); }, 'Assigned')} />
      <FormDialog open={dlg === 'reject'} title="Send the task back" onClose={() => setDlg('')} fields={[{ key: 'note', label: 'What still needs doing?', required: true }]}
        onSubmit={(v) => toast.run(async () => { await post(`/tasks/${id}/verify`, { decision: 'REJECTED', note: v.note }); reload(); }, 'Task sent back')} />
      <FormDialog open={dlg === 'rejectLog'} title="Reject work log entry" onClose={() => setDlg('')} fields={[{ key: 'note', label: 'Reason', required: true }]}
        onSubmit={(v) => toast.run(async () => { await post(`/work-logs/${logRow.id}/verify`, { decision: 'REJECTED', note: v.note }); reload(); }, 'Entry rejected')} />
      {toast.node}
    </Dialog>
  );
}
