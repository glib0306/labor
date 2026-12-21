import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Box, Button, Typography, useTheme } from '@mui/material';
import { DataTable } from './ui';

// Categorical slots 1-3 of the reference palette, assigned in fixed order. They pass the
// palette checks on both the light (#ffffff) and the dark (#1e1e1e) chart surface.
export const SERIES = ['#257de0', '#f47230', '#00b894'];
// Text and structure inks follow the theme; the grid stays recessive in both modes.
const INKS = {
  light: { INK: '#191919', INK2: '#666666', GRID: '#e7e7e7', AXIS: '#c2c2c2', SURFACE: '#ffffff' },
  dark: { INK: '#ececec', INK2: '#a8a8a8', GRID: '#2e2e2e', AXIS: '#555555', SURFACE: '#1e1e1e' },
};

export interface Series { key: string; label: string; color?: string; dashed?: boolean }

interface Props {
  data: Record<string, any>[];
  xKey: string;
  series: Series[];
  /** Optional uncertainty band drawn under the first series. */
  band?: { low: string; high: string; label: string };
  height?: number;
  yFormat?: (v: number) => string;
  yMin?: number;
  title?: string;
}

function niceTicks(min: number, max: number, count = 4): number[] {
  if (max === min) max = min + 1;
  const raw = (max - min) / count;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) || raw;
  const out: number[] = [];
  // The last tick is the first step at or above max, so the plot never clips the data.
  let v = Math.floor(min / step) * step;
  out.push(Number(v.toFixed(10)));
  while (v < max - step * 0.001) { v += step; out.push(Number(v.toFixed(10))); }
  return out;
}

