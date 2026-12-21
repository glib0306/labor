import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import {
  AppBar, Badge, Box, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, Divider, Drawer, IconButton,
  List, ListItemButton, ListItemIcon, ListItemText, ListSubheader, Menu, MenuItem, Select, TextField, Toolbar, Tooltip, Typography, Alert,
} from '@mui/material';
import DashboardIcon from '@mui/icons-material/Dashboard';
import AccountTreeIcon from '@mui/icons-material/AccountTree';
import PeopleIcon from '@mui/icons-material/People';
import PersonSearchIcon from '@mui/icons-material/PersonSearch';
import AccessTimeIcon from '@mui/icons-material/AccessTime';
import CalendarMonthIcon from '@mui/icons-material/CalendarMonth';
import BeachAccessIcon from '@mui/icons-material/BeachAccess';
import PaymentsIcon from '@mui/icons-material/Payments';
import TaskAltIcon from '@mui/icons-material/TaskAlt';
import WorkIcon from '@mui/icons-material/Work';
import StarIcon from '@mui/icons-material/Star';
import SchoolIcon from '@mui/icons-material/School';
import HealthAndSafetyIcon from '@mui/icons-material/HealthAndSafety';
import EngineeringIcon from '@mui/icons-material/Engineering';
import BadgeIcon from '@mui/icons-material/Badge';
import PsychologyIcon from '@mui/icons-material/Psychology';
import AssessmentIcon from '@mui/icons-material/Assessment';
import SettingsIcon from '@mui/icons-material/Settings';
import NotificationsIcon from '@mui/icons-material/Notifications';
import AccountCircleIcon from '@mui/icons-material/AccountCircle';
import DarkModeIcon from '@mui/icons-material/DarkMode';
import LightModeIcon from '@mui/icons-material/LightMode';
import { useColorMode } from '../lib/colorMode';
import MfaDialog from './MfaDialog';
import { useAuth } from '../lib/auth';
import { post, ApiError } from '../lib/api';

const DRAWER = 248;

interface NavItem { label: string; href: string; icon: React.ReactNode; perms?: string[]; planned?: boolean }

// Main navigation in the order of SRS 12.2. Modules not built yet are shown as planned.
const NAV: NavItem[] = [
  { label: 'Dashboard', href: '/', icon: <DashboardIcon />, perms: ['report.read'] },
  { label: 'Organization', href: '/organization', icon: <AccountTreeIcon />, perms: ['org.read'] },
  { label: 'Human Resources', href: '/employees', icon: <PeopleIcon />, perms: ['employee.read'] },
  { label: 'Recruitment', href: '/recruitment', icon: <PersonSearchIcon />, perms: ['recruitment.read', 'recruitment.request'] },
  { label: 'Attendance', href: '/attendance', icon: <AccessTimeIcon />, perms: ['attendance.read', 'attendance.correct.approve'] },
  { label: 'Workforce Scheduling', href: '/scheduling', icon: <CalendarMonthIcon />, perms: ['schedule.read'] },
  { label: 'Leave Management', href: '/leave', icon: <BeachAccessIcon />, perms: ['leave.read'] },
  { label: 'Payroll', href: '/payroll', icon: <PaymentsIcon />, perms: ['payroll.read'] },
  { label: 'Tasks and Productivity', href: '/productivity', icon: <TaskAltIcon />, perms: ['productivity.read'] },
  { label: 'Projects and Work Orders', href: '/projects', icon: <WorkIcon />, perms: ['productivity.read'] },
  { label: 'Performance Evaluation', href: '/performance', icon: <StarIcon />, perms: ['performance.read', 'performance.review', 'performance.manage'] },
  { label: 'Training and Qualifications', href: '/training', icon: <SchoolIcon />, perms: ['training.read'] },
  { label: 'Occupational Safety', href: '/safety', icon: <HealthAndSafetyIcon />, perms: ['safety.read'] },
  { label: 'Contractor Management', href: '/contractors', icon: <EngineeringIcon />, perms: ['contractor.read', 'contractor.gate'] },
  { label: 'Employee Self-Service', href: '/self-service', icon: <BadgeIcon />, perms: ['self.service'] },
  { label: 'AI Intelligence', href: '/ai', icon: <PsychologyIcon />, perms: ['ai.use'] },
  { label: 'Reports and Analytics', href: '/reports', icon: <AssessmentIcon />, perms: ['report.read'] },
  { label: 'System Administration', href: '/admin', icon: <SettingsIcon />, perms: ['user.manage', 'audit.read', 'system.admin'] },
];

