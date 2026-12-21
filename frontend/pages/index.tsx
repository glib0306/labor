import React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { Alert, Box, Button, Grid, List, ListItemButton, ListItemText, Typography } from '@mui/material';
import Layout from '../components/Layout';
import LineChart from '../components/LineChart';
import { Loading, Section, Stat, StatusChip, useLoad } from '../components/ui';
import { get, fmtMoney } from '../lib/api';
import { useAuth } from '../lib/auth';

const PENDING_LINKS: Record<string, { label: string; href: string }> = {
  leave: { label: 'Leave requests', href: '/leave' },
  attendanceCorrections: { label: 'Attendance corrections', href: '/attendance?tab=corrections' },
  overtime: { label: 'Overtime requests', href: '/scheduling?tab=overtime' },
  payroll: { label: 'Payroll runs to approve', href: '/payroll' },
  aiReviews: { label: 'AI outputs to review', href: '/ai' },
  recruitmentRequests: { label: 'Recruitment requests', href: '/recruitment' },
  trainingRequests: { label: 'Training requests', href: '/training' },
  safetyActionsToVerify: { label: 'Safety actions to verify', href: '/safety' },
  workLogsToVerify: { label: 'Work log entries to verify', href: '/productivity' },
  tasksToVerify: { label: 'Completed tasks to verify', href: '/productivity' },
  reviewsToEvaluate: { label: 'Performance reviews to complete', href: '/performance' },
  promotions: { label: 'Promotion recommendations', href: '/performance' },
  contractorPayments: { label: 'Contractor payments to approve', href: '/contractors' },
};

