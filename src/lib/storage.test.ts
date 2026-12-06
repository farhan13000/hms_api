import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { app } from '../app.js';
import { createLocalStorage, storage, verifySignature } from './storage.js';
import { problemOf } from '../../test/make-app.js';

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

describe('storage (local folder)', () => {
  it('puts and gets a file with its content type', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hms-storage-'));
    dirs.push(dir);
    const s = createLocalStorage(dir);

    await s.put('lab-reports/2026/r1.pdf', Buffer.from('%PDF-1.4 test'), 'application/pdf');
    const file = await s.get('lab-reports/2026/r1.pdf');

    expect(file?.contentType).toBe('application/pdf');
    expect(file?.data.toString()).toBe('%PDF-1.4 test');
    expect(await s.get('lab-reports/2026/missing.pdf')).toBeNull();
  });

  it('refuses keys that could escape the folder', async () => {
    const s = createLocalStorage(await mkdtemp(join(tmpdir(), 'hms-storage-')));
    for (const bad of ['../secret', '/etc/passwd', 'a/../../b', 'a//b', 'dir/', 'a\\b']) {
      await expect(s.put(bad, Buffer.from('x'))).rejects.toMatchObject({ code: 'STORAGE_KEY_INVALID' });
    }
  });

  it('signs links that expire', () => {
    const now = Date.now();
    const url = new URL(storage.signedUrl('x/y.txt', 60), 'http://h');
    const expires = Number(url.searchParams.get('expires'));
    const sig = url.searchParams.get('sig') ?? '';

    expect(verifySignature('x/y.txt', expires, sig, now)).toBe(true);
    expect(verifySignature('x/other.txt', expires, sig, now)).toBe(false); // signature is per file
    expect(verifySignature('x/y.txt', expires, sig, now + 61_000)).toBe(false); // expired
  });
});

describe('GET /api/v1/files/* (signed links)', () => {
  it('serves a file for a valid link and refuses tampered or expired ones', async () => {
    const key = `tests/${Date.now()}/hello.txt`;
    await storage.put(key, Buffer.from('namaste'), 'text/plain');
    const url = storage.signedUrl(key, 60);

    const ok = await request(app).get(url);
    expect(ok.status).toBe(200);
    expect(ok.text).toBe('namaste');
    expect(ok.headers['content-type']).toMatch(/^text\/plain/);

    const tampered = await request(app).get(url.replace(/sig=[^&]+/, 'sig=AAAA'));
    expect(tampered.status).toBe(403);
    expect(problemOf(tampered).code).toBe('FILE_LINK_INVALID');

    const expired = await request(app).get(url.replace(/expires=\d+/, 'expires=1000'));
    expect(expired.status).toBe(403);
  });
});