function ChangePasswordDialog({ open, forced, onClose }: { open: boolean; forced: boolean; onClose: () => void }) {
  const { reload } = useAuth();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setError('');
    if (next !== confirm) return setError('The new passwords do not match');
    setBusy(true);
    try {
      await post('/auth/change-password', { currentPassword: current, newPassword: next });
      await reload();
      setCurrent(''); setNext(''); setConfirm('');
      onClose();
    } catch (e) {
      setError((e as ApiError).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onClose={forced ? undefined : onClose} maxWidth="xs" fullWidth>
      <DialogTitle>{forced ? 'Set a new password' : 'Change password'}</DialogTitle>
      <DialogContent>
        {forced && <Alert severity="info" sx={{ mb: 2 }}>Your password is temporary. Choose a new one to continue.</Alert>}
        {error && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}
        <TextField label="Current password" type="password" fullWidth margin="dense" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" />
        <TextField label="New password" type="password" fullWidth margin="dense" value={next} onChange={(e) => setNext(e.target.value)}
          helperText="At least 10 characters, with letters and digits" autoComplete="new-password" />
        <TextField label="Repeat new password" type="password" fullWidth margin="dense" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" />
      </DialogContent>
      <DialogActions>
        {!forced && <Button onClick={onClose}>Cancel</Button>}
        <Button variant="contained" onClick={submit} disabled={busy || !current || !next}>Save password</Button>
      </DialogActions>
    </Dialog>
  );
}

export default function Layout({ title, children }: { title: string; children: React.ReactNode }) {
  const { ready, user, orgs, org, setOrg, can, logout, notices, unread, markAllRead } = useAuth();
  const colorMode = useColorMode();
  const router = useRouter();
  const [noticeAnchor, setNoticeAnchor] = useState<HTMLElement | null>(null);
  const [userAnchor, setUserAnchor] = useState<HTMLElement | null>(null);
  const [pwOpen, setPwOpen] = useState(false);
  const [mfaOpen, setMfaOpen] = useState(false);

  useEffect(() => {
    if (ready && !user) router.replace('/login');
  }, [ready, user, router]);

  if (!ready || !user) {
    return <Box sx={{ display: 'grid', placeItems: 'center', height: '100vh' }}><CircularProgress /></Box>;
  }
  const visible = NAV.filter((n) => n.planned || !n.perms || can(...n.perms));
  // A page reached by typing its address gets the same check as the menu; the API enforces it again.
  // The dashboard ('/') is exempt: it sends users without report access on to self-service.
  const page = router.pathname === '/employee' ? NAV.find((n) => n.href === '/employees') : NAV.find((n) => n.href === router.pathname && n.href !== '/');
  const allowed = !page || !page.perms || can(...page.perms);

  return (
    <Box sx={{ display: 'flex' }}>
      <AppBar position="fixed" sx={{ zIndex: (t) => t.zIndex.drawer + 1 }}>
        <Toolbar sx={{ gap: 2 }}>
          <Typography variant="h6" noWrap sx={{ fontWeight: 600 }}>ILWMS</Typography>
          <Typography variant="body2" sx={{ opacity: 0.8, display: { xs: 'none', md: 'block' } }}>Integrated Labor and Workforce Management</Typography>
          <Box sx={{ flexGrow: 1 }} />
          {orgs.length > 0 && (
            <Select size="small" value={org ? org.id : ''} onChange={(e) => { setOrg(Number(e.target.value)); router.replace(router.asPath); }}
              sx={{ bgcolor: 'rgba(255,255,255,0.15)', color: 'inherit', minWidth: 200, '.MuiSvgIcon-root': { color: 'inherit' } }}
              inputProps={{ 'aria-label': 'Organization' }}>
              {orgs.map((o) => <MenuItem key={o.id} value={o.id}>{o.name}</MenuItem>)}
            </Select>
          )}
          <Tooltip title={colorMode.mode === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}>
            <IconButton color="inherit" onClick={() => colorMode.setSetting(colorMode.mode === 'dark' ? 'light' : 'dark')}
              aria-label={colorMode.mode === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}>
              {colorMode.mode === 'dark' ? <LightModeIcon /> : <DarkModeIcon />}
            </IconButton>
          </Tooltip>
          <Tooltip title="Notifications">
            <IconButton color="inherit" onClick={(e) => setNoticeAnchor(e.currentTarget)} aria-label={`${unread} unread notifications`}>
              <Badge badgeContent={unread} color="error"><NotificationsIcon /></Badge>
            </IconButton>
          </Tooltip>
          <Button color="inherit" startIcon={<AccountCircleIcon />} onClick={(e) => setUserAnchor(e.currentTarget)} sx={{ textTransform: 'none' }}>
            {user.displayName}
          </Button>
        </Toolbar>
      </AppBar>
      <Menu anchorEl={noticeAnchor} open={!!noticeAnchor} onClose={() => setNoticeAnchor(null)} PaperProps={{ sx: { width: 380, maxHeight: 480 } }}>
        <Box sx={{ px: 2, py: 1, display: 'flex', alignItems: 'center' }}>
          <Typography variant="subtitle2" sx={{ flexGrow: 1 }}>Notifications</Typography>
          <Button size="small" onClick={markAllRead} disabled={!unread}>Mark all read</Button>
        </Box>
        <Divider />
        {notices.length === 0 && <MenuItem disabled>No notifications</MenuItem>}
        {notices.slice(0, 30).map((n) => (
          <MenuItem key={n.id} onClick={() => { setNoticeAnchor(null); if (n.link) router.push(n.link); }} sx={{ whiteSpace: 'normal', alignItems: 'flex-start', fontWeight: n.readAt ? 400 : 600 }}>
            <Box>
              <Typography variant="body2" sx={{ fontWeight: 'inherit' }}>{n.title}</Typography>
              {n.body && <Typography variant="caption" color="text.secondary">{n.body}</Typography>}
            </Box>
          </MenuItem>
        ))}
      </Menu>
      <Menu anchorEl={userAnchor} open={!!userAnchor} onClose={() => setUserAnchor(null)}>
        <MenuItem disabled>{user.roles.join(', ')}</MenuItem>
        <MenuItem onClick={() => { setUserAnchor(null); setPwOpen(true); }}>Change password</MenuItem>
        <MenuItem onClick={() => { setUserAnchor(null); setMfaOpen(true); }}>Two-step sign-in: {user.mfaEnabled ? 'on' : 'off'}</MenuItem>
        <MenuItem selected={colorMode.setting === 'system'} onClick={() => { setUserAnchor(null); colorMode.setSetting('system'); }}>Colors: follow the system</MenuItem>
        <MenuItem onClick={() => { setUserAnchor(null); logout(); }}>Sign out</MenuItem>
      </Menu>
      <Drawer variant="permanent" sx={{ width: DRAWER, flexShrink: 0, '& .MuiDrawer-paper': { width: DRAWER, boxSizing: 'border-box' } }}>
        <Toolbar />
        <List dense aria-label="Main navigation" subheader={<ListSubheader>Modules</ListSubheader>}>
          {visible.map((n) => {
            const active = n.href === '/' ? router.pathname === '/' : router.pathname.startsWith(n.href) && n.href !== '#';
            const item = (
              <ListItemButton key={n.label} selected={active} disabled={n.planned} component={n.planned ? 'div' : 'a'}>
                <ListItemIcon sx={{ minWidth: 36 }}>{n.icon}</ListItemIcon>
                <ListItemText primary={n.label} secondary={n.planned ? 'Planned' : undefined} />
              </ListItemButton>
            );
            return n.planned ? item : <Link key={n.label} href={n.href} passHref>{item}</Link>;
          })}
        </List>
      </Drawer>
      <Box component="main" sx={{ flexGrow: 1, p: 3, minWidth: 0, bgcolor: 'background.default', minHeight: '100vh' }}>
        <Toolbar />
        <Typography variant="h5" component="h1" sx={{ mb: 2, fontWeight: 600 }}>{title}</Typography>
        {!org && orgs.length === 0 && <Alert severity="warning" sx={{ mb: 2 }}>Your account has no organization yet. Ask an administrator to assign one.</Alert>}
        {org && !allowed && (
          <Alert severity="info" action={can('self.service') ? <Link href="/self-service" passHref><Button component="a" color="inherit" size="small">Self-service</Button></Link> : undefined}>
            Your role does not include access to this page. Ask an administrator if you need it.
          </Alert>
        )}
        {org && allowed ? <div key={org.id}>{children}</div> : null}
      </Box>
      <MfaDialog open={mfaOpen} onClose={() => setMfaOpen(false)} />
      <ChangePasswordDialog open={pwOpen || user.mustChangePassword} forced={user.mustChangePassword} onClose={() => setPwOpen(false)} />
    </Box>
  );
}
