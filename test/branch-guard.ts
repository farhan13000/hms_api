type EnvLike = Record<string, string | undefined>;

const hostOf = (url: string | undefined): string | null => {
  if (!url) return null;
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
};

/** Neon endpoint id, e.g. "ep-plain-boat-bibu2o6n" for both the pooled and the direct host. */
const endpointOf = (url: string | undefined): string | null =>
  hostOf(url)
    ?.split('.')[0]
    ?.replace(/-pooler$/, '') ?? null;

/**
 * Tests wipe the database (prisma migrate reset), so they must only ever touch the Neon "test" branch.
 * Throws unless:
 *  - DB_BRANCH is "test",
 *  - DATABASE_URL and DIRECT_URL are set and point to the same Neon endpoint,
 *  - that endpoint is not the one in .env (the dev branch), when .env is given.
 */
export function assertTestBranch(testEnv: EnvLike, devEnv: EnvLike = {}): void {
  if (testEnv.DB_BRANCH !== 'test') {
    throw new Error(
      `Refusing to run tests: DB_BRANCH is "${testEnv.DB_BRANCH ?? '(unset)'}" in .env.test, it must be "test".`,
    );
  }
  const pooled = endpointOf(testEnv.DATABASE_URL);
  const direct = endpointOf(testEnv.DIRECT_URL);
  if (!pooled || !direct) {
    throw new Error('Refusing to run tests: DATABASE_URL and DIRECT_URL must both be set in .env.test.');
  }
  if (pooled !== direct) {
    throw new Error(
      'Refusing to run tests: DATABASE_URL and DIRECT_URL in .env.test point to different branches.',
    );
  }
  const devEndpoints = [endpointOf(devEnv.DATABASE_URL), endpointOf(devEnv.DIRECT_URL)];
  if (devEndpoints.includes(pooled)) {
    throw new Error('Refusing to run tests: .env.test points to the same Neon branch as .env (dev).');
  }
}
