import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { pipeline, Transform } from 'stream';
import { config } from '../config';
import { execute, nowSql, closePool } from '../db/pool';

/**
 * Encrypted database backup and restore (SRS 9.7, 10.2, 14).
 *   npm run backup                 dump -> gzip -> AES-256-GCM file in storage/backups
 *   npm run backup -- --verify F   decrypt + decompress F fully and check its hash
 *   npm run restore -- F --yes     replace the database with backup F
 * The backup key lives in the key directory, never next to the backup files.
 * File format: "ILWMSBK1" | 12-byte IV | ciphertext | 16-byte GCM tag.
 */
const MAGIC = Buffer.from('ILWMSBK1');
const MYSQL_BIN = process.env.MYSQL_BIN_DIR || (process.platform === 'win32' && fs.existsSync('C:/xampp/mysql/bin') ? 'C:/xampp/mysql/bin' : '');
const bin = (name: string) => (MYSQL_BIN ? path.join(MYSQL_BIN, process.platform === 'win32' ? `${name}.exe` : name) : name);
const backupDir = () => path.join(config.storageDir, 'backups');

function backupKey(): Buffer {
  const file = path.join(config.keyDir, 'backup.key');
  if (!fs.existsSync(file)) {
    fs.mkdirSync(config.keyDir, { recursive: true });
    fs.writeFileSync(file, crypto.randomBytes(32).toString('base64'), { mode: 0o600 });
  }
  return Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64');
}

function dbArgs(): string[] {
  const a = [`--host=${config.db.host}`, `--port=${config.db.port}`, `--user=${config.db.user}`];
  if (config.db.password) a.push(`--password=${config.db.password}`);
  return a;
}

