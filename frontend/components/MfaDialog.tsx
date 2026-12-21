import React, { useEffect, useState } from 'react';
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack, TextField, Typography } from '@mui/material';
import { get, post, ApiError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { qrMatrix, qrSvgPath } from '../lib/qr';
import { saveBlob } from '../lib/exporters';

type Status = { enabled: boolean; enabledAt: string | null; recoveryCodesLeft: number };
type Step = 'status' | 'password' | 'scan' | 'codes' | 'disable' | 'renew';

function Qr({ text }: { text: string }) {
  const { path, size } = qrSvgPath(qrMatrix(text));
  // Always dark on white, also in dark mode: phone cameras expect that.
  return (
    <Box sx={{ bgcolor: '#ffffff', p: 0.5, borderRadius: 1, width: 196, height: 196, flexShrink: 0 }}>
      <svg viewBox={`0 0 ${size} ${size}`} width="188" height="188" role="img" aria-label="QR code for the authenticator app" shapeRendering="crispEdges">
        <path d={path} fill="#000000" />
      </svg>
    </Box>
  );
}

const codeInput = (code: string, setCode: (v: string) => void, label = 'Code from the app') => (
  <TextField label={label} value={code} autoComplete="one-time-code" fullWidth margin="dense"
    helperText="The 6-digit code, or a recovery code" inputProps={{ spellCheck: false, maxLength: 16 }}
    onChange={(e) => setCode(e.target.value.slice(0, 16))} />
);

export default function MfaDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { user, reload } = useAuth();
  const [status, setStatus] = useState<Status | null>(null);
  const [step, setStep] = useState<Step>('status');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [setup, setSetup] = useState<{ secret: string; otpauthUri: string } | null>(null);
  const [codes, setCodes] = useState<string[]>([]);
  const [renewed, setRenewed] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = async () => setStatus(await get('/auth/mfa'));
  useEffect(() => {
    if (!open) return;
    setStep('status'); setPassword(''); setCode(''); setSetup(null); setCodes([]); setError('');
    load().catch((e) => setError((e as ApiError).message));
  }, [open]);

  const act = async (fn: () => Promise<void>) => {
    setBusy(true); setError('');
    try { await fn(); } catch (e) { setError((e as ApiError).message); } finally { setBusy(false); }
  };
  const close = () => { setPassword(''); setCode(''); onClose(); };

  const saveCodes = () => saveBlob(`ilwms-recovery-codes-${user ? user.username : 'account'}.txt`, new Blob([
    `ILWMS recovery codes for ${user ? user.username : ''}\r\n`
    + `Each code signs you in once if your phone is not at hand. Keep them somewhere safe.\r\n\r\n${codes.join('\r\n')}\r\n`,
  ], { type: 'text/plain;charset=utf-8' }));

  const grouped = setup ? setup.secret.replace(/(.{4})/g, '$1 ').trim() : '';

  return (
    <Dialog open={open} onClose={step === 'codes' ? undefined : close} maxWidth="sm" fullWidth>
      <DialogTitle>Two-step sign-in</DialogTitle>
      <DialogContent>
        {error && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}

        {step === 'status' && status && (status.enabled ? <>
          <Alert severity="success" sx={{ mb: 2 }}>
            On{status.enabledAt ? ` since ${status.enabledAt.slice(0, 10)}` : ''}. Signing in needs your password and a code from your phone.
          </Alert>
          <Typography variant="body2">
            Recovery codes left: <b>{status.recoveryCodesLeft}</b>{status.recoveryCodesLeft <= 2 ? '. Make new ones soon, so you are not locked out if you lose your phone.' : ''}
          </Typography>
        </> : <>
          <Typography variant="body2" sx={{ mb: 1 }}>
            With two-step sign-in, a stolen password is not enough to get into your account: signing in also needs a 6-digit code from an
            authenticator app on your phone. The app works without internet; phone and server only need to show the right time.
          </Typography>
          <Typography variant="body2" color="text.secondary">
            Any standard authenticator app works (time-based codes, TOTP). You will also get recovery codes for when the phone is not at hand.
          </Typography>
        </>)}

        {step === 'password' && <>
          <Typography variant="body2" sx={{ mb: 1 }}>Confirm it is you.</Typography>
          <TextField label="Current password" type="password" autoComplete="current-password" autoFocus fullWidth margin="dense" value={password} onChange={(e) => setPassword(e.target.value)} />
        </>}

        {step === 'scan' && setup && <>
          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} sx={{ alignItems: 'flex-start' }}>
            <Qr text={setup.otpauthUri} />
            <Box sx={{ minWidth: 0 }}>
              <Typography variant="body2" sx={{ mb: 1 }}>1. In the authenticator app, add an account and scan this code.</Typography>
              <Typography variant="body2" color="text.secondary">Cannot scan? Enter this key by hand (time-based):</Typography>
              <Typography sx={{ fontFamily: 'monospace', fontSize: 15, my: 0.5, wordBreak: 'break-all' }}>{grouped}</Typography>
              <Typography variant="body2" sx={{ mt: 2 }}>2. Enter the 6-digit code the app shows.</Typography>
              <TextField label="Code" autoFocus autoComplete="one-time-code" margin="dense" value={code}
                inputProps={{ inputMode: 'numeric', maxLength: 6, style: { letterSpacing: '0.3em', fontSize: 20 } }}
                onChange={(e) => setCode(e.target.value.replace(/[^0-9]/g, '').slice(0, 6))} />
            </Box>
          </Stack>
        </>}

        {step === 'codes' && <>
          <Alert severity="success" sx={{ mb: 2 }}>{renewed ? 'New recovery codes are ready. The old ones no longer work.' : 'Two-step sign-in is on. Your other sessions were signed out.'}</Alert>
          <Typography variant="body2" sx={{ mb: 1 }}>
            Save these recovery codes now; they are not shown again. Each one signs you in once without the phone.
          </Typography>
          <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(2, max-content)', columnGap: 4, rowGap: 0.5, fontFamily: 'monospace', fontSize: 16, p: 2,
            border: 1, borderColor: 'divider', borderRadius: 1 }}>
            {codes.map((c) => <span key={c}>{c}</span>)}
          </Box>
        </>}

        {(step === 'disable' || step === 'renew') && <>
          <Typography variant="body2" sx={{ mb: 1 }}>
            {step === 'disable'
              ? 'Turning it off means your password alone signs you in. Your recovery codes stop working.'
              : 'New recovery codes replace the old ones, which stop working.'}
          </Typography>
          <TextField label="Current password" type="password" autoComplete="current-password" autoFocus fullWidth margin="dense" value={password} onChange={(e) => setPassword(e.target.value)} />
          {codeInput(code, setCode)}
        </>}
      </DialogContent>
      <DialogActions>
        {step === 'status' && status && !status.enabled && <>
          <Button onClick={close}>Close</Button>
          <Button variant="contained" onClick={() => setStep('password')}>Turn on</Button>
        </>}
        {step === 'status' && status && status.enabled && <>
          <Button color="error" onClick={() => { setStep('disable'); setPassword(''); setCode(''); }}>Turn off</Button>
          <Button onClick={() => { setStep('renew'); setPassword(''); setCode(''); }}>New recovery codes</Button>
          <Button variant="contained" onClick={close}>Close</Button>
        </>}
        {step === 'password' && <>
          <Button onClick={() => setStep('status')}>Back</Button>
          <Button variant="contained" disabled={busy || !password} onClick={() => act(async () => {
            setSetup(await post('/auth/mfa/setup', { password }));
            setPassword(''); setCode(''); setStep('scan');
          })}>Continue</Button>
        </>}
        {step === 'scan' && <>
          <Button onClick={close}>Cancel</Button>
          <Button variant="contained" disabled={busy || code.length !== 6} onClick={() => act(async () => {
            const r = await post('/auth/mfa/enable', { code });
            setCodes(r.recoveryCodes); setRenewed(false); setStep('codes'); await reload();
          })}>Turn on</Button>
        </>}
        {step === 'codes' && <>
          <Button onClick={saveCodes}>Download as text</Button>
          <Button variant="contained" onClick={() => { load(); setStep('status'); setCodes([]); }}>I have saved them</Button>
        </>}
        {step === 'disable' && <>
          <Button onClick={() => setStep('status')}>Back</Button>
          <Button variant="contained" color="error" disabled={busy || !password || !code.trim()} onClick={() => act(async () => {
            await post('/auth/mfa/disable', { password, code });
            await reload(); await load(); setStep('status'); setPassword(''); setCode('');
          })}>Turn off</Button>
        </>}
        {step === 'renew' && <>
          <Button onClick={() => setStep('status')}>Back</Button>
          <Button variant="contained" disabled={busy || !password || !code.trim()} onClick={() => act(async () => {
            const r = await post('/auth/mfa/recovery-codes', { password, code });
            setCodes(r.recoveryCodes); setRenewed(true); setPassword(''); setCode(''); setStep('codes');
          })}>Make new codes</Button>
        </>}
      </DialogActions>
    </Dialog>
  );
}
