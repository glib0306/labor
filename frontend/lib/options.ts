import { useLoad } from '../components/ui';
import { get } from './api';

/** Reference lists used by forms (departments, branches, positions...). */
export function useOrgOptions() {
  const { data } = useLoad(async () => {
    const [d, b, p] = await Promise.all([
      get('/departments?pageSize=1000&sort=name'), get('/branches?pageSize=1000&sort=name'), get('/positions?pageSize=1000'),
    ]);
    return {
      departments: d.data.map((x: any) => ({ value: x.id, label: x.name })),
      branches: b.data.map((x: any) => ({ value: x.id, label: x.name })),
      positions: p.data.map((x: any) => ({ value: x.id, label: x.title })),
    };
  }, []);
  return data || { departments: [], branches: [], positions: [] };
}

export const CATEGORIES = ['PERMANENT', 'TEMPORARY', 'CONTRACT', 'SEASONAL', 'PART_TIME', 'FULL_TIME', 'CASUAL', 'DAILY_WAGE', 'FREELANCE', 'INTERNSHIP', 'TRAINEE']
  .map((c) => ({ value: c, label: c.replace(/_/g, ' ').toLowerCase().replace(/^./, (s) => s.toUpperCase()) }));
export const PAY_BASIS = [{ value: 'MONTHLY', label: 'Monthly salary' }, { value: 'DAILY', label: 'Daily wage' }, { value: 'HOURLY', label: 'Hourly wage' }];
