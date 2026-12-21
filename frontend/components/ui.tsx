import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert, Box, Button, Card, GlobalStyles, CardContent, Chip, Dialog, DialogActions, DialogContent, DialogTitle, Menu, MenuItem, Paper, Snackbar, Table, TableBody,
  TableCell, TableContainer, TableHead, TableRow, TextField, Typography, LinearProgress, useTheme,
} from '@mui/material';
import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import WarningIcon from '@mui/icons-material/Warning';
import ErrorIcon from '@mui/icons-material/Error';
import HourglassTopIcon from '@mui/icons-material/HourglassTop';
import ArrowDropDownIcon from '@mui/icons-material/ArrowDropDown';
import { ApiError } from '../lib/api';
import { saveBlob, titleFromFilename, toPdf, toXlsx } from '../lib/exporters';

/** Loads data from an async function; reload() re-runs it. */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setData(await fn());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => { load(); }, [load]);
  return { data, error, loading, reload: load, setData };
}

/** Shared toast for action results. */
export function useToast() {
  const [msg, setMsg] = useState<{ text: string; severity: 'success' | 'error' | 'info' } | null>(null);
  const node = (
    <Snackbar open={!!msg} autoHideDuration={5000} onClose={() => setMsg(null)} anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}>
      {msg ? <Alert severity={msg.severity} onClose={() => setMsg(null)} sx={{ maxWidth: 640 }}>{msg.text}</Alert> : <span />}
    </Snackbar>
  );
  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    try {
      await fn();
      if (ok) setMsg({ text: ok, severity: 'success' });
      return true;
    } catch (e) {
      const err = e as ApiError;
      const issues = err.details && Array.isArray(err.details.issues) ? ` (${err.details.issues.slice(0, 3).map((i: any) => i.reason).join('; ')})` : '';
      setMsg({ text: `${err.message}${issues}`, severity: 'error' });
      return false;
    }
  };
  return { node, run, show: (text: string, severity: 'success' | 'error' | 'info' = 'info') => setMsg({ text, severity }) };
}

export function Section({ title, action, children }: { title?: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <Paper variant="outlined" sx={{ p: 2, mb: 2 }}>
      {(title || action) && (
        <Box sx={{ display: 'flex', alignItems: 'center', mb: 1.5, gap: 1, flexWrap: 'wrap' }}>
          {title && <Typography variant="subtitle1" component="h2" sx={{ fontWeight: 600, flexGrow: 1 }}>{title}</Typography>}
          {action}
        </Box>
      )}
      {children}
    </Paper>
  );
}

export function Loading({ loading, error }: { loading: boolean; error?: string }) {
  if (error) return <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>;
  return loading ? <LinearProgress sx={{ mb: 2 }} /> : null;
}

/** Stat tile: a headline number, not a chart. */
export function Stat({ label, value, sub }: { label: string; value: React.ReactNode; sub?: React.ReactNode }) {
  return (
    <Card variant="outlined" sx={{ height: '100%' }}>
      <CardContent>
        <Typography variant="body2" color="text.secondary">{label}</Typography>
        <Typography variant={typeof value === 'string' && value.length > 9 ? 'h5' : 'h4'} sx={{ fontWeight: 600, my: 0.5, overflowWrap: 'anywhere' }}>{value}</Typography>
        {sub && <Typography variant="caption" color="text.secondary">{sub}</Typography>}
      </CardContent>
    </Card>
  );
}

export interface Column<T> {
  key: string;
  label: string;
  render?: (row: T) => React.ReactNode;
  align?: 'left' | 'right' | 'center';
}

