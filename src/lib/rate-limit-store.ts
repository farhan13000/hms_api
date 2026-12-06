import type { ClientRateLimitInfo, Options, Store } from 'express-rate-limit';
import { prisma } from './prisma.js';

/**
 * express-rate-limit store that keeps fixed-window counters in core_rate_limits instead of process memory,
 * so a limit holds across serverless instances and restarts. One SQL statement per hit: it starts a new
 * window when the old one has ended, otherwise adds 1.
 */
export class PostgresRateLimitStore implements Store {
  private windowMs = 60_000;
  constructor(public readonly prefix: string) {}

  init(options: Options): void {
    this.windowMs = options.windowMs;
  }

  async increment(key: string): Promise<ClientRateLimitInfo> {
    const k = `${this.prefix}:${key}`;
    const seconds = this.windowMs / 1000;
    const rows = await prisma.$queryRaw<{ hits: number; reset_at: Date }[]>`
      INSERT INTO core_rate_limits (key, hits, reset_at)
      VALUES (${k}, 1, now() + make_interval(secs => ${seconds}))
      ON CONFLICT (key) DO UPDATE SET
        hits = CASE WHEN core_rate_limits.reset_at <= now() THEN 1 ELSE core_rate_limits.hits + 1 END,
        reset_at = CASE WHEN core_rate_limits.reset_at <= now() THEN EXCLUDED.reset_at ELSE core_rate_limits.reset_at END
      RETURNING hits, reset_at`;
    const row = rows[0];
    return { totalHits: row?.hits ?? 1, resetTime: row?.reset_at };
  }

  async decrement(key: string): Promise<void> {
    await prisma.$executeRaw`
      UPDATE core_rate_limits SET hits = GREATEST(hits - 1, 0) WHERE key = ${`${this.prefix}:${key}`}`;
  }

  async resetKey(key: string): Promise<void> {
    await prisma.$executeRaw`DELETE FROM core_rate_limits WHERE key = ${`${this.prefix}:${key}`}`;
  }
}
