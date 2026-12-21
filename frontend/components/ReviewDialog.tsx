import React, { useEffect, useState } from 'react';
import {
  Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, MenuItem, Table, TableBody, TableCell, TableHead, TableRow, TextField, Typography,
} from '@mui/material';
import { ConfirmDialog, Facts, FormDialog, Loading, StatusChip, label, useLoad, useToast } from './ui';
import { get, post } from '../lib/api';
import { useAuth } from '../lib/auth';

const SCORES = [1, 2, 3, 4, 5];
const SCORE_TEXT: Record<number, string> = { 1: '1 - well below', 2: '2 - below', 3: '3 - meets', 4: '4 - above', 5: '5 - far above' };
const val = (v: any) => (v === null || v === undefined ? '' : String(v));

/**
 * One performance review. What can be edited depends on who is looking:
 * the employee does the self-assessment, the reviewer scores and rates, HR decides promotions.
 */
export default function ReviewDialog({ id, onClose }: { id: number; onClose: () => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const { data: r, loading, error, reload } = useLoad(() => get(`/performance/reviews/${id}`), [id]);
  const [items, setItems] = useState<Record<number, any>>({});
  const [form, setForm] = useState<Record<string, any>>({});
  const [dlg, setDlg] = useState<'' | 'ack' | 'promoReject' | 'cancel' | 'plan'>('');
  useEffect(() => {
    if (!r) return;
    const m: Record<number, any> = {};
    for (const it of r.items) m[it.id] = { selfScore: val(it.selfScore), reviewerScore: val(it.reviewerScore), comment: it.comment || '', actual: val(it.actual), target: val(it.target) };
    setItems(m);
    setForm({ selfComment: r.selfComment || '', reviewerComment: r.reviewerComment || '', strengths: r.strengths || '', developmentAreas: r.developmentAreas || '',
      promotionRecommendation: r.promotionRecommendation || 'NONE', promotionNote: r.promotionNote || '' });
  }, [r]);

  const open = r && ['SELF_ASSESSMENT', 'SUPERVISOR_REVIEW'].includes(r.status) && r.cycleStatus === 'OPEN';
  const selfEdit = r && r.viewer.self && r.status === 'SELF_ASSESSMENT' && r.cycleStatus === 'OPEN';
  const reviewEdit = r && r.viewer.reviewer && !r.viewer.self && open && can('performance.review');
  const setItem = (itemId: number, k: string, v: string) => setItems((m) => ({ ...m, [itemId]: { ...m[itemId], [k]: v } }));
  const setF = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));

  const saveSelf = (submit: boolean) => toast.run(async () => {
    await post(`/performance/reviews/${id}/self`, { submit, comment: form.selfComment || undefined,
      items: r.items.filter((it: any) => items[it.id] && items[it.id].selfScore).map((it: any) => ({ id: it.id, score: Number(items[it.id].selfScore) })) });
    reload();
  }, submit ? 'Self-assessment sent to your reviewer' : 'Draft saved');
  const saveReview = (submit: boolean) => toast.run(async () => {
    await post(`/performance/reviews/${id}/evaluate`, {
      submit, reviewerComment: form.reviewerComment || undefined, strengths: form.strengths || undefined, developmentAreas: form.developmentAreas || undefined,
      promotionRecommendation: form.promotionRecommendation, promotionNote: form.promotionNote || undefined,
      items: r.items.map((it: any) => {
        const x = items[it.id] || {};
        return { id: it.id, score: x.reviewerScore ? Number(x.reviewerScore) : undefined, comment: x.comment || undefined,
          target: it.kind === 'KPI' && x.target !== '' ? Number(x.target) : undefined,
          actual: it.kind === 'KPI' && it.source === 'MANUAL' && x.actual !== '' ? Number(x.actual) : undefined };
      }),
    });
    reload();
  }, submit ? 'Review completed; the employee has been told' : 'Draft saved');

  const scoreSelect = (itemId: number, k: string, disabled: boolean) => (
    <TextField select size="small" value={(items[itemId] || {})[k] || ''} disabled={disabled} onChange={(e) => setItem(itemId, k, e.target.value)} sx={{ minWidth: 130 }}
      inputProps={{ 'aria-label': k === 'selfScore' ? 'Own score' : 'Reviewer score' }}>
      <MenuItem value=""><em>Not scored</em></MenuItem>{SCORES.map((s) => <MenuItem key={s} value={String(s)}>{SCORE_TEXT[s]}</MenuItem>)}
    </TextField>
  );

  return (
    <Dialog open onClose={onClose} maxWidth="lg" fullWidth>
      <DialogTitle>{r ? `${r.firstName} ${r.lastName} (${r.employeeNo}): ${r.cycleName}` : 'Performance review'}</DialogTitle>
      <DialogContent dividers>
        <Loading loading={loading} error={error} />
        {r && <>
          <Box sx={{ display: 'flex', gap: 1, mb: 2, flexWrap: 'wrap', alignItems: 'center' }}>
            <StatusChip value={r.status} />{r.rating && <StatusChip value={r.rating} />}
            {r.promotionRecommendation && r.promotionRecommendation !== 'NONE' && <><Typography variant="body2">Promotion:</Typography><StatusChip value={r.promotionRecommendation} />
              {r.promotionDecision && <StatusChip value={r.promotionDecision} />}</>}
            <Box sx={{ flexGrow: 1 }} />
            {reviewEdit && <Button size="small" onClick={() => toast.run(async () => { await post(`/performance/reviews/${id}/measure`); reload(); }, 'Results measured again from attendance, work and training records')}>Re-measure</Button>}
            {can('performance.review', 'performance.manage') && !r.viewer.self && <Button size="small" onClick={() => setDlg('plan')}>Improvement plan</Button>}
            {can('performance.manage') && open && <Button size="small" color="inherit" onClick={() => setDlg('cancel')}>Cancel review</Button>}
          </Box>
          <Facts items={[['Department', r.departmentName], ['Position', r.positionTitle], ['Period', `${r.periodStart} to ${r.periodEnd}`], ['Reviewer', r.reviewerName || 'Not assigned'],
            ['Self-assessment due', r.selfAssessmentDue], ['Review due', r.reviewDue], ['Overall score', r.overallScore], ['Acknowledged', r.acknowledgedAt]]} />
          {selfEdit && <Alert severity="info" sx={{ mb: 2 }}>Score yourself on each item (1 to 5) and add a comment, then submit. Your reviewer sees it after you submit.</Alert>}
          {reviewEdit && r.status === 'SELF_ASSESSMENT' && <Alert severity="info" sx={{ mb: 2 }}>The employee has not submitted a self-assessment yet. You can complete the review once its due date has passed.</Alert>}
          {reviewEdit && r.previewScore !== null && <Alert severity="info" sx={{ mb: 2 }}>Score so far: {r.previewScore} ({label(r.previewScore >= 4.2 ? 'OUTSTANDING' : r.previewScore >= 3.4 ? 'EXCEEDS' : r.previewScore >= 2.6 ? 'MEETS' : r.previewScore >= 1.8 ? 'NEEDS_IMPROVEMENT' : 'UNSATISFACTORY')}). KPIs you leave unscored use the suggested score from their measured achievement.</Alert>}
          <Table size="small" sx={{ mb: 2 }}>
            <TableHead><TableRow>
              {['Item', 'Weight', 'Target', 'Actual', 'Achievement', 'Own score', 'Reviewer score', 'Comment'].map((h) => <TableCell key={h} sx={{ fontWeight: 600, color: 'text.secondary' }}>{h}</TableCell>)}
            </TableRow></TableHead>
            <TableBody>
              {r.items.map((it: any) => (
                <TableRow key={it.id}>
                  <TableCell><Typography variant="body2">{it.name}</Typography><Typography variant="caption" color="text.secondary">{it.kind === 'KPI' ? `KPI, ${label(it.source)}` : 'Competency'}</Typography></TableCell>
                  <TableCell sx={{ fontVariantNumeric: 'tabular-nums' }}>{Number(it.weight)}%</TableCell>
                  <TableCell>{it.kind === 'KPI' ? (reviewEdit ? <TextField size="small" type="number" value={(items[it.id] || {}).target || ''} onChange={(e) => setItem(it.id, 'target', e.target.value)} sx={{ width: 110 }} inputProps={{ 'aria-label': 'Target' }} /> : `${val(it.target)} ${it.unit || ''}`) : ''}</TableCell>
                  <TableCell>{it.kind === 'KPI' ? (reviewEdit && it.source === 'MANUAL' ? <TextField size="small" type="number" value={(items[it.id] || {}).actual || ''} onChange={(e) => setItem(it.id, 'actual', e.target.value)} sx={{ width: 110 }} inputProps={{ 'aria-label': 'Actual' }} /> : (it.actual === null ? 'Not measured' : `${val(it.actual)} ${it.unit || ''}`)) : ''}</TableCell>
                  <TableCell sx={{ fontVariantNumeric: 'tabular-nums' }}>{it.achievementPct === null ? '' : `${Number(it.achievementPct)}%`}{it.suggestedScore ? <Typography variant="caption" color="text.secondary" display="block">suggests {it.suggestedScore}</Typography> : null}</TableCell>
                  <TableCell>{selfEdit ? scoreSelect(it.id, 'selfScore', false) : val(it.selfScore)}</TableCell>
                  <TableCell>{reviewEdit ? scoreSelect(it.id, 'reviewerScore', false) : val(it.reviewerScore)}</TableCell>
                  <TableCell>{reviewEdit ? <TextField size="small" value={(items[it.id] || {}).comment || ''} onChange={(e) => setItem(it.id, 'comment', e.target.value)} inputProps={{ 'aria-label': 'Comment' }} /> : it.comment}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>

          <Typography variant="subtitle2">Employee&apos;s comment</Typography>
          {selfEdit ? <TextField fullWidth multiline minRows={2} value={form.selfComment || ''} onChange={(e) => setF('selfComment', e.target.value)} sx={{ mb: 2 }} inputProps={{ 'aria-label': 'Your comment' }} />
            : <Typography variant="body2" sx={{ mb: 2, whiteSpace: 'pre-wrap' }}>{r.selfComment || (r.status === 'SELF_ASSESSMENT' ? 'Not submitted yet' : 'No comment')}</Typography>}

          {reviewEdit ? <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '1fr 1fr' }, gap: 2, mb: 2 }}>
            <TextField label="Overall comment" required multiline minRows={2} value={form.reviewerComment} onChange={(e) => setF('reviewerComment', e.target.value)} sx={{ gridColumn: '1 / -1' }} />
            <TextField label="Strengths" multiline minRows={2} value={form.strengths} onChange={(e) => setF('strengths', e.target.value)} />
            <TextField label="Development areas" multiline minRows={2} value={form.developmentAreas} onChange={(e) => setF('developmentAreas', e.target.value)} />
            <TextField select label="Promotion" value={form.promotionRecommendation} onChange={(e) => setF('promotionRecommendation', e.target.value)}
              helperText="Recommend needs an exceeds or outstanding rating">
              {['NONE', 'CONSIDER', 'RECOMMEND'].map((x) => <MenuItem key={x} value={x}>{label(x)}</MenuItem>)}
            </TextField>
            <TextField label="Promotion note" value={form.promotionNote} onChange={(e) => setF('promotionNote', e.target.value)} disabled={form.promotionRecommendation === 'NONE'} />
          </Box> : (r.reviewerComment || r.strengths) && <>
            <Typography variant="subtitle2">Reviewer&apos;s assessment</Typography>
            <Typography variant="body2" sx={{ mb: 1, whiteSpace: 'pre-wrap' }}>{r.reviewerComment}</Typography>
            <Facts items={[['Strengths', r.strengths], ['Development areas', r.developmentAreas], ['Promotion note', r.promotionNote],
              ['Promotion decision', r.promotionDecision ? `${label(r.promotionDecision)}${r.promotionDecidedByName ? ` by ${r.promotionDecidedByName}` : ''}` : null],
              ['Decision note', r.promotionDecisionNote], ['Employee response', r.employeeComment]]} />
          </>}
          {r.plans.length > 0 && <>
            <Typography variant="subtitle2">Improvement plans</Typography>
            {r.plans.map((p: any) => <Typography key={p.id} variant="body2" sx={{ mb: 1 }}><StatusChip value={p.status} /> {p.objective} (review {p.reviewDate})</Typography>)}
          </>}
        </>}
      </DialogContent>
      <DialogActions>
        {selfEdit && <><Button onClick={() => saveSelf(false)}>Save draft</Button><Button variant="contained" onClick={() => saveSelf(true)}>Submit self-assessment</Button></>}
        {reviewEdit && <><Button onClick={() => saveReview(false)}>Save draft</Button><Button variant="contained" onClick={() => saveReview(true)}>Complete review</Button></>}
        {r && r.viewer.self && r.status === 'COMPLETED' && <Button variant="contained" onClick={() => setDlg('ack')}>Acknowledge</Button>}
        {r && r.promotionDecision === 'PENDING' && can('performance.approve') && !r.viewer.self && !r.viewer.reviewer && <>
          <Button color="inherit" onClick={() => setDlg('promoReject')}>Reject promotion</Button>
          <Button variant="contained" onClick={() => toast.run(async () => { await post(`/performance/reviews/${id}/promotion`, { decision: 'ACCEPTED' }); reload(); }, 'Promotion accepted')}>Accept promotion</Button>
        </>}
        <Button onClick={onClose}>Close</Button>
      </DialogActions>
      <ConfirmDialog open={dlg === 'ack'} title="Acknowledge review" withComment confirmLabel="Acknowledge" onClose={() => setDlg('')}
        text="Acknowledging confirms you have read the review. It does not mean you agree; add a comment if you want to respond."
        onConfirm={(comment) => toast.run(async () => { await post(`/performance/reviews/${id}/acknowledge`, { comment: comment || undefined }); reload(); }, 'Review acknowledged')} />
      <FormDialog open={dlg === 'promoReject'} title="Reject promotion recommendation" onClose={() => setDlg('')} fields={[{ key: 'note', label: 'Reason', required: true }]}
        onSubmit={(v) => toast.run(async () => { await post(`/performance/reviews/${id}/promotion`, { decision: 'REJECTED', note: v.note }); reload(); }, 'Recommendation rejected')} />
      <FormDialog open={dlg === 'cancel'} title="Cancel review" onClose={() => setDlg('')} fields={[{ key: 'reason', label: 'Reason', required: true }]}
        onSubmit={(v) => toast.run(async () => { await post(`/performance/reviews/${id}/cancel`, v); reload(); }, 'Review cancelled')} />
      <FormDialog open={dlg === 'plan'} title="Improvement plan" onClose={() => setDlg('')}
        fields={[{ key: 'objective', label: 'Objective', required: true }, { key: 'actions', label: 'Agreed actions', required: true },
          { key: 'support', label: 'Support given' }, { key: 'reviewDate', label: 'Review on', type: 'date', required: true }]}
        onSubmit={(v) => toast.run(async () => { await post('/performance/plans', { ...v, employeeId: r.employeeId, reviewId: id }); reload(); }, 'Improvement plan created; the employee has been told')} />
      {toast.node}
    </Dialog>
  );
}