export function DataTable<T extends Record<string, any>>({ rows, columns, empty = 'No records', onRowClick, dense = true }: {
  rows: T[]; columns: Column<T>[]; empty?: string; onRowClick?: (row: T) => void; dense?: boolean;
}) {
  return (
    <TableContainer>
      <Table size={dense ? 'small' : 'medium'}>
        <TableHead>
          <TableRow>{columns.map((c) => <TableCell key={c.key} align={c.align} sx={{ fontWeight: 600, color: 'text.secondary' }}>{c.label}</TableCell>)}</TableRow>
        </TableHead>
        <TableBody>
          {rows.length === 0 && <TableRow><TableCell colSpan={columns.length} sx={{ color: 'text.secondary' }}>{empty}</TableCell></TableRow>}
          {rows.map((r, i) => (
            <TableRow key={r.id !== undefined ? r.id : i} hover={!!onRowClick} onClick={onRowClick ? () => onRowClick(r) : undefined}
              sx={onRowClick ? { cursor: 'pointer' } : undefined}>
              {columns.map((c) => (
                <TableCell key={c.key} align={c.align} sx={c.align === 'right' ? { fontVariantNumeric: 'tabular-nums' } : undefined}>
                  {c.render ? c.render(r) : r[c.key]}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </TableContainer>
  );
}

// Status colors are reserved and always paired with an icon and a label.
const STATUS: Record<string, { kind: 'good' | 'warning' | 'serious' | 'critical' | 'neutral' | 'pending' }> = {
  ACTIVE: { kind: 'good' }, PRESENT: { kind: 'good' }, APPROVED: { kind: 'good' }, FINALIZED: { kind: 'good' }, ACCEPTED: { kind: 'good' },
  PENDING: { kind: 'pending' }, PENDING_REVIEW: { kind: 'pending' }, DRAFT: { kind: 'neutral' }, CALCULATED: { kind: 'pending' }, PLANNED: { kind: 'pending' },
  INCOMPLETE: { kind: 'warning' }, ON_LEAVE: { kind: 'neutral' }, HOLIDAY: { kind: 'neutral' }, OFF: { kind: 'neutral' },
  ABSENT: { kind: 'critical' }, REJECTED: { kind: 'critical' }, TERMINATED: { kind: 'critical' }, DISABLED: { kind: 'critical' }, REVOKED: { kind: 'critical' },
  CANCELLED: { kind: 'neutral' }, RETIRED: { kind: 'neutral' }, OPEN: { kind: 'good' }, CLOSED: { kind: 'neutral' },
  // Recruitment
  FILLED: { kind: 'good' }, APPLIED: { kind: 'neutral' }, SCREENING: { kind: 'pending' }, INTERVIEW: { kind: 'pending' }, EXAMINATION: { kind: 'pending' },
  SELECTED: { kind: 'good' }, OFFERED: { kind: 'pending' }, HIRED: { kind: 'good' }, WITHDRAWN: { kind: 'neutral' }, ISSUED: { kind: 'pending' },
  DECLINED: { kind: 'critical' }, NO_SHOW: { kind: 'critical' }, WAIVED: { kind: 'neutral' },
  // Training
  SCHEDULED: { kind: 'pending' }, COMPLETED: { kind: 'good' }, REQUESTED: { kind: 'pending' }, ENROLLED: { kind: 'good' }, ATTENDED: { kind: 'good' },
  VALID: { kind: 'good' }, EXPIRING: { kind: 'warning' }, EXPIRED: { kind: 'critical' },
  // Safety
  REPORTED: { kind: 'pending' }, UNDER_INVESTIGATION: { kind: 'pending' }, ACTION_REQUIRED: { kind: 'warning' }, DONE: { kind: 'pending' },
  VERIFIED: { kind: 'good' }, CONTROLLED: { kind: 'good' }, PASS: { kind: 'good' }, PASS_WITH_FINDINGS: { kind: 'warning' }, FAIL: { kind: 'critical' },
  LOW: { kind: 'good' }, MEDIUM: { kind: 'warning' }, HIGH: { kind: 'serious' }, CRITICAL: { kind: 'critical' },
  MINOR: { kind: 'neutral' }, MODERATE: { kind: 'warning' }, MAJOR: { kind: 'serious' }, FATAL: { kind: 'critical' }, OVERDUE: { kind: 'critical' }, LOW_STOCK: { kind: 'warning' }, INACTIVE: { kind: 'neutral' },
  // Tasks, projects and work orders
  TODO: { kind: 'neutral' }, IN_PROGRESS: { kind: 'pending' }, SUBMITTED: { kind: 'pending' }, ON_HOLD: { kind: 'warning' }, URGENT: { kind: 'critical' }, NORMAL: { kind: 'neutral' },
  // Performance
  SELF_ASSESSMENT: { kind: 'pending' }, SUPERVISOR_REVIEW: { kind: 'pending' }, ACKNOWLEDGED: { kind: 'good' },
  UNSATISFACTORY: { kind: 'critical' }, NEEDS_IMPROVEMENT: { kind: 'warning' }, MEETS: { kind: 'good' }, EXCEEDS: { kind: 'good' }, OUTSTANDING: { kind: 'good' },
  RECOMMEND: { kind: 'good' }, CONSIDER: { kind: 'pending' },
  // Contractors
  SUSPENDED: { kind: 'warning' }, GRANTED: { kind: 'good' }, NOT_STARTED: { kind: 'neutral' }, PAID: { kind: 'good' },
};
const KIND_STYLE = {
  good: { color: '#006c10', border: '#0aac23', icon: <CheckCircleIcon fontSize="small" sx={{ color: '#0aac23 !important' }} /> },
  warning: { color: '#7a5200', border: '#fbb315', icon: <WarningIcon fontSize="small" sx={{ color: '#c98a00 !important' }} /> },
  serious: { color: '#8a3a12', border: '#f18a59', icon: <WarningIcon fontSize="small" sx={{ color: '#f18a59 !important' }} /> },
  critical: { color: '#a32526', border: '#dc3c3d', icon: <ErrorIcon fontSize="small" sx={{ color: '#dc3c3d !important' }} /> },
  pending: { color: '#666666', border: '#c2c2c2', icon: <HourglassTopIcon fontSize="small" sx={{ color: '#666666 !important' }} /> },
  neutral: { color: '#666666', border: '#e7e7e7', icon: undefined },
};

// On dark surfaces the label takes the brighter border step so it keeps its contrast.
const DARK_TEXT = { good: '#4cc764', warning: '#fbc34a', serious: '#f6a27a', critical: '#f07071', pending: '#b5b5b5', neutral: '#b5b5b5' };

export function StatusChip({ value }: { value: string }) {
  const theme = useTheme();
  const dark = theme.palette.mode === 'dark';
  const kind = (STATUS[value] || { kind: 'neutral' }).kind;
  const s = KIND_STYLE[kind];
  return <Chip size="small" variant="outlined" icon={s.icon} label={value.replace(/_/g, ' ').toLowerCase()}
    sx={{ color: dark ? DARK_TEXT[kind] : s.color, borderColor: dark && kind === 'neutral' ? '#555555' : s.border, textTransform: 'capitalize', bgcolor: 'background.paper' }} />;
}

export interface FieldDef {
  key: string;
  label: string;
  type?: 'text' | 'number' | 'date' | 'time' | 'select' | 'password' | 'datetime-local';
  options?: { value: string | number; label: string }[];
  required?: boolean;
  helper?: string;
}

/** Generic create/edit form dialog driven by field definitions. */
export function FormDialog({ open, title, fields, initial = {}, onClose, onSubmit, submitLabel = 'Save' }: {
  open: boolean; title: string; fields: FieldDef[]; initial?: Record<string, any>; onClose: () => void;
  onSubmit: (values: Record<string, any>) => Promise<boolean | void>; submitLabel?: string;
}) {
  const [values, setValues] = useState<Record<string, any>>(initial);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) setValues(initial); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [open]);
  const missing = fields.some((f) => f.required && (values[f.key] === undefined || values[f.key] === ''));
  return (
    <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>{title}</DialogTitle>
      <DialogContent>
        <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' }, gap: 2, pt: 1 }}>
          {fields.map((f) => (
            <TextField key={f.key} label={f.label} required={f.required} size="small" type={f.type === 'select' ? undefined : f.type || 'text'}
              select={f.type === 'select'} value={values[f.key] === undefined || values[f.key] === null ? '' : values[f.key]} helperText={f.helper}
              InputLabelProps={['date', 'time', 'datetime-local'].includes(f.type || '') ? { shrink: true } : undefined}
              onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}>
              {f.type === 'select' && [<MenuItem key="" value=""><em>None</em></MenuItem>,
                ...(f.options || []).map((o) => <MenuItem key={o.value} value={o.value}>{o.label}</MenuItem>)]}
            </TextField>
          ))}
        </Box>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="contained" disabled={busy || missing} onClick={async () => {
          setBusy(true);
          const clean: Record<string, any> = {};
          for (const [k, v] of Object.entries(values)) if (v !== '' && v !== undefined) clean[k] = v;
          const ok = await onSubmit(clean);
          setBusy(false);
          if (ok !== false) onClose();
        }}>{submitLabel}</Button>
      </DialogActions>
    </Dialog>
  );
}

export function ConfirmDialog({ open, title, text, confirmLabel = 'Confirm', onClose, onConfirm, withComment = false }: {
  open: boolean; title: string; text: React.ReactNode; confirmLabel?: string; onClose: () => void;
  onConfirm: (comment: string) => Promise<unknown> | void; withComment?: boolean;
}) {
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Dialog open={open} onClose={onClose} maxWidth="xs" fullWidth>
      <DialogTitle>{title}</DialogTitle>
      <DialogContent>
        <Typography variant="body2" sx={{ mb: withComment ? 2 : 0 }}>{text}</Typography>
        {withComment && <TextField label="Comment" fullWidth multiline minRows={2} value={comment} onChange={(e) => setComment(e.target.value)} />}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="contained" disabled={busy} onClick={async () => { setBusy(true); await onConfirm(comment); setBusy(false); setComment(''); onClose(); }}>
          {confirmLabel}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/** Client-side CSV export of what is on screen (FR-REP-016). */
export function downloadCsv(filename: string, rows: Record<string, any>[], columns: { key: string; label: string }[]) {
  const esc = (v: unknown) => {
    const s = v === null || v === undefined ? '' : String(v);
    // Leading = + - @ would run as formulas in spreadsheet apps.
    const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
    return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const csv = [columns.map((c) => esc(c.label)).join(','), ...rows.map((r) => columns.map((c) => esc(r[c.key])).join(','))].join('\r\n');
  const url = URL.createObjectURL(new Blob([`﻿${csv}`], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export type ExportFormat = 'csv' | 'xlsx' | 'pdf';

/** Saves rows as CSV, an Excel workbook or a PDF table. The filename's extension is replaced to match. */
export function exportRows(format: ExportFormat, filename: string, rows: Record<string, any>[], columns: { key: string; label: string }[]) {
  const base = filename.replace(/\.(csv|xlsx|pdf)$/i, '');
  if (format === 'csv') { downloadCsv(`${base}.csv`, rows, columns); return; }
  const title = titleFromFilename(base);
  if (format === 'xlsx') {
    saveBlob(`${base}.xlsx`, new Blob([toXlsx(title, columns, rows)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    return;
  }
  const now = new Date();
  const stamp = `${now.toISOString().slice(0, 10)} ${now.toTimeString().slice(0, 5)}`;
  saveBlob(`${base}.pdf`, new Blob([toPdf(title, columns, rows, `ILWMS export, ${stamp}`)], { type: 'application/pdf' }));
}

/** An Export button with a menu of Excel, PDF and CSV. */
export function ExportButton({ onExport, disabled, label = 'Export' }: { onExport: (format: ExportFormat) => void; disabled?: boolean; label?: string }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const pick = (f: ExportFormat) => { setAnchor(null); onExport(f); };
  return (
    <>
      <Button disabled={disabled} endIcon={<ArrowDropDownIcon />} onClick={(e) => setAnchor(e.currentTarget)} aria-haspopup="menu">{label}</Button>
      <Menu anchorEl={anchor} open={!!anchor} onClose={() => setAnchor(null)}>
        <MenuItem onClick={() => pick('xlsx')}>Excel workbook (.xlsx)</MenuItem>
        <MenuItem onClick={() => pick('pdf')}>PDF table (.pdf)</MenuItem>
        <MenuItem onClick={() => pick('csv')}>CSV (.csv)</MenuItem>
      </Menu>
    </>
  );
}

/**
 * A document dialog that prints on its own: everything else on the page is hidden
 * while printing, so "Save as PDF" in the browser produces just the document.
 */
export function PrintDialog({ open, title, onClose, children }: { open: boolean; title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <Dialog open={open} onClose={onClose} maxWidth="md" fullWidth>
      <GlobalStyles styles={{ '@media print': {
        'body *': { visibility: 'hidden' },
        '.print-area, .print-area *': { visibility: 'visible' },
        '.print-area': { position: 'absolute', left: 0, top: 0, width: '100%' },
        '.no-print': { display: 'none !important' },
      } }} />
      <DialogTitle className="no-print">{title}</DialogTitle>
      <DialogContent><Box className="print-area" sx={{ p: 2, bgcolor: '#ffffff', color: '#191919', borderRadius: 1 }}>{children}</Box></DialogContent>
      <DialogActions className="no-print">
        <Button onClick={onClose}>Close</Button>
        <Button variant="contained" onClick={() => window.print()}>Print / save as PDF</Button>
      </DialogActions>
    </Dialog>
  );
}

/** Read-only label/value pairs in two columns. */
export function Facts({ items }: { items: [string, React.ReactNode][] }) {
  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: 'max-content 1fr max-content 1fr' }, columnGap: 2, rowGap: 0.75, mb: 2 }}>
      {items.filter(([, v]) => v !== null && v !== undefined && v !== '').map(([k, v]) => (
        <React.Fragment key={k}>
          <Typography variant="body2" color="text.secondary">{k}</Typography>
          <Typography variant="body2" component="div">{v}</Typography>
        </React.Fragment>
      ))}
    </Box>
  );
}

/** Lower-cases an ENUM value for display: PASS_WITH_FINDINGS -> pass with findings. */
export const label = (v: string | null | undefined) => (v ? v.replace(/_/g, ' ').toLowerCase() : '');
