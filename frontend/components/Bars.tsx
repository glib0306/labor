import React from 'react';
import { Box } from '@mui/material';

/** Horizontal bars: magnitude by category, one hue, sorted, direct value labels. */
export default function Bars({ rows, label = 'name', value = 'n', format = (v: number) => String(v), names = false }: {
  rows: any[]; label?: string; value?: string; format?: (v: number) => string; names?: boolean;
}) {
  const max = Math.max(1, ...rows.map((r) => Number(r[value])));
  return (
    <Box>
      {rows.map((r) => (
        <Box key={r[label]} sx={{ display: 'grid', gridTemplateColumns: names ? '200px 1fr 80px' : '140px 1fr 80px', alignItems: 'center', gap: 1, mb: 0.75 }}
          title={`${r[label]}: ${format(Number(r[value]))}`}>
          <Box sx={{ fontSize: 13, color: 'text.primary', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', textTransform: names ? undefined : 'capitalize' }}>{names ? String(r[label]) : String(r[label]).replace(/_/g, ' ').toLowerCase()}</Box>
          <Box sx={{ height: 14, width: `${(Number(r[value]) / max) * 100}%`, minWidth: 2, bgcolor: '#257de0', borderRadius: '0 4px 4px 0' }} />
          <Box sx={{ fontSize: 13, color: 'text.primary', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{format(Number(r[value]))}</Box>
        </Box>
      ))}
    </Box>
  );
}
