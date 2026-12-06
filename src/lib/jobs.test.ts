import { describe, expect, it } from 'vitest';
import { defineJob, drainJobs, enqueue } from './jobs.js';

describe('jobs', () => {
  it('runs a job after the current code, not inside it', async () => {
    const seen: number[] = [];
    defineJob<{ n: number }>('test.record', ({ n }) => {
      seen.push(n);
      return Promise.resolve();
    });

    enqueue('test.record', { n: 1 });
    expect(seen).toEqual([]); // not yet: the request can answer first
    await drainJobs();
    expect(seen).toEqual([1]);
  });

  it('logs failures instead of throwing at the caller', async () => {
    defineJob('test.fails', () => Promise.reject(new Error('sms gateway down')));
    expect(() => enqueue('test.fails', {})).not.toThrow();
    await expect(drainJobs()).resolves.toBeUndefined();
  });

  it('refuses unknown or duplicate job names', () => {
    expect(() => enqueue('test.unknown', {})).toThrow(/not defined/);
    expect(() => defineJob('test.record', async () => {})).toThrow(/already defined/);
  });
});
