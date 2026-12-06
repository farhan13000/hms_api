import { logger } from './logger.js';

type Handler<T> = (payload: T) => Promise<void>;

const handlers = new Map<string, Handler<unknown>>();
const running = new Set<Promise<void>>();

/** Registers the code that runs for a job name, e.g. defineJob('sms.send', async (p) => { ... }). */
export function defineJob<T>(name: string, handler: Handler<T>): void {
  if (handlers.has(name)) throw new Error(`job "${name}" is already defined`);
  handlers.set(name, handler as Handler<unknown>);
}

/**
 * Queues background work so the request can answer quickly: enqueue('sms.send', { messageId }).
 *
 * For now the job runs in this process right after the current request's code (setImmediate); failures are
 * logged, never thrown at the caller. Later (a VPS or a queue service) only this file changes, not the callers.
 * Keep payloads small and serialisable (ids, not whole rows).
 */
export function enqueue<T>(name: string, payload: T): void {
  const handler = handlers.get(name);
  if (!handler) throw new Error(`job "${name}" is not defined`);
  const run = new Promise<void>((resolve) => {
    setImmediate(() => {
      handler(payload)
        .catch((err: unknown) => logger.error({ err, job: name }, 'job failed'))
        .finally(resolve);
    });
  });
  running.add(run);
  void run.finally(() => running.delete(run));
}

/** Waits until every queued job has finished (tests and graceful shutdown). */
export async function drainJobs(): Promise<void> {
  while (running.size) await Promise.all([...running]);
}
