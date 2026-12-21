import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { config } from '../config';
import { badRequest } from './http';

/**
 * Document storage (FR-REC-005, SRS 10.2). Files are encrypted with the data key
 * (AES-256-GCM) and written under the storage directory; the database keeps metadata only.
 * File format: "ILWF1" | 12-byte IV | ciphertext | 16-byte tag.
 */
const MAGIC = Buffer.from('ILWF1');
export const MAX_DOCUMENT_BYTES = 4 * 1024 * 1024;

/** The type is taken from the file's own bytes, not from the name or the browser's claim. */
const SIGNATURES: { mime: string; ext: string[]; test: (b: Buffer) => boolean }[] = [
  { mime: 'application/pdf', ext: ['.pdf'], test: (b) => b.slice(0, 5).toString('latin1') === '%PDF-' },
  { mime: 'image/png', ext: ['.png'], test: (b) => b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: 'image/jpeg', ext: ['.jpg', '.jpeg'], test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  {
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ext: ['.docx'],
    test: (b) => b.slice(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])),
  },
];

export function detectDocument(fileName: string, data: Buffer): { mime: string } {
  if (!data.length) throw badRequest('The file is empty');
  if (data.length > MAX_DOCUMENT_BYTES) throw badRequest(`Files may be at most ${MAX_DOCUMENT_BYTES / 1024 / 1024} MB`);
  const ext = path.extname(fileName).toLowerCase();
  const sig = SIGNATURES.find((s) => s.ext.includes(ext));
  if (!sig) throw badRequest('Only PDF, PNG, JPEG and Word (.docx) files are accepted');
  if (!sig.test(data)) throw badRequest(`The file content is not a valid ${ext} file`);
  return { mime: sig.mime };
}

/** Safe display name: no path parts, no control characters. */
export function cleanFileName(name: string): string {
  const base = path.basename(String(name || '').replace(/\\/g, '/')).replace(/[\x00-\x1f"<>|:*?]/g, '_').trim();
  return (base || 'document').slice(0, 191);
}

export function saveEncrypted(subdir: string, data: Buffer): { storagePath: string; sha256: string } {
  const sha = crypto.createHash('sha256').update(data).digest('hex');
  const rel = path.join(subdir, `${crypto.randomBytes(16).toString('hex')}.bin`);
  const full = path.join(config.storageDir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', config.dataKey, iv);
  const body = Buffer.concat([cipher.update(data), cipher.final()]);
  fs.writeFileSync(full, Buffer.concat([MAGIC, iv, body, cipher.getAuthTag()]), { mode: 0o600 });
  return { storagePath: rel.replace(/\\/g, '/'), sha256: sha };
}

export function readEncrypted(storagePath: string, expectedSha?: string): Buffer {
  const root = path.resolve(config.storageDir);
  const full = path.resolve(root, storagePath);
  if (!full.startsWith(root + path.sep)) throw badRequest('Invalid storage path');
  const raw = fs.readFileSync(full);
  if (!raw.slice(0, 5).equals(MAGIC)) throw new Error('Stored file has an unknown format');
  const decipher = crypto.createDecipheriv('aes-256-gcm', config.dataKey, raw.slice(5, 17));
  decipher.setAuthTag(raw.slice(raw.length - 16));
  const data = Buffer.concat([decipher.update(raw.slice(17, raw.length - 16)), decipher.final()]);
  if (expectedSha && crypto.createHash('sha256').update(data).digest('hex') !== expectedSha) throw new Error('Stored file failed its integrity check');
  return data;
}

/** Decodes a base64 upload (optionally a data: URL) from a JSON body. */
export function decodeUpload(value: unknown): Buffer {
  if (typeof value !== 'string' || !value) throw badRequest('content: base64 file data is required');
  const b64 = value.replace(/^data:[^,]*,/, '');
  if (!/^[A-Za-z0-9+/=\s]+$/.test(b64)) throw badRequest('content: must be base64');
  return Buffer.from(b64, 'base64');
}
