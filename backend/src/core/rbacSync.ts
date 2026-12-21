import { PERMISSIONS, ROLES } from './permissions';
import { query, queryOne, execute } from '../db/pool';

/**
 * Brings the permission catalog and system roles up to date. Runs at every start, so an
 * upgrade that adds a module also grants its new permissions to the roles that get them by
 * default. Grants an administrator removed from an existing permission are left removed:
 * only permissions that did not exist before this run are added to existing roles.
 */
export async function syncRbac(log: (m: string) => void = () => undefined): Promise<void> {
  const known = new Set((await query<{ code: string }>('SELECT code FROM permissions')).map((p) => p.code));
  const added = Object.keys(PERMISSIONS).filter((p) => !known.has(p));
  for (const [code, description] of Object.entries(PERMISSIONS)) {
    await execute('INSERT INTO permissions (code, description) VALUES (?, ?) ON DUPLICATE KEY UPDATE description = VALUES(description)', [code, description]);
  }
  for (const role of ROLES) {
    await execute('INSERT INTO roles (code, name, is_system) VALUES (?, ?, 1) ON DUPLICATE KEY UPDATE name = VALUES(name)', [role.code, role.name]);
    const r = (await queryOne<any>('SELECT id FROM roles WHERE code = ?', [role.code]))!;
    const existing = Number((await queryOne<any>('SELECT COUNT(*) AS n FROM role_permissions WHERE role_id = ?', [r.id]))!.n);
    // New roles get their full default set; SYSTEM_ADMIN always holds everything.
    const grant = existing === 0 || role.code === 'SYSTEM_ADMIN' ? role.perms : role.perms.filter((p) => added.includes(p));
    for (const p of grant) {
      await execute('INSERT IGNORE INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE code = ?', [r.id, p]);
    }
  }
  if (added.length) log(`Added ${added.length} new permission(s): ${added.join(', ')}`);
}
