import React, { useState } from 'react';
import { Alert, Box, Button, Dialog, DialogContent, DialogTitle, Grid, MenuItem, Tab, Tabs, TextField, Typography } from '@mui/material';
import Layout from '../components/Layout';
import { ConfirmDialog, DataTable, FormDialog, Loading, Section, Stat, StatusChip, useLoad, useToast, ExportButton, exportRows } from '../components/ui';
import { get, post, qs, fmtMoney, fmtDateTime } from '../lib/api';
import { useAuth } from '../lib/auth';

function RunDetail({ runId, onChanged }: { runId: number; onChanged: () => void }) {
  const { can, org, user } = useAuth();
  const toast = useToast();
  const cur = org ? org.currency : '';
  const run = useLoad(() => get(`/payroll/runs/${runId}`), [runId]);
  const cost = useLoad(() => get(`/payroll/runs/${runId}/labor-cost`), [runId]);
  const [items, setItems] = useState<{ title: string; rows: any[] } | null>(null);
  const [confirm, setConfirm] = useState<'' | 'approve' | 'return' | 'finalize'>('');
  const [warnings, setWarnings] = useState<any[]>([]);
  const r = run.data;
  const refresh = () => { run.reload(); cost.reload(); onChanged(); };
  return (
    <>
      <Loading loading={run.loading} error={run.error} />
      {r && (
        <>
          <Section title={`Run #${r.id}: period ${r.periodCode} (${r.startDate} to ${r.endDate}), ${r.runType.toLowerCase().replace('_', '-')}`} action={
            <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
              <StatusChip value={r.status} />
              {['DRAFT', 'CALCULATED'].includes(r.status) && can('payroll.calculate') && (
                <Button variant="contained" onClick={() => toast.run(async () => { const x = await post(`/payroll/runs/${r.id}/calculate`); setWarnings(x.warnings || []); refresh(); }, 'Payroll calculated')}>
                  {r.status === 'DRAFT' ? 'Calculate' : 'Recalculate'}
                </Button>)}
              {r.status === 'CALCULATED' && can('payroll.approve') && <Button variant="contained" color="success" disabled={r.calculatedBy === (user && user.id)}
                title={r.calculatedBy === (user && user.id) ? 'You calculated this run; another person must approve it' : ''} onClick={() => setConfirm('approve')}>Approve</Button>}
              {r.status === 'CALCULATED' && can('payroll.approve') && <Button onClick={() => setConfirm('return')}>Return</Button>}
              {r.status === 'APPROVED' && can('payroll.finalize') && <Button variant="contained" color="success" onClick={() => setConfirm('finalize')}>Finalize</Button>}
              {['DRAFT', 'CALCULATED'].includes(r.status) && can('payroll.calculate') && (
                <Button color="error" onClick={() => toast.run(async () => { await post(`/payroll/runs/${r.id}/cancel`); refresh(); }, 'Run cancelled')}>Cancel run</Button>)}
            </Box>}>
            <Grid container spacing={2} sx={{ mb: 1 }}>
              <Grid item xs={6} md={3}><Stat label="Employees" value={r.employeeCount} /></Grid>
              <Grid item xs={6} md={3}><Stat label="Gross pay" value={fmtMoney(r.totalGross)} sub={cur} /></Grid>
              <Grid item xs={6} md={3}><Stat label="Tax + deductions" value={fmtMoney(Number(r.totalTax) + Number(r.totalDeductions))} sub={cur} /></Grid>
              <Grid item xs={6} md={3}><Stat label="Net pay" value={fmtMoney(r.totalNet)} sub={cur} /></Grid>
            </Grid>
            {r.status === 'FINALIZED' && <Alert severity="success" sx={{ mb: 1 }}>Finalized {fmtDateTime(r.finalizedAt)}. Payslips are issued and the run is locked; corrections go through adjustments in a later period.</Alert>}
            {warnings.length > 0 && <Alert severity="warning" sx={{ mb: 1 }}>{warnings.length} warning(s): {warnings.slice(0, 4).map((w) => `employee #${w.employeeId}: ${w.message}`).join('; ')}</Alert>}
            {r.workflow.length > 0 && (
              <Typography variant="caption" color="text.secondary">
                Workflow: {r.workflow.map((w: any) => `${w.decision.toLowerCase()} by ${w.approverName} ${fmtDateTime(w.createdAt)}${w.comments ? ` ("${w.comments}")` : ''}`).join(' · ')}
              </Typography>
            )}
          </Section>
          <Grid container spacing={2}>
            <Grid item xs={12} lg={8}>
              <Section title="Employee pay" action={can('report.export') && r.details.length > 0 && (
                <ExportButton onExport={(f) => exportRows(f, `payroll-${r.periodCode}-run${r.id}.csv`, r.details, [['employeeNo', 'Employee no'], ['firstName', 'First name'], ['lastName', 'Last name'], ['departmentName', 'Department'],
                  ['payBasis', 'Pay basis'], ['basicPay', 'Basic pay'], ['overtimeHours', 'Overtime hours'], ['overtimePay', 'Overtime pay'], ['allowances', 'Allowances'],
                  ['grossPay', 'Gross pay'], ['tax', 'Tax'], ['deductions', 'Deductions'], ['netPay', 'Net pay'], ['workedDays', 'Worked days'], ['absentDays', 'Absent days'],
                  ['unpaidLeaveDays', 'Unpaid leave days']].map(([key, label]) => ({ key, label })))} />)}>
                <Box sx={{ maxHeight: 520, overflow: 'auto' }}>
                  <DataTable rows={r.details} onRowClick={async (d: any) => {
                    const x = await get(`/payroll/details/${d.id}/items`);
                    setItems({ title: `${d.firstName} ${d.lastName} (${d.employeeNo})`, rows: x.data });
                  }} columns={[
                    { key: 'employee', label: 'Employee', render: (d: any) => `${d.lastName}, ${d.firstName}` }, { key: 'payBasis', label: 'Basis' },
                    { key: 'workedDays', label: 'Days', align: 'right' }, { key: 'overtimeHours', label: 'OT h', align: 'right' },
                    { key: 'grossPay', label: 'Gross', align: 'right', render: (d: any) => fmtMoney(d.grossPay) },
                    { key: 'tax', label: 'Tax', align: 'right', render: (d: any) => fmtMoney(d.tax) },
                    { key: 'deductions', label: 'Deductions', align: 'right', render: (d: any) => fmtMoney(d.deductions) },
                    { key: 'netPay', label: 'Net', align: 'right', render: (d: any) => <strong>{fmtMoney(d.netPay)}</strong> }]} />
                </Box>
              </Section>
            </Grid>
            <Grid item xs={12} lg={4}>
              <Section title="Labor cost by department">
                {cost.data && <DataTable rows={cost.data.data} columns={[
                  { key: 'department', label: 'Department' }, { key: 'employees', label: 'People', align: 'right' },
                  { key: 'gross', label: `Gross (${cur})`, align: 'right', render: (x: any) => fmtMoney(x.gross) },
                  { key: 'overtime', label: 'of which OT', align: 'right', render: (x: any) => fmtMoney(x.overtime) }]} />}
              </Section>
            </Grid>
          </Grid>
          <Dialog open={!!items} onClose={() => setItems(null)} maxWidth="sm" fullWidth>
            <DialogTitle>{items && items.title}</DialogTitle>
            <DialogContent>{items && <DataTable rows={items.rows} columns={[{ key: 'name', label: 'Line' }, { key: 'kind', label: 'Kind' },
              { key: 'amount', label: `Amount (${cur})`, align: 'right', render: (x: any) => fmtMoney(x.amount) }]} />}</DialogContent>
          </Dialog>
          <ConfirmDialog open={!!confirm} withComment={confirm !== 'finalize'} onClose={() => setConfirm('')}
            title={confirm === 'finalize' ? 'Finalize payroll' : confirm === 'approve' ? 'Approve payroll' : 'Return payroll to draft'}
            text={confirm === 'finalize' ? `This issues ${r.employeeCount} payslips, charges loan repayments and locks the run permanently. Net total ${fmtMoney(r.totalNet, cur)}.`
              : confirm === 'approve' ? `Approve net pay of ${fmtMoney(r.totalNet, cur)} for ${r.employeeCount} employees?` : 'The payroll officer will be notified to correct and recalculate.'}
            confirmLabel={confirm === 'finalize' ? 'Finalize' : confirm === 'approve' ? 'Approve' : 'Return'}
            onConfirm={(comment) => toast.run(async () => {
              if (confirm === 'finalize') await post(`/payroll/runs/${r.id}/finalize`);
              else await post(`/payroll/runs/${r.id}/approve`, { decision: confirm === 'approve' ? 'APPROVED' : 'RETURNED', comment });
              refresh();
            }, 'Done')} />
        </>
      )}
      {toast.node}
    </>
  );
}

