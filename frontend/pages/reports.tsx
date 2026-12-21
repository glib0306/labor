import React, { useState } from 'react';
import { Box, Button, Grid, TextField } from '@mui/material';
import Layout from '../components/Layout';
import LineChart from '../components/LineChart';
import Bars from '../components/Bars';
import { DataTable, Loading, Section, Stat, useLoad, ExportButton, exportRows, label } from '../components/ui';
import { get, qs, today, addDays, fmtMoney } from '../lib/api';
import { useAuth } from '../lib/auth';

function Reports() {
  const { can, org } = useAuth();
  const [from, setFrom] = useState(addDays(today(), -30));
  const [to, setTo] = useState(addDays(today(), -1));
  const wf = useLoad(() => get('/analytics/workforce'), []);
  const att = useLoad(() => (can('attendance.read') ? get(`/analytics/attendance${qs({ from, to })}`) : Promise.resolve(null)), [from, to]);
  const cost = useLoad(() => (can('payroll.read') ? get('/analytics/labor-cost') : Promise.resolve(null)), []);
  // Module reports cover the same date range as the filter above.
  const rec = useLoad(() => (can('recruitment.read') ? get(`/recruitment/report${qs({ from, to })}`) : Promise.resolve(null)), [from, to]);
  const trn = useLoad(() => (can('training.read') ? get(`/training/report${qs({ from, to })}`) : Promise.resolve(null)), [from, to]);
  const saf = useLoad(() => (can('safety.read') ? get(`/safety/report${qs({ from, to })}`) : Promise.resolve(null)), [from, to]);
  const prd = useLoad(() => (can('productivity.read') ? get(`/productivity/summary${qs({ from, to, groupBy: 'department' })}`) : Promise.resolve(null)), [from, to]);
  const perf = useLoad(() => (can('performance.read') ? get('/performance/report') : Promise.resolve(null)), []);
  const con = useLoad(() => (can('contractor.read') ? get(`/contractors-report${qs({ from, to })}`) : Promise.resolve(null)), [from, to]);
  const pct = (v: number | null) => (v === null || v === undefined ? '-' : `${v}%`);
  const toRows = (o: Record<string, number>) => Object.entries(o).map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n);
  const rate = att.data ? att.data.data.filter((d: any) => d.scheduled > 0).map((d: any) => ({ date: d.date, absence: d.absenceRate })) : [];
  return (
    <>
      <Section>
        <Box sx={{ display: 'flex', gap: 1.5, alignItems: 'center' }}>
          <TextField size="small" type="date" label="From" InputLabelProps={{ shrink: true }} value={from} onChange={(e) => setFrom(e.target.value)} />
          <TextField size="small" type="date" label="To" InputLabelProps={{ shrink: true }} value={to} onChange={(e) => setTo(e.target.value)} />
          {[7, 30, 90].map((n) => <Button key={n} size="small" onClick={() => { setTo(addDays(today(), -1)); setFrom(addDays(today(), -n)); }}>Last {n} days</Button>)}
        </Box>
      </Section>
      <Loading loading={wf.loading} error={wf.error} />
      {wf.data && (
        <Grid container spacing={2}>
          <Grid item xs={12} md={6}><Section title="Headcount by department"><Bars rows={wf.data.byDepartment} /></Section></Grid>
          <Grid item xs={12} md={6}><Section title="Headcount by employment category"><Bars rows={wf.data.byCategory} /></Section></Grid>
        </Grid>
      )}
      {att.data && (
        <Section title="Absence rate" action={can('report.export') && <ExportButton onExport={(f) => exportRows(f, `attendance-${from}-${to}.csv`, att.data.data,
          [{ key: 'date', label: 'Date' }, { key: 'scheduled', label: 'Scheduled' }, { key: 'present', label: 'Present' }, { key: 'absent', label: 'Absent' }])} />}>
          <LineChart data={rate} xKey="date" yMin={0} series={[{ key: 'absence', label: 'Absence rate' }]} yFormat={(v) => `${(v * 100).toFixed(1)}%`} />
        </Section>
      )}
      {cost.data && (
        <Section title={`Gross labor cost by period and department (${org ? org.currency : ''})`} action={can('report.export') && (
          <ExportButton onExport={(f) => exportRows(f, 'labor-cost.csv', cost.data.data, [{ key: 'period', label: 'Period' }, { key: 'department', label: 'Department' },
            { key: 'gross', label: 'Gross' }, { key: 'overtime', label: 'Overtime' }])} />)}>
          <DataTable rows={cost.data.data} empty="No calculated payroll yet" columns={[{ key: 'period', label: 'Period' }, { key: 'department', label: 'Department' },
            { key: 'gross', label: 'Gross', align: 'right', render: (r: any) => fmtMoney(r.gross) }, { key: 'overtime', label: 'Overtime pay', align: 'right', render: (r: any) => fmtMoney(r.overtime) }]} />
        </Section>
      )}
      {saf.data && (
        <Section title="Occupational safety" action={can('report.export') && (
          <ExportButton onExport={(f) => exportRows(f, `safety-incidents-${from}-${to}.csv`, saf.data.incidents.byMonth,
            [{ key: 'month', label: 'Month' }, { key: 'accidents', label: 'Accidents' }, { key: 'nearMisses', label: 'Near misses' }, { key: 'other', label: 'Other incidents' }])} />)}>
          <Grid container spacing={2} sx={{ mb: 2 }}>
            <Grid item xs={6} md={2}><Stat label="Incidents" value={saf.data.incidents.total} sub={`${saf.data.incidents.open} still open`} /></Grid>
            <Grid item xs={6} md={2}><Stat label="Recordable injuries" value={saf.data.recordableInjuries} /></Grid>
            <Grid item xs={6} md={2}><Stat label="Lost-time injuries" value={saf.data.lostTimeInjuries} sub={`${saf.data.lostDays} days lost`} /></Grid>
            <Grid item xs={6} md={2}><Stat label="LTIFR" value={saf.data.rates.ltifr === null ? '-' : saf.data.rates.ltifr} sub={`per 1,000,000 of ${saf.data.hoursWorked.toLocaleString()} hours`} /></Grid>
            <Grid item xs={6} md={2}><Stat label="TRIR" value={saf.data.rates.trir === null ? '-' : saf.data.rates.trir} sub="per 200,000 hours" /></Grid>
            <Grid item xs={6} md={2}><Stat label="Safety training coverage" value={pct(saf.data.safetyTraining.coverage)} sub={`${saf.data.safetyTraining.expiringSoon} expiring soon`} /></Grid>
          </Grid>
          {saf.data.incidents.byMonth.length > 0 && (
            <LineChart data={saf.data.incidents.byMonth} xKey="month" yMin={0} height={200}
              series={[{ key: 'accidents', label: 'Accidents' }, { key: 'nearMisses', label: 'Near misses' }, { key: 'other', label: 'Other incidents' }]} />
          )}
          <Grid container spacing={2} sx={{ mt: 1 }}>
            <Grid item xs={12} md={4}><Box sx={{ fontWeight: 600, fontSize: 14, mb: 1 }}>By type</Box><Bars rows={toRows(saf.data.incidents.byType)} /></Grid>
            <Grid item xs={12} md={4}><Box sx={{ fontWeight: 600, fontSize: 14, mb: 1 }}>By department</Box><Bars rows={toRows(saf.data.incidents.byDepartment)} /></Grid>
            <Grid item xs={12} md={4}><Box sx={{ fontWeight: 600, fontSize: 14, mb: 1 }}>Open hazards by risk level</Box>
              <Bars rows={['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'].map((k) => ({ name: k, n: saf.data.openHazards[k] }))} /></Grid>
          </Grid>
        </Section>
      )}
      {trn.data && (
        <Section title="Training" action={can('report.export') && (
          <ExportButton onExport={(f) => exportRows(f, `training-${from}-${to}.csv`, trn.data.courses, [{ key: 'code', label: 'Code' }, { key: 'title', label: 'Course' },
            { key: 'sessions', label: 'Sessions' }, { key: 'attended', label: 'Attended' }, { key: 'attendanceRate', label: 'Attendance %' },
            { key: 'passRate', label: 'Pass %' }, { key: 'hours', label: 'Training hours' }])} />)}>
          <Grid container spacing={2} sx={{ mb: 2 }}>
            <Grid item xs={6} md={3}><Stat label="Training hours" value={trn.data.totals.hours} sub={`${trn.data.totals.attended} attendances, ${trn.data.totals.sessions} sessions`} /></Grid>
            <Grid item xs={6} md={3}><Stat label="Attendance rate" value={pct(trn.data.totals.attendanceRate)} /></Grid>
            <Grid item xs={6} md={3}><Stat label="Pass rate" value={pct(trn.data.totals.passRate)} /></Grid>
            <Grid item xs={6} md={3}><Stat label="Certificates expiring / expired" value={`${trn.data.certificates.EXPIRING} / ${trn.data.certificates.EXPIRED}`} sub="active employees, today" /></Grid>
          </Grid>
          <DataTable rows={trn.data.courses} empty="No training in this period" columns={[{ key: 'title', label: 'Course' }, { key: 'category', label: 'Category', render: (r: any) => label(r.category) },
            { key: 'sessions', label: 'Sessions', align: 'right' }, { key: 'attended', label: 'Attended', align: 'right' },
            { key: 'attendanceRate', label: 'Attendance', align: 'right', render: (r: any) => pct(r.attendanceRate) },
            { key: 'passRate', label: 'Pass rate', align: 'right', render: (r: any) => pct(r.passRate) }, { key: 'hours', label: 'Hours', align: 'right' }]} />
        </Section>
      )}
      {rec.data && (
        <Section title="Recruitment" action={can('report.export') && (
          <ExportButton onExport={(f) => exportRows(f, `recruitment-${from}-${to}.csv`, rec.data.vacancies, [{ key: 'code', label: 'Vacancy' }, { key: 'title', label: 'Title' },
            { key: 'status', label: 'Status' }, { key: 'openings', label: 'Openings' }, { key: 'applications', label: 'Applications' }, { key: 'hired', label: 'Hired' }])} />)}>
          <Grid container spacing={2} sx={{ mb: 2 }}>
            <Grid item xs={6} md={3}><Stat label="Hires" value={rec.data.hires} sub={rec.data.averageDaysToHire === null ? undefined : `${rec.data.averageDaysToHire} days from application to hire on average`} /></Grid>
            <Grid item xs={6} md={3}><Stat label="Offer acceptance" value={pct(rec.data.offers.acceptanceRate)} sub={`${rec.data.offers.accepted} accepted, ${rec.data.offers.declined} declined, ${rec.data.offers.pending} pending`} /></Grid>
            <Grid item xs={6} md={3}><Stat label="Open vacancies" value={rec.data.openVacancies} sub={`${rec.data.pendingRequests} requests awaiting approval`} /></Grid>
            <Grid item xs={6} md={3}><Stat label="Onboarding tasks pending" value={rec.data.onboardingPending} /></Grid>
          </Grid>
          <Grid container spacing={2}>
            <Grid item xs={12} md={5}><Box sx={{ fontWeight: 600, fontSize: 14, mb: 1 }}>Applications by current stage</Box>
              <Bars rows={Object.entries(rec.data.stages).map(([name, n]) => ({ name, n }))} /></Grid>
            <Grid item xs={12} md={7}>
              <DataTable rows={rec.data.vacancies} empty="No vacancies" columns={[{ key: 'code', label: 'Vacancy' }, { key: 'title', label: 'Title' },
                { key: 'openings', label: 'Openings', align: 'right' }, { key: 'applications', label: 'Applications', align: 'right' },
                { key: 'hired', label: 'Hired', align: 'right', render: (r: any) => Number(r.hired || 0) }]} />
            </Grid>
          </Grid>
        </Section>
      )}
      {prd.data && (
        <Section title="Productivity by department (verified work)" action={can('report.export') && (
          <ExportButton onExport={(f) => exportRows(f, `productivity-${from}-${to}.csv`, prd.data.groups, [{ key: 'name', label: 'Department' }, { key: 'hours', label: 'Hours' },
            { key: 'goodQuantity', label: 'Good output' }, { key: 'efficiencyPct', label: 'Efficiency %' }, { key: 'qualityPct', label: 'Quality %' }, { key: 'laborCost', label: 'Labor cost' }])} />)}>
          <Grid container spacing={2} sx={{ mb: 2 }}>
            <Grid item xs={6} md={3}><Stat label="Hours worked" value={Math.round(prd.data.totals.hours)} sub={`${prd.data.totals.entries} verified entries`} /></Grid>
            <Grid item xs={6} md={3}><Stat label="Efficiency" value={pct(prd.data.totals.efficiencyPct)} sub="earned over worked hours" /></Grid>
            <Grid item xs={6} md={3}><Stat label="First-pass quality" value={pct(prd.data.totals.qualityPct)} /></Grid>
            <Grid item xs={6} md={3}><Stat label="Overdue tasks" value={prd.data.tasks.overdue} sub={`${prd.data.tasks.open} open`} /></Grid>
          </Grid>
          <DataTable rows={prd.data.groups} empty="No verified work in this period" columns={[{ key: 'name', label: 'Department' }, { key: 'hours', label: 'Hours', align: 'right' },
            { key: 'goodQuantity', label: 'Good output', align: 'right', render: (r: any) => Math.round(r.goodQuantity) },
            { key: 'efficiencyPct', label: 'Efficiency', align: 'right', render: (r: any) => pct(r.efficiencyPct) }, { key: 'qualityPct', label: 'Quality', align: 'right', render: (r: any) => pct(r.qualityPct) },
            ...(prd.data.costShown ? [{ key: 'laborCost', label: 'Labor cost', align: 'right' as const, render: (r: any) => (r.laborCost === null ? '-' : fmtMoney(r.laborCost)) }] : [])]} />
        </Section>
      )}
      {perf.data && perf.data.cycle && (
        <Section title={`Performance: ${perf.data.cycle.name}`}>
          <Grid container spacing={2}>
            <Grid item xs={6} md={3}><Stat label="Reviews completed" value={pct(perf.data.completionPct)} sub={`${perf.data.reviews} reviews`} /></Grid>
            <Grid item xs={6} md={3}><Stat label="Average score" value={perf.data.averageScore === null ? '-' : perf.data.averageScore} sub="out of 5" /></Grid>
            <Grid item xs={12} md={6}><Box sx={{ fontWeight: 600, fontSize: 14, mb: 1 }}>Ratings</Box>
              <Bars rows={Object.entries(perf.data.ratings).map(([name, n]) => ({ name, n }))} /></Grid>
          </Grid>
        </Section>
      )}
      {con.data && (
        <Section title="Contractors" action={can('report.export') && (
          <ExportButton onExport={(f) => exportRows(f, `contractors-${from}-${to}.csv`, con.data.byContractor, [{ key: 'name', label: 'Contractor' }, { key: 'workerDays', label: 'Worker-days' },
            { key: 'hours', label: 'Hours on site' }, { key: 'paid', label: 'Approved or paid' }])} />)}>
          <DataTable rows={con.data.byContractor} columns={[{ key: 'name', label: 'Contractor' }, { key: 'workerDays', label: 'Worker-days', align: 'right' },
            { key: 'hours', label: 'Hours on site', align: 'right' }, { key: 'paid', label: 'Approved or paid', align: 'right', render: (r: any) => fmtMoney(r.paid, org ? org.currency : '') }]} />
        </Section>
      )}
    </>
  );
}

export default function Page() {
  return <Layout title="Reports and Analytics"><Reports /></Layout>;
}
