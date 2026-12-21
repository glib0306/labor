import React from 'react';
import { Alert, Box, Typography } from '@mui/material';
import { PrintDialog, StatusChip, useLoad } from './ui';
import { get } from '../lib/api';

/** Printable certificate; also used from self-service. */
export default function CertificatePrint({ id, onClose }: { id: number; onClose: () => void }) {
  const { data: c, error } = useLoad(() => get(`/training/certificates/${id}/print`), [id]);
  return (
    <PrintDialog open title="Certificate" onClose={onClose}>
      {error && <Alert severity="error">{error}</Alert>}
      {c && (
        <Box sx={{ border: '3px double #1757ac', p: 5, textAlign: 'center', position: 'relative' }}>
          <Typography variant="overline" sx={{ letterSpacing: 3 }}>{c.organizationName}</Typography>
          <Typography variant="h4" sx={{ fontWeight: 700, my: 2 }}>Certificate of Completion</Typography>
          <Typography variant="body1">This certifies that</Typography>
          <Typography variant="h5" sx={{ fontWeight: 600, my: 1.5 }}>{c.firstName} {c.lastName}</Typography>
          <Typography variant="body2" color="text.secondary">Employee {c.employeeNo}</Typography>
          <Typography variant="body1" sx={{ mt: 2 }}>has successfully completed</Typography>
          <Typography variant="h6" sx={{ fontWeight: 600, my: 1 }}>{c.title}</Typography>
          <Typography variant="body2">
            {c.durationHours ? `${Number(c.durationHours)} hours` : c.issuer ? `Issued by ${c.issuer}` : ''}{c.score !== null && c.score !== undefined ? ` · score ${c.score}` : ''}
          </Typography>
          <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 4, mt: 5, fontSize: 13 }}>
            <Box><b>Issued</b><br />{c.issuedOn}</Box>
            <Box><b>Certificate no.</b><br />{c.certificateNo}</Box>
            <Box><b>Valid until</b><br />{c.expiresOn || 'No expiry'}</Box>
          </Box>
          <Box sx={{ mt: 5, mx: 'auto', width: 260, borderTop: '1px solid #191919', pt: 0.5, fontSize: 13 }}>{c.issuedByName}</Box>
          {c.state !== 'VALID' && (
            <Box sx={{ mt: 3 }}><StatusChip value={c.state} />{c.revokedReason ? <Typography variant="caption" display="block">{c.revokedReason}</Typography> : null}</Box>)}
        </Box>
      )}
    </PrintDialog>
  );
}