async function log(op: string, type: string, file: string | null, sha: string | null, size: number | null, status: string, message: string) {
  try {
    await execute('INSERT INTO backup_logs (operation, backup_type, file_name, sha256, size_bytes, status, message, performed_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [op, type, file, sha, size, status, message.slice(0, 1000), process.env.USERNAME || process.env.USER || 'cli', nowSql()]);
  } catch (e) {
    console.error('Could not write backup log:', (e as Error).message);
  }
}

export async function backup(type = 'FULL'): Promise<string> {
  fs.mkdirSync(backupDir(), { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
  const name = `ilwms-${config.db.database}-${stamp}.sql.gz.enc`;
  const file = path.join(backupDir(), name);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', backupKey(), iv);
  const out = fs.createWriteStream(file);
  out.write(Buffer.concat([MAGIC, iv]));
  // Appends the GCM tag once the cipher has flushed its last block.
  const withTag = new Transform({
    transform(chunk, _enc, cb) { cb(null, chunk); },
    flush(cb) { cb(null, cipher.getAuthTag()); },
  });
  const dump = spawn(bin('mysqldump'), [...dbArgs(), '--single-transaction', '--routines', '--triggers', '--hex-blob', '--default-character-set=utf8mb4',
    '--databases', config.db.database]);
  let stderr = '';
  dump.stderr.on('data', (d) => { stderr += d; });
  const exit = new Promise<number>((res, rej) => { dump.on('error', rej); dump.on('close', res); });
  let streamErr: Error | null = null;
  await new Promise<void>((res) => pipeline(dump.stdout, zlib.createGzip({ level: 6 }), cipher, withTag, out, (err) => { streamErr = err || null; res(); }));
  const code = await exit.catch((e: Error) => { stderr = stderr || e.message; return -1; });
  if (code !== 0 || streamErr) {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    await log('BACKUP', type, name, null, null, 'FAILED', stderr || `mysqldump exited ${code}`);
    throw new Error(`mysqldump failed: ${stderr || code}`);
  }
  const sha = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  fs.writeFileSync(`${file}.sha256`, `${sha}  ${name}\n`);
  const size = fs.statSync(file).size;
  await verify(file, false);
  await log('BACKUP', type, name, sha, size, 'SUCCESS', 'Created and verified');
  return file;
}

/** Streams a backup through decryption and decompression; GCM authentication fails on any tampering. */
function openBackup(file: string): NodeJS.ReadableStream {
  const fd = fs.openSync(file, 'r');
  const size = fs.fstatSync(fd).size;
  const head = Buffer.alloc(20);
  fs.readSync(fd, head, 0, 20, 0);
  if (!head.slice(0, 8).equals(MAGIC)) throw new Error('Not an ILWMS backup file');
  const tag = Buffer.alloc(16);
  fs.readSync(fd, tag, 0, 16, size - 16);
  fs.closeSync(fd);
  const decipher = crypto.createDecipheriv('aes-256-gcm', backupKey(), head.slice(8, 20));
  decipher.setAuthTag(tag);
  const body = fs.createReadStream(file, { start: 20, end: size - 17 });
  const gunzip = zlib.createGunzip();
  body.on('error', (e) => gunzip.emit('error', e));
  decipher.on('error', (e) => gunzip.emit('error', e));
  return body.pipe(decipher).pipe(gunzip);
}

export async function verify(file: string, record = true): Promise<number> {
  const shaFile = `${file}.sha256`;
  if (fs.existsSync(shaFile)) {
    const expected = fs.readFileSync(shaFile, 'utf8').split(/\s+/)[0];
    const actual = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    if (expected !== actual) throw new Error('Checksum mismatch: the backup file was changed or damaged');
  }
  let bytes = 0;
  let sawEnd = false;
  await new Promise<void>((res, rej) => {
    const s = openBackup(file);
    s.on('data', (c: Buffer) => { bytes += c.length; if (c.includes('Dump completed')) sawEnd = true; });
    s.on('end', () => res());
    s.on('error', (e: Error) => rej(new Error(`Backup failed its integrity check (wrong key, damaged or altered file): ${e.message}`)));
  });
  if (!sawEnd) throw new Error('Backup is incomplete (no "Dump completed" marker)');
  if (record) await log('VERIFY', 'FULL', path.basename(file), null, bytes, 'SUCCESS', `Decrypted ${bytes} bytes of SQL`);
  return bytes;
}

export async function restore(file: string): Promise<void> {
  await verify(file, false);
  const mysql = spawn(bin('mysql'), [...dbArgs(), '--default-character-set=utf8mb4']);
  let stderr = '';
  mysql.stderr.on('data', (d) => { stderr += d; });
  const exit = new Promise<number>((res, rej) => { mysql.on('error', rej); mysql.on('close', res); });
  await new Promise<void>((res, rej) => pipeline(openBackup(file) as any, mysql.stdin, (err) => (err ? rej(err) : res())));
  const code = await exit;
  if (code !== 0) {
    await log('RESTORE', 'FULL', path.basename(file), null, null, 'FAILED', stderr);
    throw new Error(`mysql restore failed: ${stderr}`);
  }
  await log('RESTORE', 'FULL', path.basename(file), null, null, 'SUCCESS', 'Restored');
}

/** Keeps daily backups for `days` and the first backup of each month as the monthly archive. */
export function prune(days = 35): string[] {
  const dir = backupDir();
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql.gz.enc')).sort();
  const firstOfMonth = new Set<string>();
  const seenMonth = new Set<string>();
  for (const f of files) {
    const m = /-(\d{6})\d{2}T/.exec(f);
    if (m && !seenMonth.has(m[1])) { seenMonth.add(m[1]); firstOfMonth.add(f); }
  }
  const cutoff = Date.now() - days * 86400000;
  const removed: string[] = [];
  for (const f of files) {
    const full = path.join(dir, f);
    if (!firstOfMonth.has(f) && fs.statSync(full).mtimeMs < cutoff) {
      fs.unlinkSync(full);
      if (fs.existsSync(`${full}.sha256`)) fs.unlinkSync(`${full}.sha256`);
      removed.push(f);
    }
  }
  return removed;
}

if (require.main === module) {
  (async () => {
    const [cmd, arg, flag] = process.argv.slice(2);
    if (cmd === 'restore') {
      if (!arg || flag !== '--yes') throw new Error('Usage: npm run restore -- <backup file> --yes   (replaces the current database)');
      await restore(path.resolve(arg));
      console.log('Restore complete. Restart the server so pending migrations are applied.');
    } else if (cmd === '--verify') {
      console.log(`Verified: ${await verify(path.resolve(arg))} bytes of SQL`);
    } else {
      const f = await backup();
      console.log(`Backup written and verified: ${f}`);
      const removed = prune();
      if (removed.length) console.log(`Pruned ${removed.length} old daily backups`);
    }
  })()
    .catch((e) => { console.error(e.message || e); process.exitCode = 1; })
    .finally(() => closePool());
}
