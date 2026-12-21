import mysql, { Pool, PoolConnection, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { config } from '../config';

let pool: Pool | null = null;

export function getPool(): Pool {
  if (!pool) {
    pool = mysql.createPool({
      host: config.db.host,
      port: config.db.port,
      user: config.db.user,
      password: config.db.password,
      database: config.db.database,
      connectionLimit: config.db.connectionLimit,
      charset: 'utf8mb4',
      timezone: 'Z',
      dateStrings: true,
      decimalNumbers: false,
      supportBigNumbers: true,
    });
  }
  return pool;
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

/** Anything that can run a query: the pool or a connection inside a transaction. */
export type Db = Pool | PoolConnection;

export async function query<T = any>(sql: string, params: any[] = [], db: Db = getPool()): Promise<T[]> {
  const [rows] = await db.query<RowDataPacket[]>(sql, params);
  return rows as unknown as T[];
}

export async function queryOne<T = any>(sql: string, params: any[] = [], db: Db = getPool()): Promise<T | null> {
  const rows = await query<T>(sql, params, db);
  return rows.length ? rows[0] : null;
}

export async function execute(sql: string, params: any[] = [], db: Db = getPool()): Promise<ResultSetHeader> {
  const [res] = await db.query<ResultSetHeader>(sql, params);
  return res;
}

/** Runs fn inside a transaction; commits on success, rolls back on any error. */
export async function withTransaction<T>(fn: (conn: PoolConnection) => Promise<T>): Promise<T> {
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/** UTC timestamp in the `YYYY-MM-DD HH:MM:SS` format MySQL 5.6.3 DATETIME accepts. */
export function nowSql(d: Date = new Date()): string {
  return d.toISOString().slice(0, 19).replace('T', ' ');
}