/** A compact list of headline figures for one module, linking to it. */
function ModuleCard({ title, href, rows }: { title: string; href: string; rows: [string, React.ReactNode, boolean?][] }) {
  return (
    <Section title={title} action={<Link href={href} passHref><Button component="a" size="small">Open</Button></Link>}>
      {rows.map(([k, v, alert]) => (
        <Box key={k} sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', py: 0.5, borderBottom: 1, borderColor: 'divider' }}>
          <Typography variant="body2" color="text.secondary">{k}</Typography>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            {alert && <StatusChip value="OVERDUE" />}
            <Typography variant="body1" sx={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{v}</Typography>
          </Box>
        </Box>
      ))}
    </Section>
  );
}

function Dashboard() {
  const { org } = useAuth();
  const { data: d, loading, error } = useLoad(() => get('/dashboard'), []);
  return (
    <>
      <Loading loading={loading} error={error} />
      {d && (
        <>
          {d.today.processed === 0 && (
            <Alert severity="info" sx={{ mb: 2 }}>
              Attendance for {d.date} has not been processed yet, so today&apos;s counts are empty. Process it under Attendance.
            </Alert>
          )}
          <Grid container spacing={2} sx={{ mb: 2 }}>
            <Grid item xs={6} md={2}><Stat label="Active employees" value={d.employees.active} sub={`${d.employees.total} on payroll`} /></Grid>
            <Grid item xs={6} md={2}><Stat label="Present today" value={d.today.present} /></Grid>
            <Grid item xs={6} md={2}><Stat label="Absent today" value={d.today.absent} /></Grid>
            <Grid item xs={6} md={2}><Stat label="Late arrivals" value={d.today.late} /></Grid>
            <Grid item xs={6} md={2}><Stat label="On leave" value={d.today.onLeave} /></Grid>
            <Grid item xs={6} md={2}><Stat label="Overtime this month" value={`${d.overtimeHoursThisMonth.toFixed(0)} h`} /></Grid>
          </Grid>
          <Grid container spacing={2}>
            <Grid item xs={12} lg={8}>
              <Section title="Attendance, last 30 days">
                <LineChart data={d.attendanceTrend} xKey="date" yMin={0}
                  series={[{ key: 'present', label: 'Present' }, { key: 'absent', label: 'Absent' }, { key: 'late', label: 'Late' }]} />
              </Section>
              {d.productivity && (
                <Section title="Productivity, last 8 weeks" action={<Link href="/productivity" passHref><Button component="a" size="small">Open</Button></Link>}>
                  <LineChart data={d.productivity.weekly.map((w: any) => ({ ...w, week: w.week.slice(5) }))} xKey="week" height={200} yFormat={(v) => `${Math.round(v)}%`}
                    series={[{ key: 'efficiencyPct', label: 'Efficiency' }, { key: 'qualityPct', label: 'First-pass quality' }]} />
                  <Typography variant="caption" color="text.secondary">
                    Verified work only, by week starting. Last 4 weeks: {Math.round(d.productivity.last4Weeks.hours)} hours, efficiency {d.productivity.last4Weeks.efficiencyPct === null ? '-' : `${d.productivity.last4Weeks.efficiencyPct}%`}.
                  </Typography>
                </Section>
              )}
              {d.staffingForecast && (
                <Section title="Staffing forecast, next 7 days" action={<StatusChip value={d.staffingForecast.reviewStatus} />}>
                  <LineChart data={d.staffingForecast.forecast} xKey="date" yMin={0} series={[{ key: 'value', label: 'Forecast present', dashed: true }]}
                    band={{ low: 'low', high: 'high', label: '80% range' }} height={180} />
                  <Typography variant="caption" color="text.secondary">
                    Model version {d.staffingForecast.version}. AI output is advisory and needs human review.
                  </Typography>
                </Section>
              )}
            </Grid>
            <Grid item xs={12} lg={4}>
              <Section title="Pending approvals">
                {Object.values(d.pendingApprovals).every((n) => !Number(n)) ? (
                  <Typography variant="body2" color="text.secondary">Nothing waiting for you.</Typography>
                ) : (
                  <List dense disablePadding>
                    {Object.entries(d.pendingApprovals).filter(([k, n]) => PENDING_LINKS[k] && Number(n) > 0).map(([k, n]) => (
                      <Link key={k} href={PENDING_LINKS[k].href} passHref>
                        <ListItemButton component="a">
                          <ListItemText primary={PENDING_LINKS[k].label} />
                          <Typography variant="h6" sx={{ fontVariantNumeric: 'tabular-nums' }}>{n as number}</Typography>
                        </ListItemButton>
                      </Link>
                    ))}
                  </List>
                )}
              </Section>
              {d.laborCost && (
                <Section title="Latest payroll">
                  <Typography variant="body2" color="text.secondary">Period {d.laborCost.period}</Typography>
                  <Typography variant="h5" sx={{ fontWeight: 600, my: 0.5 }}>{fmtMoney(d.laborCost.totalGross, org ? org.currency : '')}</Typography>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                    <Typography variant="caption" color="text.secondary">Gross labor cost, {d.laborCost.employeeCount} employees</Typography>
                    <StatusChip value={d.laborCost.status} />
                  </Box>
                </Section>
              )}
              {d.productivity && (
                <ModuleCard title="Tasks and work orders" href="/projects" rows={[
                  ['Open work orders', d.productivity.openWorkOrders], ['Open tasks', d.productivity.openTasks],
                  ['Overdue tasks', d.productivity.overdueTasks, d.productivity.overdueTasks > 0]]} />
              )}
              {d.performance && d.performance.cycle && (
                <ModuleCard title={`Performance: ${d.performance.cycle.name}`} href="/performance" rows={[
                  ['Reviews completed', `${d.performance.completed} of ${d.performance.reviews}`], ['Waiting for self-assessment', d.performance.selfAssessment],
                  ['Waiting for the reviewer', d.performance.supervisorReview], ['Average score', d.performance.averageScore === null ? '-' : `${d.performance.averageScore} / 5`]]} />
              )}
              {d.contractors && (
                <ModuleCard title="Contractors" href="/contractors" rows={[
                  ['Active contractors', d.contractors.activeContractors], ['On site now', d.contractors.onSite],
                  ['Agreements ending in 30 days', d.contractors.agreementsExpiring], ['Agreements expired', d.contractors.agreementsExpired, d.contractors.agreementsExpired > 0]]} />
              )}
              {d.safety && (
                <ModuleCard title="Occupational safety" href="/safety" rows={[
                  ['Days since a lost-time injury', d.safety.daysSinceLostTimeInjury === null ? 'None recorded' : d.safety.daysSinceLostTimeInjury],
                  ['Incidents, last 30 days', d.safety.incidentsLast30Days], ['Near misses, last 30 days', d.safety.nearMissesLast30Days],
                  ['Open incidents', d.safety.openIncidents], ['High or critical risks', d.safety.highRisks],
                  ['Overdue corrective actions', d.safety.overdueActions, d.safety.overdueActions > 0]]} />
              )}
              {d.training && (
                <ModuleCard title="Training" href="/training" rows={[
                  ['Attendance, last 90 days', d.training.completionRate90Days === null ? '-' : `${d.training.completionRate90Days}%`],
                  ['Upcoming sessions', d.training.upcomingSessions], ['Certificates expiring in 60 days', d.training.certificatesExpiringSoon],
                  ['Certificates expired', d.training.certificatesExpired, d.training.certificatesExpired > 0]]} />
              )}
              {d.recruitment && (
                <ModuleCard title="Recruitment" href="/recruitment" rows={[
                  ['Open vacancies', `${d.recruitment.openVacancies} (${d.recruitment.openings} openings)`], ['Candidates in progress', d.recruitment.activeCandidates],
                  ['Offers awaiting an answer', d.recruitment.offersOut], ['Hired, last 90 days', d.recruitment.hiredLast90Days]]} />
              )}
            </Grid>
          </Grid>
        </>
      )}
    </>
  );
}

function Gate() {
  const { can } = useAuth();
  const router = useRouter();
  const allowed = can('report.read');
  React.useEffect(() => { if (!allowed) router.replace('/self-service'); }, [allowed, router]);
  return allowed ? <Dashboard /> : null;
}

export default function Page() {
  return <Layout title="Dashboard"><Gate /></Layout>;
}
