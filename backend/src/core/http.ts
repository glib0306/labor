import { Request, Response, NextFunction, RequestHandler } from 'express';

export class AppError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}

export const badRequest = (msg: string, details?: unknown) => new AppError(400, 'BAD_REQUEST', msg, details);
export const unauthorized = (msg = 'Authentication required') => new AppError(401, 'UNAUTHORIZED', msg);
export const forbidden = (msg = 'You do not have permission for this operation') => new AppError(403, 'FORBIDDEN', msg);
export const notFound = (what = 'Record') => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const conflict = (msg: string, details?: unknown) => new AppError(409, 'CONFLICT', msg, details);

/** Wraps an async route so rejected promises reach the error middleware (Express 4). */
export function ah(fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler {
  return (req, res, next) => {
    fn(req, res, next).catch(next);
  };
}

export function errorHandler(err: any, req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof AppError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
    return;
  }
  if (err && err.type === 'entity.parse.failed') {
    res.status(400).json({ error: { code: 'BAD_JSON', message: 'Request body is not valid JSON' } });
    return;
  }
  if (err && err.code === 'ER_DUP_ENTRY') {
    res.status(409).json({ error: { code: 'DUPLICATE', message: 'A record with the same unique value already exists' } });
    return;
  }
  if (err && err.sqlState === '45000') {
    res.status(409).json({ error: { code: 'IMMUTABLE', message: err.sqlMessage || 'Record is locked' } });
    return;
  }
  if (err && err.code === 'ER_NO_REFERENCED_ROW_2') {
    res.status(400).json({ error: { code: 'BAD_REFERENCE', message: 'A referenced record does not exist' } });
    return;
  }
  console.error(`[${new Date().toISOString()}] ${req.method} ${req.originalUrl}`, err);
  res.status(500).json({ error: { code: 'INTERNAL', message: 'Internal server error' } });
}

// ------------------------------------------------------------------ validation

type Src = Record<string, any>;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;

function missing(v: unknown): boolean {
  return v === undefined || v === null || v === '';
}

/**
 * Small validator so the backend has no schema-library dependency. Each reader
 * throws a 400 naming the field. `opt` variants return undefined when absent.
 */
export class Input {
  constructor(private src: Src) {}

  private fail(field: string, msg: string): never {
    throw badRequest(`${field}: ${msg}`, { field });
  }

  str(field: string, opts: { max?: number; min?: number; pattern?: RegExp } = {}): string {
    const v = this.src[field];
    if (missing(v)) this.fail(field, 'is required');
    return this.checkStr(field, v, opts);
  }
  optStr(field: string, opts: { max?: number; pattern?: RegExp } = {}): string | null | undefined {
    const v = this.src[field];
    if (v === null) return null;
    if (missing(v)) return undefined;
    return this.checkStr(field, v, opts);
  }
  private checkStr(field: string, v: unknown, opts: { max?: number; min?: number; pattern?: RegExp }): string {
    if (typeof v !== 'string') this.fail(field, 'must be text');
    const s = (v as string).trim();
    if (opts.min !== undefined && s.length < opts.min) this.fail(field, `must be at least ${opts.min} characters`);
    if (s.length > (opts.max || 255)) this.fail(field, `must be at most ${opts.max || 255} characters`);
    if (opts.pattern && !opts.pattern.test(s)) this.fail(field, 'has an invalid format');
    return s;
  }

  int(field: string, opts: { min?: number; max?: number } = {}): number {
    const v = this.src[field];
    if (missing(v)) this.fail(field, 'is required');
    return this.checkInt(field, v, opts);
  }
  optInt(field: string, opts: { min?: number; max?: number } = {}): number | null | undefined {
    const v = this.src[field];
    if (v === null) return null;
    if (missing(v)) return undefined;
    return this.checkInt(field, v, opts);
  }
  private checkInt(field: string, v: unknown, opts: { min?: number; max?: number }): number {
    const n = typeof v === 'number' ? v : Number(v);
    if (!Number.isInteger(n)) this.fail(field, 'must be a whole number');
    if (opts.min !== undefined && n < opts.min) this.fail(field, `must be >= ${opts.min}`);
    if (opts.max !== undefined && n > opts.max) this.fail(field, `must be <= ${opts.max}`);
    return n;
  }

