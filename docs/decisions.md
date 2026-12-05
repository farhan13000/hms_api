# Decisions (hms-api)

One entry per decision: date, what, why. Newest last. Changing one needs a new entry, not an edit.

## 2026-12-06 · No Docker

Everything runs with Node 22 + pnpm on the developer's machine; the database is hosted (Neon).
Why: one developer, platform first. No local containers to install, start or keep in sync. CI, hosting, Sentry,
R2 and backups arrive together in step D01 (end of Phase 1). No Dockerfile or compose file in this repo.

## 2026-12-06 · Neon branches: dev, test, main

One Neon project (long-paper-81570177, region ap-southeast-1) with three branches:

- `dev` — daily work. `.env`, `DB_BRANCH=dev`.
- `test` — automated tests only; wiped at the start of every test run. `.env.test`, `DB_BRANCH=test`.
- `production` (the default branch, "main" in the build plan) — untouched until D01, when it becomes production.

Each branch gives two connection strings: pooled (`-pooler` host) as `DATABASE_URL` for the app, direct as
`DIRECT_URL` for migrations. `test/branch-guard.ts` refuses to reset anything unless `DB_BRANCH=test` and the test
endpoint differs from the one in `.env`. dev and test were created without an expiry date.

## 2026-12-06 · Prisma ORM 7 with the Neon driver adapter

- `prisma`, `@prisma/client`, `@prisma/adapter-neon` pinned to the same version (7.10.1). npm's `latest` tag for the
  `prisma` CLI is an 8.0 release candidate; upgrading the major version is a separate decision.
- Generator `prisma-client` (Prisma 7), output `src/generated/prisma` (not committed; `postinstall` runs `prisma generate`).
- The CLI connection lives in `prisma.config.ts` and uses `DIRECT_URL`; `schema.prisma` has no url.
  `prisma.config.ts` loads `.env` (or `ENV_FILE`) with `process.loadEnvFile`, which never overrides variables that are
  already set; no dotenv dependency.
- The app uses one `PrismaClient` with `PrismaNeon` on the pooled `DATABASE_URL` (serverless-safe for Vercel in D01).
- With no models yet, `prisma migrate dev` creates nothing, so the first migration `20261206000000_init` was written by
  hand (`SELECT 1`) to start the migration history.

## 2026-12-06 · Tooling details

- pnpm 12 blocks dependency build scripts; `pnpm-workspace.yaml` `allowBuilds` approves only `prisma`,
  `@prisma/engines` and `esbuild`.
- Env files are loaded by Node itself (`--env-file` in dev/start, `util.parseEnv` in tests), not by a library.
- Prisma 7 refuses `migrate reset` when it detects an AI agent unless the user consents
  (`PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION`). This is not set anywhere in the repo: the developer runs
  `pnpm test` directly, or gives consent per run when the agent runs it.
