import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import mysql from 'mysql2/promise';
import { config } from '../config';

/**
 * Version-controlled migrations (SRS 7.3). Each file in backend/migrations runs
 * once, in name order, and is recorded with its checksum. A changed checksum of an
 * applied file stops the run: applied migrations must never be edited.
 */
export async function migrate(log: (m: string) => void = console.log): Promise<string[]> {
  const conn = await mysql.createConnection({
    host: config.db.host,
    port: config.db.port,
    user: config.db.user,
    password: config.db.password,
    multipleStatements: true,
    charset: 'utf8mb4',
  });
  const applied: string[] = [];
  try {
    await conn.query(
      `CREATE DATABASE IF NOT EXISTS \`${config.db.database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
    );
    await conn.query(`USE \`${config.db.database}\``);
    await conn.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version VARCHAR(191) NOT NULL PRIMARY KEY,
      checksum CHAR(64) NOT NULL,
      applied_at DATETIME NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

    const [rows] = await conn.query<any[]>('SELECT version, checksum FROM schema_migrations');
    const done = new Map<string, string>(rows.map((r: any) => [r.version, r.checksum]));

    const dir = path.join(config.backendRoot, 'migrations');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      const sql = fs.readFileSync(path.join(dir, file), 'utf8');
      const checksum = crypto.createHash('sha256').update(sql).digest('hex');
      const prior = done.get(file);
      if (prior) {
        if (prior !== checksum) {
          throw new Error(`Migration ${file} was modified after it was applied. Add a new migration instead.`);
        }
        continue;
      }
      log(`Applying ${file}`);
      await conn.query(sql);
      await conn.query('INSERT INTO schema_migrations (version, checksum, applied_at) VALUES (?, ?, UTC_TIMESTAMP())', [
        file,
        checksum,
      ]);
      applied.push(file);
    }
    if (!applied.length) log('Database schema is up to date.');
    return applied;
  } finally {
    await conn.end();
  }
}

if (require.main === module) {
  migrate().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}