  /** Decimal value kept as a normalized string so money never passes through floats unchecked. */
  decimal(field: string, opts: { scale?: number; min?: number } = {}): string {
    const v = this.src[field];
    if (missing(v)) this.fail(field, 'is required');
    return this.checkDecimal(field, v, opts);
  }
  optDecimal(field: string, opts: { scale?: number; min?: number } = {}): string | null | undefined {
    const v = this.src[field];
    if (v === null) return null;
    if (missing(v)) return undefined;
    return this.checkDecimal(field, v, opts);
  }
  private checkDecimal(field: string, v: unknown, opts: { scale?: number; min?: number }): string {
    const s = String(v).trim();
    const scale = opts.scale === undefined ? 2 : opts.scale;
    const re = new RegExp(`^-?\\d{1,13}(\\.\\d{1,${scale}})?$`);
    if (!re.test(s)) this.fail(field, `must be a number with at most ${scale} decimal places`);
    if (opts.min !== undefined && Number(s) < opts.min) this.fail(field, `must be >= ${opts.min}`);
    return s;
  }

  date(field: string): string {
    const v = this.src[field];
    if (missing(v)) this.fail(field, 'is required');
    return this.checkDate(field, v);
  }
  optDate(field: string): string | null | undefined {
    const v = this.src[field];
    if (v === null) return null;
    if (missing(v)) return undefined;
    return this.checkDate(field, v);
  }
  private checkDate(field: string, v: unknown): string {
    if (typeof v !== 'string' || !DATE_RE.test(v) || isNaN(Date.parse(`${v}T00:00:00Z`))) {
      this.fail(field, 'must be a date YYYY-MM-DD');
    }
    const d = new Date(`${v}T00:00:00Z`);
    if (d.toISOString().slice(0, 10) !== v) this.fail(field, 'is not a real calendar date');
    return v as string;
  }

  /** Returns a UTC SQL DATETIME string. Inputs without an offset are taken as UTC. */
  datetime(field: string): string {
    const v = this.src[field];
    if (missing(v)) this.fail(field, 'is required');
    if (typeof v !== 'string' || !DATETIME_RE.test(v)) this.fail(field, 'must be an ISO date-time');
    const hasZone = /(Z|[+-]\d{2}:?\d{2})$/.test(v);
    const d = new Date(hasZone ? v : `${v.replace(' ', 'T')}Z`);
    if (isNaN(d.getTime())) this.fail(field, 'must be an ISO date-time');
    return d.toISOString().slice(0, 19).replace('T', ' ');
  }

  time(field: string): string {
    const v = this.src[field];
    if (missing(v) || typeof v !== 'string' || !TIME_RE.test(v)) this.fail(field, 'must be a time HH:MM');
    return (v as string).length === 5 ? `${v}:00` : (v as string);
  }

  oneOf<T extends string>(field: string, values: readonly T[]): T {
    const v = this.src[field];
    if (missing(v)) this.fail(field, 'is required');
    if (!values.includes(v)) this.fail(field, `must be one of ${values.join(', ')}`);
    return v as T;
  }
  optOneOf<T extends string>(field: string, values: readonly T[]): T | undefined {
    const v = this.src[field];
    if (missing(v)) return undefined;
    if (!values.includes(v)) this.fail(field, `must be one of ${values.join(', ')}`);
    return v as T;
  }

  bool(field: string, fallback?: boolean): boolean {
    const v = this.src[field];
    if (missing(v)) {
      if (fallback === undefined) this.fail(field, 'is required');
      return fallback as boolean;
    }
    if (v === true || v === 'true' || v === 1 || v === '1') return true;
    if (v === false || v === 'false' || v === 0 || v === '0') return false;
    return this.fail(field, 'must be true or false');
  }

  intList(field: string): number[] {
    const v = this.src[field];
    if (!Array.isArray(v)) this.fail(field, 'must be a list');
    return (v as unknown[]).map((x, i) => this.checkInt(`${field}[${i}]`, x, { min: 1 }));
  }

  raw(field: string): any {
    return this.src[field];
  }
}

export const input = (src: Src | undefined) => new Input(src || {});

// ------------------------------------------------------------------ paging

export interface Paging {
  page: number;
  pageSize: number;
  offset: number;
}

export function paging(q: Src, maxSize = 200): Paging {
  const page = Math.max(1, parseInt(q.page, 10) || 1);
  const pageSize = Math.min(maxSize, Math.max(1, parseInt(q.pageSize, 10) || 25));
  return { page, pageSize, offset: (page - 1) * pageSize };
}

/** Maps a client sort key to a whitelisted SQL column, so ORDER BY never takes raw input. */
export function sortClause(q: Src, allowed: Record<string, string>, fallback: string): string {
  const key = typeof q.sort === 'string' ? q.sort : '';
  const desc = key.startsWith('-');
  const col = allowed[desc ? key.slice(1) : key];
  return col ? `${col} ${desc ? 'DESC' : 'ASC'}` : fallback;
}

export function pageResult<T>(rows: T[], total: number, p: Paging) {
  return { data: rows, page: p.page, pageSize: p.pageSize, total };
}
