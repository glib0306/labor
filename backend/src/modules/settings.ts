import { Router } from 'express';
import { ah, input, badRequest } from '../core/http';
import { requirePerm, orgOf } from '../core/auth';
import { audit } from '../core/audit';
import { query, execute, nowSql } from '../db/pool';

/** Configurable business rules (SRS 1.5.4). Organization values override these defaults. */
export const SETTING_DEFAULTS: Record<string, { value: string; description: string; pattern: RegExp }> = {
  'attendance.overtime_threshold_minutes': { value: '30', description: 'Minimum extra minutes before overtime counts', pattern: /^\d{1,3}$/ },
  'attendance.overtime_rounding_minutes': { value: '15', description: 'Overtime is rounded down to this many minutes', pattern: /^\d{1,3}$/ },
  'attendance.auto_break_after_minutes': { value: '360', description: 'Deduct the shift break once work exceeds this', pattern: /^\d{1,4}$/ },
  'attendance.duplicate_window_seconds': { value: '120', description: 'Same event type repeated inside this window counts once', pattern: /^\d{1,4}$/ },
  'payroll.overtime_multiplier': { value: '1.5', description: 'Overtime pay multiplier', pattern: /^\d{1,2}(\.\d{1,4})?$/ },
  'payroll.holiday_overtime_multiplier': { value: '2.0', description: 'Holiday work pay multiplier', pattern: /^\d{1,2}(\.\d{1,4})?$/ },
  'payroll.monthly_day_divisor': { value: '30', description: 'Days used to derive daily rate from monthly salary', pattern: /^\d{1,2}(\.\d{1,2})?$/ },
  'payroll.deduct_absences': { value: 'true', description: 'Deduct unexcused absences from monthly salary', pattern: /^(true|false)$/ },
  'payroll.require_separate_approver': { value: 'true', description: 'Approver must differ from the user who calculated the run', pattern: /^(true|false)$/ },
  'leave.count_weekends': { value: 'false', description: 'Count Saturdays and Sundays as leave days', pattern: /^(true|false)$/ },
  'ui.date_format': { value: 'YYYY-MM-DD', description: 'Date display format', pattern: /^[YMD\-/. ]{6,12}$/ },
};

export async function getSettings(orgId: number | null): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(SETTING_DEFAULTS)) out[k] = v.value;
  const rows = await query<any>(
    'SELECT organization_id, setting_key, setting_value FROM system_settings WHERE organization_id IS NULL OR organization_id = ? ORDER BY organization_id IS NULL DESC',
    [orgId],
  );
  for (const r of rows) out[r.setting_key] = r.setting_value; // org rows come last and win
  return out;
}

export const settingsRouter = Router();

settingsRouter.get(
  '/settings',
  requirePerm('org.read'),
  ah(async (req, res) => {
    const values = await getSettings(orgOf(req));
    res.json({
      data: Object.entries(SETTING_DEFAULTS).map(([key, d]) => ({ key, value: values[key], default: d.value, description: d.description })),
    });
  }),
);

settingsRouter.put(
  '/settings/:key',
  requirePerm('org.manage', 'system.admin'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const def = SETTING_DEFAULTS[req.params.key];
    if (!def) throw badRequest('Unknown setting');
    const value = input(req.body).str('value', { max: 255 });
    if (!def.pattern.test(value)) throw badRequest(`Invalid value for ${req.params.key}`);
    const before = (await getSettings(orgId))[req.params.key];
    await execute(
      `INSERT INTO system_settings (organization_id, setting_key, setting_value, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by), updated_at = VALUES(updated_at)`,
      [orgId, req.params.key, value, req.auth!.userId, nowSql()],
    );
    await audit(req, { action: 'SETTING_CHANGE', entityType: 'setting', entityId: req.params.key, organizationId: orgId, before, after: value });
    res.json({ key: req.params.key, value });
  }),
);
