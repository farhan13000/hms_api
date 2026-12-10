import { Router } from 'express';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { makeApp, problemOf } from '../../test/make-app.js';
import { newId } from '../lib/ids.js';
import { prisma } from '../lib/prisma.js';
import { idempotency, purgeExpiredIdempotencyKeys } from './idempotency.js';

let calls = 0;
const router = Router();
router.post('/payments', idempotency(), (req, res) => {
  calls += 1;
  res
    .status(201)
    .json({ paymentNo: `RCP-${calls}`, amountPaise: (req.body as { amountPaise: number }).amountPaise });
});
// The slow handler tells the test when it has started (the key is claimed by then) and waits until the test
// releases it, so "the first request is still running" holds however slow the network to Neon is.
let slowStarted: () => void = () => {};
let releaseSlow: () => void = () => {};
router.post('/slow', idempotency(), async (_req, res) => {
  const gate = new Promise<void>((r) => (releaseSlow = r));
  slowStarted();
  await gate;
  res.json({ ok: true });
});
router.post('/fails', idempotency(), () => {
  throw new Error('downstream failure');
});
// Refuses the first attempt (like 409 DUPLICATE_SUSPECTED), accepts a body that confirms.
router.post('/confirm', idempotency(), (req, res) => {
  if (!(req.body as { confirmed?: boolean }).confirmed) {
    res.status(409).json({ code: 'DUPLICATE_SUSPECTED' });
    return;
  }
  calls += 1;
  res.status(201).json({ created: calls });
});
router.post('/optional', idempotency({ required: false }), (_req, res) => {
  res.json({ ok: true });
});
const app = makeApp(router);

const waitForStored = async (key: string) => {
  for (let i = 0; i < 50; i++) {
    const row = await prisma.idempotencyKey.findFirst({ where: { key } });
    if (row?.status != null) return row;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('response was not stored');
};

beforeEach(() => {
  calls = 0;
});
afterAll(async () => {
  await prisma.$disconnect();
});

describe('idempotency (Neon test branch)', () => {
  it('replays the stored response for the same key + body; the handler runs once', async () => {
    const key = newId();
    const first = await request(app)
      .post('/payments')
      .set('Idempotency-Key', key)
      .send({ amountPaise: 50_000 });
    await waitForStored(key);
    const again = await request(app)
      .post('/payments')
      .set('Idempotency-Key', key)
      .send({ amountPaise: 50_000 });

    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.body).toEqual(first.body);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(calls).toBe(1);
  });

  it('treats the same body with keys in another order as the same request', async () => {
    const key = newId();
    await request(app).post('/payments').set('Idempotency-Key', key).send({ amountPaise: 1, note: 'x' });
    await waitForStored(key);
    const again = await request(app)
      .post('/payments')
      .set('Idempotency-Key', key)
      .set('Content-Type', 'application/json')
      .send('{"note":"x","amountPaise":1}');
    expect(again.headers['idempotent-replayed']).toBe('true');
  });

  it('rejects the same key with a different body: 409 IDEMPOTENCY_KEY_REUSED', async () => {
    const key = newId();
    await request(app).post('/payments').set('Idempotency-Key', key).send({ amountPaise: 50_000 });
    await waitForStored(key);
    const res = await request(app)
      .post('/payments')
      .set('Idempotency-Key', key)
      .send({ amountPaise: 90_000 });

    expect(res.status).toBe(409);
    expect(problemOf(res).code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(calls).toBe(1);
  });

  it('rejects a repeat while the first request is still running: 409 IDEMPOTENCY_KEY_IN_PROGRESS', async () => {
    const key = newId();
    const started = new Promise<void>((r) => (slowStarted = r));
    const slowDone = request(app)
      .post('/slow')
      .set('Idempotency-Key', key)
      .send({})
      .then((r) => r); // .then() sends the request now
    await started;
    const repeat = await request(app).post('/slow').set('Idempotency-Key', key).send({});

    expect(repeat.status).toBe(409);
    expect(problemOf(repeat).code).toBe('IDEMPOTENCY_KEY_IN_PROGRESS');
    releaseSlow();
    expect((await slowDone).status).toBe(200);
  });

  it('does not store 5xx responses, so the client can retry with the same key', async () => {
    const key = newId();
    const res = await request(app).post('/fails').set('Idempotency-Key', key).send({});
    expect(res.status).toBe(500);
    for (let i = 0; i < 30 && (await prisma.idempotencyKey.count({ where: { key } })) > 0; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(await prisma.idempotencyKey.count({ where: { key } })).toBe(0);
  });

  it('does not store 4xx responses: the same key works again with a corrected body', async () => {
    const key = newId();
    const refused = await request(app).post('/confirm').set('Idempotency-Key', key).send({});
    expect(refused.status).toBe(409);
    for (let i = 0; i < 30 && (await prisma.idempotencyKey.count({ where: { key } })) > 0; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(await prisma.idempotencyKey.count({ where: { key } })).toBe(0);

    const confirmed = await request(app)
      .post('/confirm')
      .set('Idempotency-Key', key)
      .send({ confirmed: true });
    expect(confirmed.status).toBe(201);
    await waitForStored(key);
    const replay = await request(app).post('/confirm').set('Idempotency-Key', key).send({ confirmed: true });
    expect(replay.status).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(calls).toBe(1);
  });

  it('requires a valid key on opted-in routes, unless optional', async () => {
    const missing = await request(app).post('/payments').send({ amountPaise: 1 });
    const invalid = await request(app)
      .post('/payments')
      .set('Idempotency-Key', 'short')
      .send({ amountPaise: 1 });
    const optional = await request(app).post('/optional').send({});

    expect(missing.status).toBe(400);
    expect(problemOf(missing).code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect(problemOf(invalid).code).toBe('IDEMPOTENCY_KEY_INVALID');
    expect(optional.status).toBe(200);
  });

  it('forgets entries after 24 hours', async () => {
    const key = newId();
    await request(app).post('/payments').set('Idempotency-Key', key).send({ amountPaise: 1 });
    await waitForStored(key);
    await prisma.idempotencyKey.updateMany({
      where: { key },
      data: { createdAt: new Date(Date.now() - 25 * 3600_000) },
    });

    const again = await request(app).post('/payments').set('Idempotency-Key', key).send({ amountPaise: 2 });
    expect(again.status).toBe(201); // a fresh request, not a 409
    expect(again.headers['idempotent-replayed']).toBeUndefined();

    const other = newId();
    await prisma.idempotencyKey.create({
      data: {
        key: other,
        userId: 'anonymous',
        method: 'POST',
        path: '/x',
        requestHash: 'h',
        createdAt: new Date(Date.now() - 48 * 3600_000),
      },
    });
    expect(await purgeExpiredIdempotencyKeys()).toBeGreaterThanOrEqual(1);
    expect(await prisma.idempotencyKey.count({ where: { key: other } })).toBe(0);
  });
});
