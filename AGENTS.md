# Agent dev guide — hadron-server

The server behind Hadron (a platform for structured memory for people and AI agents):
a GraphQL API (`/graphql`), an MCP endpoint (`/mcp`) and background job loops, on PostgreSQL
with pgvector. Public, AGPL-3.0. The portal and the CLI live in their own repos.

Refer to the [README.md](./README.md) for setup and how to run it locally.

## Repo Layout

- `src/modules/<name>/` holds the source, one folder per module (`auth`, `core`, `specs`, `platform`, `proj`, `team`,
  `chatbot`, `analytics`, `fed`, `billing`), each with `api/graphql/`, `mcp/`, `lib/`, `jobs/`, `test/`;
  `scripts/modules/map.tsv` says which module a file belongs to.
- `src/composition/` wires them into one server (`server.ts`, `api/graphql/schema/typeDefs.ts`, `mcp/server.ts`).
- `src/shared/` holds code every module may use, and the test harness.
- `prisma/` holds the schema, the migrations and the raw SQL Prisma can't express; `scripts/` holds dev, CI and E2E
  stack scripts. The full table is in `README.md`.

## Modules

The source is split into modules (#6153). The rules, the tools and what to do when a check fails are in
`scripts/modules/README.md`: read it before a change that adds, moves or connects files across modules.

- **Order.** A module imports only modules below it (`shared` ← `auth` ← `core` ← `platform` ← `proj` ← `team`; the
  full table is `ALLOWED` in `scripts/modules/report-boundaries.mjs`). No module's source imports `src/composition/`.
- **Place code by its idea**, in the module the idea belongs to, not in the file that was convenient.
- **Asking a module above** goes through a slot, hook or event the lower module declares (`needs.ts`,
  `src/composition/hooks.ts`). A new one is a design decision: raise it before you build it.
- **Counts may only fall.** `pnpm modules:check` holds before every push. Do not raise a number in
  `scripts/modules/boundary-baseline.tsv` to let a new tie pass: move the code or ask through a slot instead. A rise
  that is right is a hand edit with its reason in the pull request, for the reviewers to judge (README, "The boundary
  check"). When a count fell, lower it in the same pull request (`node scripts/modules/check-boundaries.mjs --lower`).
- **Rows travel with files.** A new or moved file has its row in `scripts/modules/map.tsv`, a new Prisma model its
  owner in `scripts/modules/table-owners.tsv`. No check enforces these: `pnpm modules:report` lists what is missing.
- **Tests** sit in the folder of the highest module they need and do not `vi.mock` another module's file.
- **A stand-alone entry point** (a script, a seed, a hand-run job) that uses the shared database client starts with a
  static `import '<path>/src/composition/hooks.js';`. `pnpm modules:slots` names one that does not.

The `Module Boundaries` workflow runs `modules:check` and `modules:slots` on every pull request. It is not a required
check, so a red run does not block the merge queue: it is still yours to fix before the merge.

## Use of Hadron

Hadron is this project's institutional memory — assume it covers things that aren't
obvious from code alone (past incidents, decisions whose rationale isn't in the code,
conventions baked into several places). Relevant memories:

- `hrn:mem:hadronmemory.com:dev` — findings, conventions, ops, tasks (the routing index)
- `hrn:mem:hadronmemory.com:hadron-server` — newer server findings/conventions
- `hrn:mem:hadronmemory.com:specs` — product specs (loc-as-citation; `hadron spec …`)
- `hrn:mem:hadronmemory.com:hadron-portal` — portal-specific info

(1) **Before you read the code for a change or draft its plan, check Hadron for the area you'll touch.**

- Read `hrn:node:hadronmemory.com:dev:preflight`, a routing index from symptoms to findings and conventions.
- Run `hadron_find_nodes` with 2–4 specific terms (the module, entity, function or error text), in
  `hrn:mem:hadronmemory.com:dev` and `hrn:mem:hadronmemory.com:hadron-server`; use
  `hrn:mem:hadronmemory.com:hadron-portal` for portal work.
- Open with `hadron_get_node` every finding or convention whose title or abstract names that area, and nothing else.
- Cite what you used by its full URN (`hrn:node:<org>:<memory>:<loc>`), never a bare loc.

(2) Call `hadron_get_node` with `urn: "hrn:node:hadronmemory.com:dev:instructions"` to load
the project introduction (what Hadron is, URN grammar, the specs corpus
(`hrn:mem:hadronmemory.com:specs`), core architecture). Read it once per session.

(3) When a non-obvious finding emerges — a convention you discovered, a gotcha you hit, a
node that turned out to be wrong — capture, fix, or delete it immediately via
`hadron_create_node` / `hadron_update_node` (don't batch to end-of-session; context decays).

(4) The **Hadron CLI is a superset of the MCP tools** — use it as needed, e.g.
`hadron node get hrn:node:hadronmemory.com:dev:preflight`, `hadron spec ls -m hadronmemory.com:specs`.
(A **bare** v2 node URN is ambiguous to the CLI — keep the `hrn:node:` prefix, or pass
`-m <org:memory>` with a bare loc.)
When referring a human to a node, link `https://hadronmemory.com/app/u/<URN>`.

Quick reference for AI agents working in this repo (every tool: `CLAUDE.md` only imports this file). The long reference
material lives in `docs/engineering/` and is read on demand: `environment-variables.md` (every env var),
`local-database-and-tests.md` (databases, test harness, commands), `merge-queue.md`.

## PR publishing

When opening pull requests for this repo, open them **ready for review** by
default. Use a draft PR only when the human explicitly asks for a draft, when
the work is intentionally incomplete, or when a known blocker is called out in
the PR body.

## Production database

How production is reached (the access recipe), the two-credential model (the owner role
that migrates and the serve role the app runs as), which URL each procedure uses, and where
the production cutover stands all live in Hadron, not in this public file:
[`ops:alpha:db-access`](https://hadronmemory.com/app/u/hrn:node:hadronmemory.com:dev:ops:alpha:db-access)
(a link that needs a Hadron login).

What stays here, because it governs what you may do:

- Do not run production queries, owner or DDL work, or any cutover step on the strength of this
  guide. Each cutover step (the second, catalog-only production read, and the window that moves
  `DATABASE_URL` to the serve role) needs its own register grant.
- Never put the owner URL into `DATABASE_URL` yourself. Restoring it after a cutover is the
  runbook's rollback and also needs a grant.
- The server image boots through `scripts/docker-start.sh`: it runs `prisma generate`,
  `prisma migrate deploy`, the post-migrate revoke of the serve role's grant on
  `_prisma_migrations` and the runtime-role verifier as the owner (`MIGRATE_DATABASE_URL`), then
  starts the server under `DATABASE_URL` with `MIGRATE_DATABASE_URL` unset. The serve role's
  grants live in `prisma/runtime-role.sql` (role name `hadron_app` unless `RUNTIME_ROLE_NAME`
  says otherwise); CI proves a non-owner role can serve in the `serve-role-smoke` lane
  (`.github/workflows/migration-smoke-test.yml`).
- Run `runtime-role.sql` as the owner, never as the superuser: its default privileges attach to
  whichever role runs it, and the owner must stay the only creator of tables. The file refuses a
  serve role that is the runner, is a superuser, or is a member of the owner (or the reverse); it
  does not create the role.

## Local Postgres setup

The trust boundary is the LX container; the OS user (`root`) and the Postgres user (`holger`) differ on purpose. Local
dev, the test databases and the disposable E2E stacks run **single-role**: `holger` owns and serves, `.env` holds only
`DATABASE_URL`, and `MIGRATE_DATABASE_URL` stays unset. The owner/serve split is exercised in CI and production only.

- `hadron` is the canonical dev DB; `.env` (gitignored) is the single source of truth for it. `hadron_dev` is
  deprecated.
- Tests never touch dev data: `vitest.config.ts` pins `DATABASE_URL` to `hadron_test`. Parallel runs (the default) clone
  a per-schema template `hadron_test_s<fingerprint>` that globalSetup builds from empty (#1922); never push into a test
  template by hand. Serial mode (`HADRON_TEST_PARALLEL=0`) needs `pnpm db:test-setup` after a schema change.
- **Never run a bare `prisma db push` / `pnpm db:push`**: it drops the pgvector HNSW index and fails on the generated
  `app_runs.duration_ms` column. Use `pnpm db:dev-setup` (additive sync) or `pnpm db:dev-reset` (wipe + reseed, the
  human runs it).
- The golden-hash tests need an `en_US.UTF-8` libc collation on the test database (#3872); on any other cluster they
  fail once with `LOCALE_PREREQUISITE`. Never change the locale of a shared or canonical database.

Details (DB table, schema fingerprints, run scoping and cleanup, collation oracle, E2E stacks):
`docs/engineering/local-database-and-tests.md`.

## Common commands

```bash
pnpm test                     # whole suite in parallel; LEAVES OUT the slow tests (src/shared/test/slowTestList.ts)
pnpm test src/modules/auth/lib/rateLimit  # naming files/dirs runs their slow tests too; run the files you touch by name
pnpm test:all                 # everything (what CI and the merge train run); pnpm test:slow = slow tests only
NODE_OPTIONS=--max-old-space-size=12288 pnpm tsc --noEmit -p .   # CI's heap; the default heap runs out
NODE_OPTIONS=--max-old-space-size=4096 pnpm tsc --noEmit -p tsconfig.scripts.json   # scripts/
pnpm modules:check            # module boundaries; also pnpm modules:slots and pnpm modules:report
pnpm db:dev-setup             # sync the dev DB schema without wiping (push + post-push.sql)
DATABASE_URL='postgresql://holger@localhost:5432/hadron' pnpm tsx prisma/seed.ts   # re-seed without reset
psql postgresql://holger@localhost:5432/hadron
```

- A test that opens its own raw pg connection must read `process.env.DATABASE_URL` (the per-worker URL), not
  `TEST_DATABASE_URL`.
- On a shared host cap the forks with `HADRON_TEST_MAX_WORKERS=<n>`.
- More (prod snapshot restore, bootstrap token minting, backfills, legacy clone pruning):
  `docs/engineering/local-database-and-tests.md`.

## Environment variables

Every variable, its default and meaning: `docs/engineering/environment-variables.md`. Read the row before you add,
change or rely on a variable, and add a row there for a new one. Deployment state (where a variable is registered,
endpoints, buckets) is in Hadron: `ops:alpha:env-registration`. Two that govern what you may do:
`DATABASE_URL` is the serve credential wherever `MIGRATE_DATABASE_URL` (the owner credential) is set; local dev keeps
one role and leaves `MIGRATE_DATABASE_URL` unset.

## Merge notes (merge queue, #4819)

`main` merges through a GitHub merge queue. Required checks: `test`, `tsc`, `no-agent-specific-code`,
`no-station-refs`, `urn-rename-aliased` (the live ruleset is authoritative). A `merge_group` run has no PR number, so
its `concurrency` group is its own `run_id` and it is never cancelled. A new workflow needs an entry in
`scripts/check-merge-queue-workflows.test.ts`. Never re-run a red required check hoping it turns green. Details:
`docs/engineering/merge-queue.md`.

## Seed fixtures

`prisma/seed.ts` is anonymized (no real PII) and built around the spec-008 scenarios: Mealplan @ Acme (single-org
install), and Juno @ Mentor Co + Juno @ Client Co (one Agent, two Apps, same end user: the `(app_id, user_id)`
personal-memory isolation). It prints each App's raw `hdr_app_…` key at the end.

## Where things live

- **Schema**: `prisma/schema.prisma` (Postgres only). Raw-SQL invariants (CHECKs, triggers, the HNSW index) live in
  `prisma/*.sql`, applied by `post-push.sql`.
- **Migrations**: `prisma/migrations/<YYYYMMDDHHMMSS>_<name>/migration.sql`, hand-edited where Prisma can't express it,
  with a hand-typed timestamp prefix.
- **Specs**: the platform law corpus `hrn:mem:hadronmemory.com:specs` (`hadron spec get <citation>`). The old Spec Kit
  trees and the server constitution were retired on 2026-09-22; code comments citing them are history, not law.
  `no-agent-specific-code` exemptions: `.github/no-agent-specific-exemptions.txt`.

## Things to know before editing

- **Memory owner invariant**: `class IN ('personal','private') ⇔ user_id IS NOT NULL` (`chk_personal_visibility_user`).
- **Memory app_id invariant** (`chk_memory_class_app_id`, cor:dmo:060:01): `app_id` is required for `class='app'`. For
  `class='system'` it is NULL on an Agent's own system memory and set only on an install memory
  (`is_install_memory = true`); there `install_of_agent_id` names the install's Agent, and may be NULL after erasure
  detaches the retained App-owned install memory. Every other class requires `is_install_memory = false` and
  `install_of_agent_id` NULL. `app_id` is optional for `knowledge`/`group`/`personal`/`private` (NULL = free-standing,
  which `canReadMemory`/`canWriteToMemory` treat as owner-only). `user_memory_of_agent_id` is required for
  personal/private only when `app_id` is set.
- **A migration that refuses on data raises SQLSTATE `HDPRF`** (#3770, `RAISE EXCEPTION '...' USING ERRCODE = 'HDPRF'`)
  so boot marks it rolled back and serves; a plain `RAISE EXCEPTION` stops boot and crash-loops (#3236). It still needs
  its read-only production preflight.
- **A run copies its App's owner** (#5077): `app_runs` has `organization_id` XOR `owner_user_id`. The run path takes one
  `OwnerRef` (`requireOwnerRefOf(run)`), never a nullable organization id;
  `src/modules/platform/test/runPathOwnerGuard5077.test.ts` fails on a new `run.organizationId` read.
- **Module boundaries**: see "Modules" above.
- **Composite-PK models** (`AgentSubscription`, `AppMember`, `AgentImport`, `AgentOrgGrant`) have no `id`; add new ones
  to `MODELS_WITHOUT_ID` in `src/shared/integrations/db/client.ts`.

## Authorization invariants

Access-control bugs here are **cross-tenant leaks, not cosmetic**. When a change
touches a read/list/resolve surface or an auth gate, hold these invariants —
they are **first-class review criteria**, not "general security" to defer:

- **Reuse the shared access gate; a bespoke per-resolver gate drifts.** Route
  reads through `getAccessibleMemoryIds` / `memoryAccessFilter` / `requireOrgRole`
  (or delegate to the resolver that already does). A hand-rolled admin-or-member
  check falls out of sync with the shared predicates — `effectiveAccess` is the
  tell (READ ✓ there but `Forbidden` in a per-kind query ⇒ the gate drifted). (#362)
- **Honor every `visibility` value on every read surface.** If an entity's
  visibility enum has `PUBLIC`, then `<entity>(ref:)`, the list query, and
  `resolveUrn` must **all** honor it — the memory and agent surfaces stay in
  parity rather than each hand-rolling a gate. (#362 / #551)
- **Relaxing a read gate re-derives the whole field surface it admits.** A
  GraphQL field that returns **another entity's object** hands the caller that
  entity's field resolvers, which assume the *outer* query already authorized
  them and do **not** re-check (`App.keys` / `App.members` don't). So widening a
  parent's read gate (a `PUBLIC` branch, a cross-org list) silently exposes every
  nested object reachable through it. Scope such fields to the caller's **own**
  access (e.g. `getMemberOrgIds`) or return a sanitized projection; never lean on
  the parent gate to protect a child entity's secrets. Distinguish the entity's
  OWN data (may be public by design) from OTHER tenants' identity/secrets
  (never). (#552)
- **Revoked membership must not authorize.** Use `findFirst` + `deletedAt: null`
  on the composite-PK `OrgMember` (a `findUnique` can't filter `deletedAt`), per
  `requireOrgRole`. (PR #475)

The Hadron review flow (`hrn:node:hadronmemory.com:hadron-server:review`) carries the
runnable checklists for these; the `findings:` branch has the incidents.
