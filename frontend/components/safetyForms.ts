import { FieldDef, label } from './ui';
import { findEmployee } from '../lib/api';

export const HAZARD_TYPES = ['PHYSICAL', 'CHEMICAL', 'BIOLOGICAL', 'ERGONOMIC', 'ELECTRICAL', 'FIRE', 'MECHANICAL', 'PSYCHOSOCIAL', 'OTHER'];
export const INCIDENT_TYPES = ['ACCIDENT', 'NEAR_MISS', 'DANGEROUS_OCCURRENCE', 'OCCUPATIONAL_ILLNESS', 'PROPERTY_DAMAGE'];
export const SEVERITIES = ['MINOR', 'MODERATE', 'MAJOR', 'FATAL'];
export const opts = (xs: string[]) => xs.map((x) => ({ value: x, label: label(x) }));
export const LIKELIHOOD = ['Rare', 'Unlikely', 'Possible', 'Likely', 'Almost certain'].map((l, i) => ({ value: i + 1, label: `${i + 1} ${l}` }));
export const SEVERITY = ['Negligible', 'Minor', 'Moderate', 'Major', 'Catastrophic'].map((l, i) => ({ value: i + 1, label: `${i + 1} ${l}` }));
/** Shared hazard and incident report forms (also used on the self-service page). */
export const hazardFields = (departments: { value: number; label: string }[]): FieldDef[] => [
  { key: 'title', label: 'What is the hazard?', required: true }, { key: 'location', label: 'Where?', required: true },
  { key: 'hazardType', label: 'Type', type: 'select', required: true, options: opts(HAZARD_TYPES) },
  ...(departments.length ? [{ key: 'departmentId', label: 'Department', type: 'select' as const, options: departments, helper: 'Empty: whole site' }] : []),
  { key: 'likelihood', label: 'How likely is harm?', type: 'select', required: true, options: LIKELIHOOD },
  { key: 'severity', label: 'How bad could it be?', type: 'select', required: true, options: SEVERITY },
  { key: 'description', label: 'Details' }, { key: 'controls', label: 'Controls already in place' },
];

export const incidentFields = (departments: { value: number; label: string }[], withInjured: boolean): FieldDef[] => [
  { key: 'incidentType', label: 'Type', type: 'select', required: true, options: opts(INCIDENT_TYPES) },
  { key: 'occurredAt', label: 'When (UTC)', type: 'datetime-local', required: true }, { key: 'location', label: 'Where?', required: true },
  ...(departments.length ? [{ key: 'departmentId', label: 'Department', type: 'select' as const, options: departments }] : []),
  { key: 'severity', label: 'Severity', type: 'select', options: opts(SEVERITIES) },
  ...(withInjured ? [{ key: 'injuredEmployeeNo', label: 'Injured employee number', helper: 'Leave empty for a near miss' },
    { key: 'injuryType', label: 'Injury type' }, { key: 'lostDays', label: 'Lost work days', type: 'number' as const }] : []),
  { key: 'description', label: 'What happened?', required: true },
];

export async function incidentBody(v: Record<string, any>) {
  const { injuredEmployeeNo, ...rest } = v;
  const body: Record<string, any> = { ...rest };
  if (injuredEmployeeNo) body.injuredEmployeeId = (await findEmployee(injuredEmployeeNo)).id;
  for (const k of ['departmentId', 'lostDays']) if (body[k] !== undefined) body[k] = Number(body[k]);
  return body;
}
