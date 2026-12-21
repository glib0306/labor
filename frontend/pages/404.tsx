import React from 'react';
import Link from 'next/link';
import { Box, Button, Typography } from '@mui/material';

export default function NotFound() {
  return (
    <Box sx={{ minHeight: '100vh', display: 'grid', placeItems: 'center', textAlign: 'center' }}>
      <Box>
        <Typography variant="h5" sx={{ mb: 1 }}>Page not found</Typography>
        <Link href="/" passHref><Button component="a" variant="contained">Go to dashboard</Button></Link>
      </Box>
    </Box>
  );
}
