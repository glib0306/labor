import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/router';
import { Alert, Box, Button, Paper, TextField, Typography } from '@mui/material';
import { useAuth } from '../lib/auth';
import { ApiError } from '../lib/api';

export default function Login() {
  const { login, verifyMfa, user, ready } = useAuth();
  const router = useRouter();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // Second step, when the account has two-step sign-in on.
  const [mfaToken, setMfaToken] = useState('');
  const [code, setCode] = useState('');
  const [useRecovery, setUseRecovery] = useState(false);

  useEffect(() => {
    if (ready && user) router.replace(user.permissions.includes('report.read') ? '/' : '/self-service');
  }, [ready, user, router]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      if (mfaToken) {
        await verifyMfa(mfaToken, code);
      } else {
        const r = await login(username, password);
        if (r) { setMfaToken(r.mfaToken); setPassword(''); setCode(''); }
      }
    } catch (err) {
      const e = err as ApiError;
      setError(e.message);
      if (mfaToken && e.code === 'MFA_EXPIRED') { setMfaToken(''); setCode(''); }
      if (mfaToken && e.code === 'INVALID_MFA_CODE') setCode('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Box sx={{ minHeight: '100vh', display: 'grid', placeItems: 'center', bgcolor: 'background.default', p: 2 }}>
      <Paper variant="outlined" component="form" onSubmit={submit} sx={{ p: 4, width: '100%', maxWidth: 380 }}>
        <Typography variant="h5" component="h1" sx={{ fontWeight: 600 }}>ILWMS</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 3 }}>Integrated Labor and Workforce Management System</Typography>
        {error && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}
        {!mfaToken ? <>
          <TextField label="Username" fullWidth margin="normal" autoFocus autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} />
          <TextField label="Password" type="password" fullWidth margin="normal" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          <Button type="submit" variant="contained" fullWidth size="large" sx={{ mt: 2 }} disabled={busy || !username || !password}>Sign in</Button>
        </> : <>
          <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>Two-step sign-in</Typography>
          <Typography variant="body2" color="text.secondary">
            {useRecovery ? 'Enter one of your recovery codes. Each code works once.' : `Enter the 6-digit code from the authenticator app on your phone for ${username}.`}
          </Typography>
          {useRecovery
            ? <TextField key="rc" label="Recovery code" placeholder="xxxxx-xxxxx" fullWidth margin="normal" autoFocus autoComplete="off" value={code}
                inputProps={{ spellCheck: false }} onChange={(e) => setCode(e.target.value.slice(0, 16))} />
            : <TextField key="otp" label="Code" fullWidth margin="normal" autoFocus autoComplete="one-time-code" value={code}
                inputProps={{ inputMode: 'numeric', pattern: '[0-9 ]*', maxLength: 7, style: { letterSpacing: '0.3em', fontSize: 22 } }}
                onChange={(e) => setCode(e.target.value.replace(/[^0-9]/g, '').slice(0, 6))} />}
          <Button type="submit" variant="contained" fullWidth size="large" sx={{ mt: 2 }}
            disabled={busy || (useRecovery ? code.replace(/[^a-z0-9]/gi, '').length !== 10 : code.length !== 6)}>Verify</Button>
          <Box sx={{ display: 'flex', justifyContent: 'space-between', mt: 1 }}>
            <Button size="small" onClick={() => { setUseRecovery(!useRecovery); setCode(''); setError(''); }}>
              {useRecovery ? 'Use the app code' : 'Use a recovery code'}
            </Button>
            <Button size="small" onClick={() => { setMfaToken(''); setCode(''); setError(''); setUseRecovery(false); }}>Back</Button>
          </Box>
        </>}
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 2 }}>
          Runs on your local network. Forgotten passwords are reset by a system administrator.
        </Typography>
      </Paper>
    </Box>
  );
}