function Runs() {
  const { can } = useAuth();
  const toast = useToast();
  const periods = useLoad(() => get('/payroll/periods'), []);
  const [periodId, setPeriodId] = useState<string>('');
  const [runId, setRunId] = useState<number | null>(null);
  const [newPeriod, setNewPeriod] = useState(false);
  const runs = useLoad(() => get(`/payroll/runs${qs({ periodId })}`), [periodId]);
  return (
    <>
      <Section>
        <Box sx={{ display: 'flex', gap: 1.5, alignItems: 'center', flexWrap: 'wrap' }}>
          <TextField size="small" select label="Period" value={periodId} onChange={(e) => { setPeriodId(e.target.value); setRunId(null); }} sx={{ minWidth: 220 }}>
            <MenuItem value="">All periods</MenuItem>
            {(periods.data ? periods.data.data : []).map((p: any) => <MenuItem key={p.id} value={p.id}>{p.code} ({p.startDate} to {p.endDate})</MenuItem>)}
          </TextField>
          <Box sx={{ flexGrow: 1 }} />
          {can('payroll.configure') && <Button onClick={() => setNewPeriod(true)}>New period</Button>}
          {can('payroll.calculate') && periodId && (
            <Button variant="contained" onClick={() => toast.run(async () => {
              const existing = (runs.data ? runs.data.data : []).some((x: any) => x.runType === 'REGULAR' && x.status !== 'CANCELLED');
              const created = await post('/payroll/runs', { periodId: Number(periodId), runType: existing ? 'OFF_CYCLE' : 'REGULAR' });
              runs.reload(); setRunId(created.id);
            }, 'Payroll run created')}>New run</Button>)}
        </Box>
      </Section>
      <Section title="Payroll runs">
        <Loading loading={runs.loading} error={runs.error} />
        {runs.data && <DataTable rows={runs.data.data} onRowClick={(x: any) => setRunId(x.id)} columns={[
          { key: 'id', label: 'Run' }, { key: 'periodCode', label: 'Period' }, { key: 'runType', label: 'Type' },
          { key: 'employeeCount', label: 'Employees', align: 'right' }, { key: 'totalGross', label: 'Gross', align: 'right', render: (x: any) => fmtMoney(x.totalGross) },
          { key: 'totalNet', label: 'Net', align: 'right', render: (x: any) => fmtMoney(x.totalNet) },
          { key: 'status', label: 'Status', render: (x: any) => <StatusChip value={x.status} /> }]} />}
      </Section>
      {runId && <RunDetail runId={runId} onChanged={runs.reload} />}
      <FormDialog open={newPeriod} title="New payroll period" onClose={() => setNewPeriod(false)}
        fields={[{ key: 'code', label: 'Code', helper: 'Defaults to YYYY-MM' }, { key: 'startDate', label: 'Start', type: 'date', required: true },
          { key: 'endDate', label: 'End', type: 'date', required: true }, { key: 'payDate', label: 'Pay date', type: 'date', required: true }]}
        onSubmit={(v) => toast.run(async () => { await post('/payroll/periods', v); periods.reload(); }, 'Period created')} />
      {toast.node}
    </>
  );
}

