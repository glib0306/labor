import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

/**
 * Configuration is read from environment variables, falling back to a local
 * `.env` file in the backend folder. Nothing here requires network access.
 */
function loadDotEnv(file: string): void {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
}

const backendRoot = path.resolve(__dirname, '..', __dirname.includes(`${path.sep}dist${path.sep}`) ? '..' : '');
loadDotEnv(path.join(backendRoot, '.env'));

function env(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v !== undefined && v !== '') return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing required configuration value ${name}`);
}

/**
 * Secrets live in a key directory outside the database and outside backups
 * (SRS 10.2). On first start a random key is generated if none exists.
 */
function loadOrCreateKey(dir: string, name: string): Buffer {
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, crypto.randomBytes(32).toString('base64'), { mode: 0o600 });
  }
  const key = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64');
  if (key.length !== 32) throw new Error(`Key file ${file} must contain 32 base64-encoded bytes`);
  return key;
}

const keyDir = path.resolve(backendRoot, env('ILWMS_KEY_DIR', '../keys'));

export const config = {
  backendRoot,
  env: env('NODE_ENV', 'development'),
  port: parseInt(env('PORT', '3000'), 10),
  host: env('HOST', '0.0.0.0'),
  db: {
    host: env('DB_HOST', '127.0.0.1'),
    port: parseInt(env('DB_PORT', '3306'), 10),
    user: env('DB_USER', 'root'),
    password: env('DB_PASSWORD', ''),
    database: env('DB_NAME', 'ilwms_db'),
    connectionLimit: parseInt(env('DB_POOL', '20'), 10),
  },
  auth: {
    accessTokenTtlSec: parseInt(env('ACCESS_TOKEN_TTL_SEC', '900'), 10),
    refreshTokenTtlSec: parseInt(env('REFRESH_TOKEN_TTL_SEC', String(8 * 3600)), 10),
    maxFailedAttempts: parseInt(env('MAX_FAILED_LOGINS', '5'), 10),
    lockoutMinutes: parseInt(env('LOCKOUT_MINUTES', '15'), 10),
  },
  keyDir,
  get jwtKey(): Buffer {
    return loadOrCreateKey(keyDir, 'jwt.key');
  },
  get dataKey(): Buffer {
    return loadOrCreateKey(keyDir, 'data.key');
  },
  aiEngineUrl: env('AI_ENGINE_URL', 'http://127.0.0.1:5051'),
  frontendDir: path.resolve(backendRoot, env('FRONTEND_DIR', '../frontend/out')),
  storageDir: path.resolve(backendRoot, env('STORAGE_DIR', '../storage')),
};
