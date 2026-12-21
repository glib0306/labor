import { Router, Request } from 'express';
import { ah, input, Input, notFound, paging, pageResult, sortClause } from './http';
import { requirePerm, orgOf } from './auth';
import { audit } from './audit';
import { query, queryOne, execute, nowSql } from '../db/pool';

export type FieldType = 'str' | 'int' | 'decimal' | 'date' | 'time' | 'bool' | 'enum';

export interface FieldSpec {
  col: string; // database column
  key: string; // JSON key
  type: FieldType;
  required?: boolean;
  max?: number;
  values?: readonly string[];
  scale?: number;
  default?: unknown;
  /** Integer foreign key to a table that must belong to the same organization. */
  orgRef?: string;
}

function readField(i: Input, f: FieldSpec, creating: boolean): unknown {
  const req = creating && f.required;
  switch (f.type) {
    case 'str':
      return req ? i.str(f.key, { max: f.max }) : i.optStr(f.key, { max: f.max });
    case 'int':
      return req ? i.int(f.key) : i.optInt(f.key);
    case 'decimal':
      return req ? i.decimal(f.key, { scale: f.scale }) : i.optDecimal(f.key, { scale: f.scale });
    case 'date':
      return req ? i.date(f.key) : i.optDate(f.key);
    case 'time':
      return req || i.raw(f.key) !== undefined ? i.time(f.key) : undefined;
    case 'bool':
      return i.raw(f.key) === undefined ? (creating ? f.default : undefined) : i.bool(f.key) ? 1 : 0;
    case 'enum':
      return req ? i.oneOf(f.key, f.values!) : i.optOneOf(f.key, f.values!);
  }
}

function camel(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[k.replace(/_([a-z])/g, (_, c) => c.toUpperCase())] = v;
  return out;
}
export const toCamel = camel;
export const camelRows = (rows: Record<string, unknown>[]) => rows.map(camel);

async function checkOrgRefs(orgId: number, fields: FieldSpec[], values: Record<string, unknown>): Promise<void> {
  for (const f of fields) {
    const v = values[f.col];
    if (f.orgRef && v !== undefined && v !== null) {
      const ok = await queryOne(`SELECT id FROM ${f.orgRef} WHERE id = ? AND organization_id = ?`, [v, orgId]);
      if (!ok) throw notFound(`${f.key} reference`);
    }
  }
}

/**
 * Registers list/get/create/update routes for a table owned by an organization.
 * Every query is filtered by the caller's organization (BR-016); writes are audited.
 */
export function orgCrud(
  router: Router,
  opts: {
    path: string;
    table: string;
    entity: string;
    readPerm: string;
    writePerm: string;
    fields: FieldSpec[];
    defaults?: Record<string, unknown>;
    search?: string[];
    sort?: Record<string, string>;
    defaultSort?: string;
    hasUpdatedAt?: boolean;
    hasCreatedAt?: boolean;
    hasStatus?: boolean;
  },
): void {
  const hasUpdated = opts.hasUpdatedAt !== false;
  const sortMap = opts.sort || { code: 'code', name: 'name', id: 'id' };

  router.get(
    opts.path,
    requirePerm(opts.readPerm),
    ah(async (req, res) => {
      const orgId = orgOf(req);
      const p = paging(req.query, 1000);
      let where = 'WHERE organization_id = ?';
      const params: unknown[] = [orgId];
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      if (q && opts.search && opts.search.length) {
        where += ` AND (${opts.search.map((c) => `${c} LIKE ?`).join(' OR ')})`;
        opts.search.forEach(() => params.push(`%${q}%`));
      }
      const total = (await queryOne<any>(`SELECT COUNT(*) AS n FROM ${opts.table} ${where}`, params))!.n;
      const rows = await query(
        `SELECT * FROM ${opts.table} ${where} ORDER BY ${sortClause(req.query, sortMap, opts.defaultSort || 'id')} LIMIT ? OFFSET ?`,
        [...params, p.pageSize, p.offset],
      );
      res.json(pageResult(camelRows(rows), Number(total), p));
    }),
  );

  router.get(
    `${opts.path}/:id`,
    requirePerm(opts.readPerm),
    ah(async (req, res) => {
      const row = await queryOne(`SELECT * FROM ${opts.table} WHERE id = ? AND organization_id = ?`, [req.params.id, orgOf(req)]);
      if (!row) throw notFound(opts.entity);
      res.json(camel(row));
    }),
  );

  router.post(
    opts.path,
    requirePerm(opts.writePerm),
    ah(async (req, res) => {
      const orgId = orgOf(req);
      const i = input(req.body);
      const values: Record<string, unknown> = { ...(opts.defaults || {}) };
      for (const f of opts.fields) {
        const v = readField(i, f, true);
        if (v !== undefined) values[f.col] = v;
      }
      await checkOrgRefs(orgId, opts.fields, values);
      values.organization_id = orgId;
      if (opts.hasCreatedAt !== false) values.created_at = nowSql();
      if (hasUpdated) values.updated_at = nowSql();
      const cols = Object.keys(values);
      const r = await execute(
        `INSERT INTO ${opts.table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
        cols.map((c) => values[c]),
      );
      const row = await queryOne(`SELECT * FROM ${opts.table} WHERE id = ?`, [r.insertId]);
      await audit(req, { action: 'CREATE', entityType: opts.entity, entityId: r.insertId, organizationId: orgId, after: row });
      res.status(201).json(camel(row!));
    }),
  );

  router.put(
    `${opts.path}/:id`,
    requirePerm(opts.writePerm),
    ah(async (req: Request, res) => {
      const orgId = orgOf(req);
      const before = await queryOne(`SELECT * FROM ${opts.table} WHERE id = ? AND organization_id = ?`, [req.params.id, orgId]);
      if (!before) throw notFound(opts.entity);
      const i = input(req.body);
      const values: Record<string, unknown> = {};
      for (const f of opts.fields) {
        const v = readField(i, f, false);
        if (v !== undefined) values[f.col] = v;
      }
      if (opts.hasStatus && req.body && req.body.status !== undefined) values.status = i.oneOf('status', ['ACTIVE', 'INACTIVE']);
      await checkOrgRefs(orgId, opts.fields, values);
      if (hasUpdated) values.updated_at = nowSql();
      const cols = Object.keys(values);
      if (cols.length) {
        await execute(`UPDATE ${opts.table} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [
          ...cols.map((c) => values[c]),
          req.params.id,
        ]);
      }
      const after = await queryOne(`SELECT * FROM ${opts.table} WHERE id = ?`, [req.params.id]);
      await audit(req, { action: 'UPDATE', entityType: opts.entity, entityId: req.params.id, organizationId: orgId, before, after });
      res.json(camel(after!));
    }),
  );
}
