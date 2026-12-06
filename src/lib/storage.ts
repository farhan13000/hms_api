import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { env } from '../config/env.js';
import { badRequest } from './errors.js';

export type StoredFile = { data: Buffer; contentType: string };

/** Where files live. Today: a local folder; from D01: Cloudflare R2. Callers only see this interface. */
export interface Storage {
  put(key: string, data: Buffer | Uint8Array, contentType?: string): Promise<void>;
  get(key: string): Promise<StoredFile | null>;
  /** A time-limited URL the browser can open, e.g. for a lab report PDF. */
  signedUrl(key: string, expiresInSeconds?: number): string;
}

// Keys look like "lab-reports/2026/abc.pdf": letters, digits, - _ . and / between parts; no "..", no leading "/".
const KEY_FORMAT = /^(?!\/)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._\-/]{1,512}$/;

export function assertKey(key: string): string {
  if (!KEY_FORMAT.test(key) || key.endsWith('/'))
    throw badRequest('STORAGE_KEY_INVALID', `Invalid file key "${key}".`);
  return key;
}

const sign = (key: string, expires: number) =>
  createHmac('sha256', env.FILE_URL_SECRET).update(`${key}\n${expires}`).digest('base64url');

/** Checks a signed URL's expiry and signature (used by GET /api/v1/files/*). */
export function verifySignature(key: string, expires: number, signature: string, now = Date.now()): boolean {
  if (!Number.isSafeInteger(expires) || expires * 1000 < now) return false;
  const expected = Buffer.from(sign(key, expires));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** Local-folder storage (STORAGE_DIR, git-ignored). The content type is kept in a small side file. */
export function createLocalStorage(root: string = env.STORAGE_DIR): Storage {
  const base = resolve(root);
  const pathOf = (key: string) => {
    const full = resolve(join(base, assertKey(key)));
    if (!full.startsWith(base + sep)) throw badRequest('STORAGE_KEY_INVALID', `Invalid file key "${key}".`);
    return full;
  };
  return {
    async put(key, data, contentType = 'application/octet-stream') {
      const file = pathOf(key);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, data);
      await writeFile(`${file}.meta.json`, JSON.stringify({ contentType }));
    },
    async get(key) {
      const file = pathOf(key);
      try {
        const [data, meta] = await Promise.all([readFile(file), readFile(`${file}.meta.json`, 'utf8')]);
        const { contentType } = JSON.parse(meta) as { contentType: string };
        return { data, contentType };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
      }
    },
    signedUrl(key, expiresInSeconds = 300) {
      assertKey(key);
      const expires = Math.floor(Date.now() / 1000) + expiresInSeconds;
      const path = key.split('/').map(encodeURIComponent).join('/');
      return `/api/v1/files/${path}?expires=${expires}&sig=${sign(key, expires)}`;
    },
  };
}

export const storage: Storage = createLocalStorage();