function Config() {
  const { can } = useAuth();
  const toast = useToast();
  const comps = useLoad(() => get('/payroll/components?pageSize=500'), []);
  const tax = useLoad(() => get('/payroll/tax-rules?pageSize=500'), []);
  const periods = useLoad(() => get('/payroll/periods'), []);
  const [dlg, setDlg] = useState<'' | 'comp' | 'tax' | 'adj' | 'assign' | 'loan'>('');
  const byNo = async (no: string) => {
    const found = await get(`/employees${qs({ q: no, pageSize: 5 })}`);
    const m = found.data.find((x: any) => x.employeeNo.toUpperCase() === String(no).toUpperCase());
    if (!m) throw new Error(`No employee ${no} in your scope`);
    return m.id;
  };
  return (
    <>
      <Section title="Salary components" action={can('payroll.configure') && (
        <Box sx={{ display: 'flex', gap: 1 }}>
          <Button onClick={() => setDlg('assign')}>Assign to employee</Button><Button variant="contained" onClick={() => setDlg('comp')}>New component</Button>
        </Box>)}>
        {comps.data && <DataTable rows={comps.data.data} columns={[{ key: 'code', label: 'Code' }, { key: 'name', label: 'Name' }, { key: 'kind', label: 'Kind' },
          { key: 'calcMethod', label: 'Method' }, { key: 'defaultValue', label: 'Value', align: 'right', render: (x: any) => `${Number(x.defaultValue)}${x.calcMethod === 'PERCENT_OF_BASIC' ? ' %' : ''}` },
          { key: 'taxable', label: 'Taxable', render: (x: any) => (x.taxable ? 'Yes' : 'No') }]} />}
      </Section>
      <Section title="Income tax brackets (monthly, progressive)" action={can('payroll.configure') && <Button variant="contained" onClick={() => setDlg('tax')}>New bracket</Button>}>
        {tax.data && <DataTable rows={tax.data.data} columns={[{ key: 'name', label: 'Rule' }, { key: 'lowerBound', label: 'Over', align: 'right', render: (x: any) => fmtMoney(x.lowerBound) },
          { key: 'upperBound', label: 'Up to', align: 'right', render: (x: any) => (x.upperBound === null ? 'no limit' : fmtMoney(x.upperBound)) },
          { key: 'rate', label: 'Rate', align: 'right', render: (x: any) => `${(Number(x.rate) * 100).toFixed(2)} %` },
          { key: 'effectiveFrom', label: 'From' }, { key: 'effectiveTo', label: 'To' }]} />}
      </Section>
      <Section title="Adjustments and loans" action={can('payroll.configure') && (
        <Box sx={{ display: 'flex', gap: 1 }}><Button onClick={() => setDlg('loan')}>New loan</Button><Button variant="contained" onClick={() => setDlg('adj')}>Bonus / deduction</Button></Box>)}>
        <Typography variant="body2" color="text.secondary">Bonuses, incentives, one-off deductions and corrections to finalized payroll are entered as adjustments for a period and are included when that period is calculated.</Typography>
      </Section>
      <FormDialog open={dlg === 'comp'} title="New salary component" onClose={() => setDlg('')} initial={{ kind: 'ALLOWANCE', calcMethod: 'FIXED', taxable: 'true' }}
        fields={[{ key: 'code', label: 'Code', required: true }, { key: 'name', label: 'Name', required: true },
          { key: 'kind', label: 'Kind', type: 'select', required: true, options: [{ value: 'ALLOWANCE', label: 'Allowance' }, { value: 'DEDUCTION', label: 'Deduction' }] },
          { key: 'calcMethod', label: 'Method', type: 'select', required: true, options: [{ value: 'FIXED', label: 'Fixed amount' }, { value: 'PERCENT_OF_BASIC', label: '% of basic' }] },
          { key: 'defaultValue', label: 'Amount or percent', required: true },
          { key: 'taxable', label: 'Taxable', type: 'select', options: [{ value: 'true', label: 'Yes' }, { value: 'false', label: 'No (pre-tax deduction / exempt allowance)' }] }]}
        onSubmit={(v) => toast.run(async () => { await post('/payroll/components', v); comps.reload(); }, 'Component created')} />
      <FormDialog open={dlg === 'tax'} title="New tax bracket" onClose={() => setDlg('')}
        fields={[{ key: 'name', label: 'Rule name', required: true }, { key: 'lowerBound', label: 'Income over', required: true }, { key: 'upperBound', label: 'Up to (empty = no limit)' },
          { key: 'rate', label: 'Rate as fraction', required: true, helper: '0.15 = 15%' }, { key: 'effectiveFrom', label: 'Effective from', type: 'date', required: true },
          { key: 'effectiveTo', label: 'Effective to', type: 'date' }]}
        onSubmit={(v) => toast.run(async () => { await post('/payroll/tax-rules', v); tax.reload(); }, 'Bracket saved')} />
      <FormDialog open={dlg === 'assign'} title="Assign component to employee" onClose={() => setDlg('')} initial={{ effectiveFrom: new Date().toISOString().slice(0, 10) }}
        fields={[{ key: 'employeeNo', label: 'Employee number', required: true },
          { key: 'componentId', label: 'Component', type: 'select', required: true, options: (comps.data ? comps.data.data : []).map((c: any) => ({ value: c.id, label: c.name })) },
          { key: 'valueOverride', label: 'Override value (optional)' }, { key: 'effectiveFrom', label: 'Effective from', type: 'date', required: true }]}
        onSubmit={(v) => toast.run(async () => { await post('/payroll/employee-components', { ...v, employeeId: await byNo(v.employeeNo), componentId: Number(v.componentId) }); }, 'Component assigned')} />
      <FormDialog open={dlg === 'adj'} title="Bonus, incentive or deduction" onClose={() => setDlg('')} initial={{ kind: 'EARNING', code: 'BONUS', taxable: 'true' }}
        fields={[{ key: 'employeeNo', label: 'Employee number', required: true },
          { key: 'periodId', label: 'Period', type: 'select', required: true, options: (periods.data ? periods.data.data : []).map((p: any) => ({ value: p.id, label: p.code })) },
          { key: 'kind', label: 'Kind', type: 'select', required: true, options: [{ value: 'EARNING', label: 'Earning' }, { value: 'DEDUCTION', label: 'Deduction' }] },
          { key: 'code', label: 'Code', required: true }, { key: 'description', label: 'Description', required: true }, { key: 'amount', label: 'Amount', required: true },
          { key: 'taxable', label: 'Taxable', type: 'select', options: [{ value: 'true', label: 'Yes' }, { value: 'false', label: 'No' }] }]}
        onSubmit={(v) => toast.run(async () => { await post('/payroll/adjustments', { ...v, employeeId: await byNo(v.employeeNo), periodId: Number(v.periodId) }); }, 'Adjustment saved')} />
      <FormDialog open={dlg === 'loan'} title="New employee loan" onClose={() => setDlg('')} initial={{ startDate: new Date().toISOString().slice(0, 10) }}
        fields={[{ key: 'employeeNo', label: 'Employee number', required: true }, { key: 'principal', label: 'Principal', required: true },
          { key: 'monthlyInstallment', label: 'Monthly installment', required: true }, { key: 'startDate', label: 'First deduction from', type: 'date', required: true }]}
        onSubmit={(v) => toast.run(async () => { await post('/payroll/loans', { ...v, employeeId: await byNo(v.employeeNo) }); }, 'Loan created')} />
      {toast.node}
    </>
  );
}

function Payroll() {
  const [tab, setTab] = useState(0);
  return (
    <>
      <Tabs value={tab} onChange={(_, t) => setTab(t)} sx={{ mb: 2 }}><Tab label="Payroll runs" /><Tab label="Configuration" /></Tabs>
      {tab === 0 ? <Runs /> : <Config />}
    </>
  );
}

export default function Page() {
  return <Layout title="Payroll"><Payroll /></Layout>;
}