export default function LineChart({ data, xKey, series, band, height = 240, yFormat = (v) => String(Math.round(v * 100) / 100), yMin, title }: Props) {
  const { INK, INK2, GRID, AXIS, SURFACE } = INKS[useTheme().palette.mode];
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const [hover, setHover] = useState<number | null>(null);
  const [asTable, setAsTable] = useState(false);

  useEffect(() => {
    if (!ref.current) return;
    const el = ref.current;
    const ro = new (window as any).ResizeObserver((entries: any) => setWidth(Math.max(280, entries[0].contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, [asTable]);

  const colored = series.map((s, i) => ({ ...s, color: s.color || SERIES[i % SERIES.length] }));
  const pad = { l: 44, r: 12, t: 8, b: 28 };
  const w = width - pad.l - pad.r;
  const h = height - pad.t - pad.b;

  const { yTicks, y, x } = useMemo(() => {
    const vals: number[] = [];
    for (const d of data) {
      for (const s of series) if (typeof d[s.key] === 'number') vals.push(d[s.key]);
      if (band) for (const k of [band.low, band.high]) if (typeof d[k] === 'number') vals.push(d[k]);
    }
    const lo = yMin !== undefined ? yMin : Math.min(0, ...vals);
    const hi = Math.max(lo + 1e-9, ...vals);
    const ticks = niceTicks(lo, hi);
    const t0 = ticks[0];
    const t1 = ticks[ticks.length - 1];
    return {
      yTicks: ticks,
      y: (v: number) => pad.t + h - ((v - t0) / (t1 - t0 || 1)) * h,
      x: (i: number) => pad.l + (data.length <= 1 ? w / 2 : (i / (data.length - 1)) * w),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, series, band, h, w, yMin]);

  const path = (key: string) => {
    let d = '';
    let pen = false;
    data.forEach((row, i) => {
      const v = row[key];
      if (typeof v !== 'number') { pen = false; return; }
      d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      pen = true;
    });
    return d;
  };
  const bandPath = () => {
    if (!band) return '';
    const pts = data.map((r, i) => ({ i, lo: r[band.low], hi: r[band.high] })).filter((p) => typeof p.lo === 'number');
    if (!pts.length) return '';
    return `M${pts.map((p) => `${x(p.i)},${y(p.hi)}`).join('L')}L${pts.slice().reverse().map((p) => `${x(p.i)},${y(p.lo)}`).join('L')}Z`;
  };
  const xLabelEvery = Math.max(1, Math.ceil(data.length / Math.max(2, Math.floor(w / 90))));

  const onMove = (e: React.MouseEvent<SVGRectElement>) => {
    const rect = (e.target as SVGRectElement).getBoundingClientRect();
    const px = e.clientX - rect.left;
    const i = data.length <= 1 ? 0 : Math.round((px / rect.width) * (data.length - 1));
    setHover(Math.max(0, Math.min(data.length - 1, i)));
  };

  const legend = colored.length >= 2 || band ? (
    <Box sx={{ display: 'flex', gap: 2, flexWrap: 'wrap', alignItems: 'center' }}>
      {colored.map((s) => (
        <Box key={s.key} sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
          <svg width="18" height="8" aria-hidden><line x1="0" y1="4" x2="18" y2="4" stroke={s.color} strokeWidth="2" strokeDasharray={s.dashed ? '4 3' : undefined} /></svg>
          <Typography variant="caption" sx={{ color: INK2 }}>{s.label}</Typography>
        </Box>
      ))}
      {band && (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
          <Box sx={{ width: 14, height: 10, bgcolor: colored[0].color, opacity: 0.18, borderRadius: '2px' }} />
          <Typography variant="caption" sx={{ color: INK2 }}>{band.label}</Typography>
        </Box>
      )}
    </Box>
  ) : null;

  const tableCols = [{ key: xKey, label: 'Date' }, ...colored.map((s) => ({ key: s.key, label: s.label, align: 'right' as const,
    render: (r: any) => (typeof r[s.key] === 'number' ? yFormat(r[s.key]) : '') }))];
  if (band) tableCols.push({ key: band.low, label: `${band.label} (low-high)`, align: 'right' as const,
    render: (r: any) => (typeof r[band.low] === 'number' ? `${yFormat(r[band.low])} - ${yFormat(r[band.high])}` : '') });

  const hv = hover !== null ? data[hover] : null;
  return (
    <Box>
      <Box sx={{ display: 'flex', alignItems: 'center', mb: 1, gap: 2 }}>
        {title && <Typography variant="body2" sx={{ color: INK, fontWeight: 600 }}>{title}</Typography>}
        <Box sx={{ flexGrow: 1 }}>{legend}</Box>
        <Button size="small" onClick={() => setAsTable((t) => !t)}>{asTable ? 'Show chart' : 'Show table'}</Button>
      </Box>
      {asTable ? (
        <Box sx={{ maxHeight: height + 40, overflow: 'auto' }}><DataTable rows={data} columns={tableCols} /></Box>
      ) : (
        <Box ref={ref} sx={{ position: 'relative', width: '100%' }}>
          <svg width={width} height={height} role="img" aria-label={`${title || 'Chart'}: ${colored.map((s) => s.label).join(', ')}`}>
            {yTicks.map((t) => (
              <g key={t}>
                <line x1={pad.l} x2={pad.l + w} y1={y(t)} y2={y(t)} stroke={t === yTicks[0] ? AXIS : GRID} strokeWidth={1} />
                <text x={pad.l - 6} y={y(t)} dy="0.32em" textAnchor="end" fontSize="11" fill={INK2} style={{ fontVariantNumeric: 'tabular-nums' }}>{yFormat(t)}</text>
              </g>
            ))}
            {data.map((d, i) => (i % xLabelEvery === 0 ? (
              <text key={i} x={x(i)} y={height - 8} textAnchor="middle" fontSize="11" fill={INK2}>{String(d[xKey]).slice(5)}</text>
            ) : null))}
            {band && <path d={bandPath()} fill={colored[0].color} opacity={0.15} />}
            {colored.map((s) => (
              <path key={s.key} d={path(s.key)} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round"
                strokeDasharray={s.dashed ? '5 4' : undefined} />
            ))}
            {hv && (
              <g pointerEvents="none">
                <line x1={x(hover!)} x2={x(hover!)} y1={pad.t} y2={pad.t + h} stroke={AXIS} strokeWidth={1} />
                {colored.map((s) => (typeof hv[s.key] === 'number' ? (
                  <circle key={s.key} cx={x(hover!)} cy={y(hv[s.key])} r={4.5} fill={s.color} stroke={SURFACE} strokeWidth={2} />
                ) : null))}
              </g>
            )}
            <rect x={pad.l} y={pad.t} width={w} height={h} fill="transparent" onMouseMove={onMove} onMouseLeave={() => setHover(null)} />
          </svg>
          {hv && (
            <Box sx={{ position: 'absolute', top: 4, left: Math.min(x(hover!) + 12, width - 190), pointerEvents: 'none', bgcolor: SURFACE,
              border: `1px solid ${AXIS}`, borderRadius: 1, boxShadow: 2, px: 1.25, py: 0.75, minWidth: 150 }}>
              <Typography variant="caption" sx={{ color: INK2, display: 'block' }}>{hv[xKey]}</Typography>
              {colored.map((s) => (typeof hv[s.key] === 'number' ? (
                <Box key={s.key} sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                  <Box sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: s.color }} />
                  <Typography variant="caption" sx={{ color: INK, flexGrow: 1 }}>{s.label}</Typography>
                  <Typography variant="caption" sx={{ color: INK, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{yFormat(hv[s.key])}</Typography>
                </Box>
              ) : null))}
              {band && typeof hv[band.low] === 'number' && (
                <Typography variant="caption" sx={{ color: INK2, display: 'block' }}>{band.label}: {yFormat(hv[band.low])} - {yFormat(hv[band.high])}</Typography>
              )}
            </Box>
          )}
        </Box>
      )}
    </Box>
  );
}
