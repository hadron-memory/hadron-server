# Agent dev guide — hadron-server

## Use of Hadron

Hadron is this project's institutional memory — assume it covers things that aren't
obvious from code alone (past incidents, decisions whose rationale isn't in the code,
conventions baked into several places). Relevant memories:

- `hrn:mem:hadronmemory.com:dev` — findings, conventions, ops, tasks (the routing index)
- `hrn:mem:hadronmemory.com:hadron-server` — newer server findings/conventions
- `hrn:mem:hadronmemory.com:specs` — product specs (loc-as-citation; `hadron spec …`)
- `hrn:mem:hadronmemory.com:hadron-portal` — portal-specific patterns

(1) **Query Hadron before reading project code.** For the topics, entities, and decision
areas in a request, run `hadron_find_nodes` first, then `hadron_get_node` on promising hits.
Cite node `loc` values when you reference what you found.

(2) Call `hadron_get_node` with `urn: "hrn:node:hadronmemory.com:dev:instructions"` to load
the project introduction (what Hadron is, URN grammar, the specs corpus
(`hrn:mem:hadronmemory.com:specs`), core architecture). Read it once per session.

(3) At the start of **every change** — before drafting a plan — call `hadron_get_node` with
`urn: "hrn:node:hadronmemory.com:dev:preflight"`. It's a symptom-to-pattern routing
index into the findings, conventions, and ops branches (portal-specific patterns live in
the `hrn:mem:hadronmemory.com:hadron-portal` memory). Search both
`hrn:mem:hadronmemory.com:dev` and `hrn:mem:hadronmemory.com:hadron-server`.

(4) When a non-obvious finding emerges — a convention you discovered, a gotcha you hit, a
node that turned out to be wrong — capture, fix, or delete it immediately via
`hadron_create_node` / `hadron_update_node` (don't batch to end-of-session; context decays).

(5) The **Hadron CLI is a superset of the MCP tools** — use it as needed, e.g.
`hadron node get hrn:node:hadronmemory.com:dev:preflight`, `hadron spec ls -m hadronmemory.com:specs`.
(A **bare** v2 node URN is ambiguous to the CLI — keep the `hrn:node:` prefix, or pass
`-m <org:memory>` with a bare loc.)
When referring a human to a node, link `https://hadronmemory.com/app/u/<URN>`.

Quick reference for AI agents working in this repo. Updated 2026-06-25.

## PR publishing

When opening pull requests for this repo, open them **ready for review** by
default. Use a draft PR only when the human explicitly asks for a draft, when
the work is intentionally incomplete, or when a known blocker is called out in
the PR body.

## Production DB (alpha)

Alpha is the prod host (Debian, Hetzner Oregon). Postgres runs **bare metal**;
Hadron runs in Docker via Komodo. The container no longer ships `psql` and
`DATABASE_URL` is not a plain container env var (only `DOPPLER_TOKEN` is —
Doppler injects the URL at process start). To run an app-user query, fetch the
URL via Doppler and run the **host's** psql against it (keep it in a var so the
password isn't echoed):

```bash
ssh root@alpha   # holger is not in the docker group; root for docker/pg ops
# App-user query: DATABASE_URL, the SERVE credential
URL=$(docker exec hadron-server sh -c 'doppler run -- printenv DATABASE_URL' | tr -d '\r' | sed 's/host.docker.internal/localhost/')
psql "$URL" -c 'SELECT ...'
# Owner work (migrate, P3009 recovery, ownership fixes, DDL): MIGRATE_DATABASE_URL, the OWNER credential
# (a key that exists in Doppler only after the cutover's config step; until then use the `hadron` URL above)
OWNER_URL=$(docker exec hadron-server sh -c 'doppler run -- printenv MIGRATE_DATABASE_URL' | tr -d '\r' | sed 's/host.docker.internal/localhost/')
# Superuser only for what needs one (CREATE EXTENSION, creating the serve role): sudo -u postgres psql -d hadron
```

### Two credentials (#2413)

The server image boots through `scripts/docker-start.sh`: it runs `prisma generate`,
`prisma migrate deploy`, the post-migrate revoke of the serve role's grant on
`_prisma_migrations`, and the runtime-role verifier **as the owner**
(`MIGRATE_DATABASE_URL`), then starts the server under `DATABASE_URL` with
`MIGRATE_DATABASE_URL` unset. The grants for the serve role (default name
`hadron_app`, override with `RUNTIME_ROLE_NAME`) live in `prisma/runtime-role.sql`;
CI proves a non-owner role can serve in the `serve-role-smoke` lane
(`.github/workflows/migration-smoke-test.yml`).

**Where production stands.** The repo side is merged (S1 #2451, S2 #2453, S3 #2454), but the
production cutover has **not** happened: Doppler `prd` has no `MIGRATE_DATABASE_URL` yet, so the
container boots in the legacy single-role mode and logs `db.runtime_role.owner_serving`, and
`DATABASE_URL` is still the owner (`hadron`) URL. R1 (the second, catalog-only production
read) is NOT done, and R4 (the cutover window that moves `DATABASE_URL` to the serve role) is
NOT done. Each needs its own register grant; do not run either on the strength of this
guide. Never put the owner URL into `DATABASE_URL` yourself: restoring it after a
cutover is the rollback in the runbook, and also needs a grant.

Which URL each procedure uses (after the cutover; before it both are the owner URL):

| Procedure | URL |
|---|---|
| App-user query (snippet above), `scripts/dev-from-prod-snapshot.sh` (SELECT only), every hand-run job under a `jobs/` directory in `src/` | `DATABASE_URL` (serve) |
| `prisma migrate deploy`, `prisma migrate resolve` (P3009 recovery) | `MIGRATE_DATABASE_URL` (owner) |
| Ownership fixes (`ALTER ... OWNER TO hadron`) and any hand-run DDL | `MIGRATE_DATABASE_URL` (owner) |
| `psql "$MIGRATE_DATABASE_URL" -f prisma/runtime-role.sql`, `pnpm tsx scripts/db/verify-runtime-role.ts` | `MIGRATE_DATABASE_URL` (owner) |

Recovery DDL starts as the owner (`SET ROLE hadron;` or the owner URL); use `postgres` only for
objects that need a superuser, then `ALTER ... OWNER TO hadron`. Run `runtime-role.sql` as the
owner, never as `postgres`: its default privileges attach to whichever role runs it, and the
owner must stay the only creator of tables. The file refuses a serve role that is the runner,
is a superuser, or is a member of the owner (or the reverse); it does not create the role.

Full runbook (SSH accounts, Prisma/P3009 recovery, ownership fixes, Komodo
layout, network notes): [`ops:alpha:db-access`](https://hadronmemory.com/app/u/hrn:node:hadronmemory.com:dev:ops:alpha:db-access).

## Local Postgres setup

The trust boundary is the LX container. The OS user (`root`) and the Postgres
user (`holger`) are intentionally different — that arrangement is fine and
should not be changed.

Local dev, the test databases and the disposable E2E stacks run **single-role**: `holger` owns
and serves, `.env` holds only `DATABASE_URL`, and `MIGRATE_DATABASE_URL` stays unset (the
entrypoint's legacy mode; `pnpm db:dev-setup`, `db:dev-reset` and the test harness never read it).
The owner/serve split is exercised in CI, not locally, and in production after the cutover; see
"Two credentials" under Production DB.

| DB | Purpose | Owner | Connection string |
|---|---|---|---|
| `hadron` | Local development — **the canonical dev DB.** `.env` `DATABASE_URL` points here; the app, `prisma/seed.ts`, and `prisma db push` all use it. | `holger` | `postgresql://holger@localhost:5432/hadron` |
| `hadron_test` | Vitest's base name. **Parallel mode (default) never reads it** (#1922): each run clones `hadron_test_s<fingerprint>`, a template globalSetup builds from EMPTY for the checkout's schema. Serial mode (`HADRON_TEST_PARALLEL=0`) runs against `hadron_test` itself, rebuilt by `pnpm db:test-setup`. | `holger` | `postgresql://holger@localhost:5432/hadron_test` |
| `hadron_dev` | **Deprecated / unused.** Older docs + the `db:dev-reset` script pointed here while `.env` actually used `hadron`; that split caused a long-running "phantom drift" confusion. Don't rely on it. | `holger` | `postgresql://holger@localhost:5432/hadron_dev` |

Both `hadron` and `hadron_test` are managed via `prisma db push` (no migration
history on these DBs — `prisma migrate dev/deploy` does not work cleanly because
older migrations reference the dropped `stations` table).

**`.env` (gitignored) is the single source of truth for which DB local dev uses**
— currently `hadron`. It holds the dev `DATABASE_URL` plus per-host secrets
(JWT_SECRET, HADRON_ENCRYPTION_KEY); anything Prisma-related picks it up
automatically. For tests, `vitest.config.ts` pins `DATABASE_URL` to
`hadron_test` regardless of `.env`, so test runs never touch dev data. Keep the
`db:dev-*` scripts following `.env` (don't reintroduce a hardcoded DB name —
that drift is what the deprecated `hadron_dev` row above warns about).

> **Don't run a bare `prisma db push` / `pnpm db:push` against the dev DB.**
> Prisma's schema language can't model the pgvector **HNSW index**
> (`node_embeddings_embedding_hnsw`, created by raw SQL in `post-push.sql`), so
> every `db push` / `migrate diff` reports it as drift and a bare push **drops
> it** (and never rebuilds it). The push can also abort on a "possible data
> loss" prompt for the nullable `users` composite-unique even when no row data
> is at risk — which silently blocks unrelated additive changes behind it. Use
> **`pnpm db:dev-setup`** (push **then** `post-push.sql`, which rebuilds the
> HNSW index) to sync schema without wiping, or **`pnpm db:dev-reset`** for a
> clean wipe + reseed. Both follow `.env`.

## Test-run ownership (#1137)

`HADRON_TEST_RUN_ID` remains the bare vitest main PID. Global setup overwrites
`HADRON_TEST_RUN_SCOPE` from Linux boot identity and PID-namespace device/inode,
then workers inherit it unchanged. Database names and graph roots use the full
scope-plus-PID token; shared loopback or Unix sockets do not establish ownership.
Native non-Linux retains parallel mode in an explicit platform/machine scope with
the existing local-machine assumption. Linux without verifiable `/proc` identity
refuses parallel mode; `HADRON_TEST_PARALLEL=0` remains available.

Automatic cleanup preserves previous-boot, foreign, unknown and legacy names.
Their disk/inode cost is **unbounded**, including old graph roots (#1951).
Manual maintenance must establish quiescence of **all** namespaces sharing the
Postgres endpoint or temporary directory; local PID absence is insufficient.
`db:test-prune-legacy` does not prove ownership and does not collect pid-only
`r<pid>` clones or graph roots. No boot-mismatch deletion rule is authorized.
Keep checkout/venv/probe scratch in a private disk-backed `TMPDIR` when `/tmp`'s
inode limit is tight; never clear another run's files based on local PID absence.

## Common commands

```bash
# Run the test suite (always against hadron_test). A WHOLE-SUITE `pnpm test`
# leaves out the slow tests listed in src/shared/test/slowTestList.ts and reports them
# as skipped, so a green whole-suite run does not cover them. Naming files or
# directories as arguments runs every test in them; `pnpm test:all`
# (HADRON_TEST_SLOW=1, what CI and the merge train use) runs everything;
# `pnpm test:slow` runs only the listed tests. Rules: src/shared/test/slowTests.ts.
pnpm test
pnpm test:all

# Typecheck
pnpm tsc --noEmit

# Inspect dev data
psql -U holger -h localhost -d hadron -c '\dt'
psql postgresql://holger@localhost:5432/hadron   # interactive

# Sync the dev DB to the current schema WITHOUT wiping data (push +
# post-push.sql, which rebuilds the HNSW index). Use this instead of a bare
# `pnpm db:push`, which would drop the pgvector index. Works for AI agents.
pnpm db:dev-setup

# Reset + reseed the dev DB from scratch (the human runs this; Prisma blocks
# AI agents from invoking --force-reset without explicit consent)
pnpm db:dev-reset

# Re-seed without resetting (works for AI agents)
DATABASE_URL='postgresql://holger@localhost:5432/hadron' pnpm tsx prisma/seed.ts

# Re-apply CHECK constraints + the pgvector HNSW index after a bare `db push`
# (Prisma's schema language models neither)
psql postgresql://holger@localhost:5432/hadron -v ON_ERROR_STOP=1 -f prisma/post-push.sql

# Restore a PROD snapshot into a SEPARATE local DB (refuses to touch `hadron`).
# Excludes _prisma_migrations; restores as `holger`. Encrypted columns won't
# decrypt locally without the prod key — don't copy it. Add --sync to bring the
# snapshot up to your working schema.prisma.
PROD_DATABASE_URL='postgresql://…prod…' pnpm db:dev-from-prod

# Mint the FIRST hdr_user_* token for a portal-less server (issue #300,
# Option 3 — no browser, no IdP). Requires an EXISTING user; never creates
# one. Identify by exactly one of --email / --user-id / --handle. Runs against
# DATABASE_URL; raw key printed once. After this, `hadron auth token create`
# (hadron-cli#68) covers the rest. Core logic: src/modules/auth/admin/mint-bootstrap-token.ts.
pnpm admin:mint-token --email you@example.com
```

## Common environment variables

| Variable | Used by | Default | Notes |
|---|---|---|---|
| `DATABASE_URL` | Prisma client | (none, required) | Per-DB connection string; **the SERVE credential** wherever `MIGRATE_DATABASE_URL` is also set (the server reads only this). `.env` sets the dev value; `vitest.config.ts` overrides for tests. |
| `MIGRATE_DATABASE_URL` / `RUNTIME_ROLE_NAME` | #2413 role split — `scripts/docker-start.sh`, `scripts/db/revoke-runtime-migrations.ts`, `scripts/db/verify-runtime-role.ts`, grants in `prisma/runtime-role.sql` | MIGRATE: unset (legacy single-role boot). ROLE: `hadron_app`. | The OWNER credential: the one role that owns every `public` relation. The container entrypoint uses it for `prisma generate`/`migrate deploy`, the post-migrate revoke of the serve role's grant on `_prisma_migrations`, and the verifier, then **unsets it before starting the server**, so the server never holds it. **Unset** (or empty): everything runs under `DATABASE_URL`, exactly as before the split, and boot logs `db.runtime_role.owner_serving`. The verifier is warn-only at boot in this phase (`db.runtime_role.verify_warning`); revoke, migrate and generate failures stop boot and print only a phase, exit status and Prisma code, never a URL. `RUNTIME_ROLE_NAME` names the serve role for the revoke and verifier; the revoke skips a role that is the connected user or owns the ledger, so naming the owner never strips its own access. Verifier exit codes: 0 ok, 1 rule violated, 2 usage, 3 connect, 4 role missing. `SERVE_DATABASE_URL` is read only by `scripts/db/serve-role-smoke.ts` (CI). **Production: not set yet** (cutover R1/R4 not done); local dev keeps ONE role and must leave it unset, and it is never registered in Doppler `dev`. |
| `TEAM_RECORD_KEYRING` | #1615 — team-record codec | unset (record operations unavailable) | JSON with `current` key id and a `keys` map of ids to 64 lowercase hex chars (32 random bytes). Invalid configured values refuse boot without printing the input. Register privately in Doppler dev/prd under AM Q13. Rotate by adding a new key and changing `current`, retain old verification keys while teams re-apply/reseal, then remove old entries. Unknown old key ids yield `TEAM_RECORD_UNVERIFIABLE`; never use an unkeyed fallback. |
| `JWT_SECRET` | `src/modules/auth/auth/jwt.ts` | (none, required for signing) | HS256 secret. Per-host; `.env`-managed. |
| `JWT_EXPIRY` | `src/modules/auth/auth/jwt.ts` | `7d` | jose-style duration string; the GitHub-OAuth callback's Option-C `hadron_token` cookie derives `maxAge` from the issued JWT's `exp` claim (so they expire together). |
| `PORT` | `src/composition/index.ts` | `4000` | Dev server listen port. |
| `FRONTEND_URL` | `src/composition/server.ts` CORS + OAuth redirect | `http://localhost:5173` | Portal origin for cross-origin auth flow. |
| `TEST_PORT` | `prisma/seed.ts` (`'test'` OAuthClient redirectUri) | `4000` | Fixture-time port for Phase-2 OAuth integration tests' mock callback servers. **Distinct from `PORT`** — the dev server doesn't host this callback; Phase 2 tests spin up their own callback receiver and need a redirectUri that matches the seeded `OAuthClient('test')` row. |
| `CLOUDFLARE_IPS_API_URL` / `CLOUDFLARE_IPS_CACHE_PATH` / `HADRON_MULTIPLE_APPS_DOCS_URL` | spec 025 — boot-policy + multi-app docs link | see `src/modules/auth/auth/cloudflare-ips.ts`, `src/composition/mcp/server.ts` | Overrides for the production-hardened trust-proxy fetch + the multi-App-resolved error's docs URL. |
| `RUN_DEFAULT_TOKEN_BUDGET` / `RUN_DEFAULT_ACTION_BUDGET` / `RUN_DEFAULT_TIMEOUT_MS` / `QUOTA_RUNS_PER_DAY_APP` / `QUOTA_RUNS_PER_DAY_ORG` / `QUOTA_TOKENS_PER_DAY_APP` / `QUOTA_TOKENS_PER_DAY_ORG` / `QUOTA_EMAILS_PER_DAY_APP` / `QUOTA_EMAILS_PER_DAY_ORG` / `WEBHOOK_TOKEN_TTL` / `DISABLE_RUN_WORKER` / `DISABLE_SCHEDULER` | spec 040 — headless runs (`src/modules/platform/jobs/appRuns.ts`, `src/modules/platform/jobs/scheduler.ts`, `src/modules/platform/api/webhooks.ts`) | budgets 100k tokens / 50 actions / 120s; quotas 200 & 1k runs/day, 2M & 10M tokens/day, 25 & 100 agent emails/day; hpt TTL `90d`; workers ON | Per-run budgets are seeds; per-App/org quota LIMITS live on the QuotaCounter rows (the env values only seed first touch — operators tune the rows). `DISABLE_RUN_WORKER` also disables the scheduler; `DISABLE_SCHEDULER` disables only the cron loop. |
| `BILLING_DEBIT_ENABLED` / `CREDIT_MARKUP_PERCENT` | spec 046 — usage metering / AI-credit billing Phase 0 (`src/modules/billing/lib/metering/index.ts`) | Debits OFF; markup `0` | `BILLING_DEBIT_ENABLED` (`true` or `1`, trimmed, any case) turns on automatic credit-ledger debits for PLATFORM-KEY LLM spend (`keyOwnerType='HADRON_SERVER'` — BYOK never debits); the pilot stays free while unset even though costs are being recorded. Markup precedence: `AiModelPrice.markupBasisPoints` (per-tier, effective-dated; 2500 = 25%) wins; `CREDIT_MARKUP_PERCENT` (e.g. `25`, fractions OK) is only the fleet-wide fallback for rows without one. Rates live in the `AiModelPrice` table (`setAiModelPrice`, platform admin; micro-cents per MTok, keyed `provider+model+tier+effectiveAt` — tier 1-3 is schema headroom, everything resolves tier 1 today); an unpriced triple yields cost NULL, never a blocked call. Credits are minted with `grantCredits` (platform admin only). **#5025 (Billing A8):** with this switch AND `BILLING_CREDIT_GATE_ENABLED` on (`creditGateActive()`, defined once in `src/modules/billing/lib/metering/switches.ts`, read per call), the platform's own key is also open to an App or Agent a person owns, debited to the person. |
| `BILLING_CREDIT_GATE_ENABLED` | #5023 (Billing A3, `cor:acl:050:05`) — the credit gate (`src/modules/billing/lib/metering/gate.ts`: `requireCreditHeadroom`, `gateCredit`; called at run launch and each model hop in `src/modules/platform/jobs/appRuns.ts` and in `src/modules/platform/controller/operations/testAiServiceConfig.ts`) | unset (**gate off**) | Only the exact value `true` turns it on, read per call (`TRUE`, `1`, ` true` and every other value mean off), and it does nothing unless `BILLING_DEBIT_ENABLED` is on as well (`creditGateActive()`). On: work that will run on a `HADRON_SERVER` configuration is refused BEFORE it starts when its billable account (the owner of the App the work runs in, `cor:dmo:170:05`) has a balance of zero or below, after settling its expired grants (A4) and ensuring the month's grant (A9). Own-key work, a script hop, embedding and work with no billable account are never gated. The check runs before any run quota counter moves, so a refused launch leaves both counters where they were; inside a caller's transaction (`importNode(taskRef:)`, the webfetch ingress) it writes nothing and adds the grant that is due. The refusal is `CREDITS_EXHAUSTED`: GraphQL launch code, webhook HTTP 429 `{ "error": "CREDITS_EXHAUSTED" }`, a scheduler tick logs it and the schedule stays enabled, the webfetch event entry answers 409, a `hadron_spawn` item records `CREDITS_EXHAUSTED: ...` among its denials, `importNode(taskRef:)` refuses and writes no node, the configuration test returns the code in its result. A run that spends its credit mid-way fails at its next MODEL hop with `ACTIVATION_DENIED` and stored reason `DENIED_CREDITS` (plain kind `OUT_OF_CREDIT`). To keep the gate cheap on a large ledger (the sum of 100,000 entries costs about 16 ms) it keeps a per-process 5-second memo that an owner had a POSITIVE balance (Holger's ruling 7, option b): never written anywhere, answering no read (every ledger read still sums the entries, so it is not a stored balance under `cor:dmo:170:08`), never holding a zero or negative balance, and neither read nor written inside a caller's transaction; a burst can run on for at most the window. The message is fixed and names no amount and no owner. Never set in `dev` or tests by default; turning it on in production is ops step hadron-internal#65 (O2b). **#5025 (Billing A8, cor:dmo:050:10):** with both switches on, the platform's own configuration also answers for a person's context (an App or Agent a person owns, no organization) in every consumer of the walk: the run path, the masked picker, `resolveAIConfig` (masked: the key goes only to a platform admin) and the chat tool-choice read; a person's portal chat shows 'credential unavailable' until F4. These reads (picker, `resolveAIConfig`, tool choice) open on the two billing switches alone, whatever `PERSONAL_APP_RUNS_ENABLED` says; only a run needs it as well. Either switch off closes it again, and a person's run already on the platform configuration fails at its next hop `NO_AI_CONFIG`. There is no third switch: wherever `PERSONAL_APP_RUNS_ENABLED` is on, turning these two on (O2b) opens the platform key to persons too. |
| `NATS_URL` / `NATS_TOKEN` | spec 039 Phase 1 — platform message bus (`src/shared/lib/bus/index.ts`) | Both unset (bus OFF) | **Optional by design** (D-2026-06-17-004): unset ⇒ `getBusClient()` resolves `null` and features fall back to their DB-backed sweep loops — a missing broker never breaks boot or the API. Dev: `nats://localhost:4222` (compose `nats` service). Alpha: the Docker bridge gateway (NATS runs bare-metal on the host) + the static token once the §9 ops step lands. Test gate: `BUS_TEST_NATS_URL` enables the broker integration tests in `src/shared/lib/bus/bus.test.ts` (CI leaves it unset). |
| `EMBEDDING_BACKEND` | spec 033 — RAG vector retrieval (`src/modules/core/lib/embedding/index.ts`) | `http` | Selects the embedding-client implementation. `http` (default) uses `EMBEDDING_API_URL` + the HTTP client; `sagemaker` uses the SageMaker Runtime SDK + `EMBEDDING_SAGEMAKER_*` vars. Case-insensitive; an unknown value throws at first call. |
| `EMBEDDING_API_URL` / `EMBEDDING_MODEL` / `EMBEDDING_DIM` / `EMBEDDING_API_KEY` | spec 033 — RAG vector retrieval (`src/modules/core/lib/embedding/client.ts`) | URL: none (required when `EMBEDDING_BACKEND=http` AND any memory has `vectorIndexEnabled`). MODEL: `nomic-embed-text` (the Ollama tag; serves nomic-embed-text-v1.5). DIM: `768`. KEY: none (optional). | HTTP-backend env vars. Dev: Ollama (`ollama pull nomic-embed-text`, batch endpoint `…/api/embed` → `{embeddings: number[][]}`). The client also accepts the OpenAI `{data:[{embedding}]}` shape and the TEI raw 2D-array shape. `EMBEDDING_MODEL` is sent verbatim to the endpoint (must match the served tag). `EMBEDDING_DIM` MUST equal the pgvector `vector(N)` column dimension (768) or embeds are rejected. No node plaintext leaves Hadron infra (privacy posture, FR-026). |
| `EMBEDDING_SAGEMAKER_ENDPOINT_NAME` / `EMBEDDING_SAGEMAKER_REGION` / `EMBEDDING_SAGEMAKER_INFERENCE_COMPONENT` | spec 033 — SageMaker backend (`src/modules/core/lib/embedding/client-sagemaker.ts`) | ENDPOINT_NAME: none (required when `EMBEDDING_BACKEND=sagemaker`). REGION: none (required when `EMBEDDING_BACKEND=sagemaker`). INFERENCE_COMPONENT: none (optional, for multi-model endpoints). | Production-path env vars. Hosts `nomic-embed-text-v1.5` on a SageMaker Real-Time Inference endpoint via the HuggingFace TEI container. Privacy posture preserved — AWS-tenant compute, no plaintext to a hosted-inference vendor. **Register in Doppler.** |
| `EMBEDDING_SAGEMAKER_ACCESS_KEY_ID` / `EMBEDDING_SAGEMAKER_SECRET_ACCESS_KEY` / `EMBEDDING_SAGEMAKER_SESSION_TOKEN` | spec 033 — SageMaker dedicated credentials (`src/modules/core/lib/embedding/client-sagemaker.ts`) | All optional. | **Recommended hardening.** When both KEY_ID and SECRET are set, the SageMaker client uses these explicitly — a leaked key only buys `sagemaker:InvokeEndpoint` on the configured endpoint ARN, not whatever the host's default AWS identity can reach. Half-configured pair (only one of the two set) throws at first call. When neither is set, the SDK falls through to its standard credential chain (IAM role on host, `AWS_PROFILE`, `AWS_ACCESS_KEY_ID/SECRET`) — usable for dev / single-tenant deploys where a separate IAM principal isn't worth the Doppler overhead. SESSION_TOKEN is optional (STS path; only needed for temporary credentials). The minimal IAM policy on the dedicated user is `sagemaker:InvokeEndpoint` on `arn:aws:sagemaker:<region>:<account>:endpoint/<endpoint-name>`. |
| `EMBEDDING_PROVIDER` | spec 033 — per-vector lineage label (`Node.embeddingProvider`) | http backend: `local`. sagemaker backend: `aws-sagemaker`. | Stored on every embedded vector for FR-014 future-migration observability (so a platform-wide re-embed can target specific lineages). The default tracks the backend; override to disambiguate multi-tenant deploys (e.g. `mm-prod` vs `hadron-prod`). |
| `MS_EXCHANGE_TOOL_URL` / `MS_EXCHANGE_TOOL_TOKEN` | #396 — email provider tool client (`src/modules/platform/lib/emailClient.ts`) | URL: none (required for any mail operation — unset ⇒ typed `EMAIL_TOOL_NOT_CONFIGURED`). TOKEN: none (optional; sent as bearer when set). | Base URL + shared bearer of the internal `hadrontool-ms-exchange` capability tool (alpha: `http://hadrontool-ms-exchange:8080`; token in Doppler on both sides). Mail operations are OWNER-ONLY via `requireEmailConnection` — the ONE shared gate; the future `AgentEmailGrant` swap (spec 002 US3) happens there. Provider dispatch is per-connection (`ExchangeConnection.provider`) via the `PROVIDER_TOOLS` registry. |
| `RESEND_TOOL_URL` / `RESEND_TOOL_TOKEN` / `RESEND_PLATFORM_ORG_IDS` | headless run email capability and the read-only `ResendSender.domainVerified` field (`src/modules/platform/lib/resendToolClient.ts`, `src/modules/platform/lib/resendSenders.ts`, `src/modules/platform/lib/runner/tools/emailTools.ts`) | URL: none (agent email off; unset ⇒ typed `RESEND_TOOL_NOT_CONFIGURED`, and `ResendSender.domainVerified` answers null). TOKEN: none (optional bearer). PLATFORM_ORG_IDS: empty (platform fallback denied). | Base URL + shared bearer of stateless internal `hadrontool-resend` (alpha: `http://hadrontool-resend:8080`). Normal path: one org-owned `ResendSender` row in core; API key encrypted via tokenCrypto and passed inline only for that request. `hadron_send_email` then enforces policy, app+org `email.send` quotas, and one `comm.outbound` ticket. #4865: `ResendSender.domainVerified` reads live through the same tool's `get-domain-status` op the same way (key inline, after the sender's read gate, bounded at 12 s; never cached). Only org PKs explicitly listed in `RESEND_PLATFORM_ORG_IDS` may fall back to the sidecar's platform account. **Register URL/token in Doppler (dev + prd); leave fallback empty unless approving a trusted pilot.** |
| `GMAIL_TOOL_URL` / `GMAIL_TOOL_TOKEN` | #580 — email provider tool client (`src/modules/platform/lib/emailClient.ts`, `PROVIDER_TOOLS['gmail']`) | URL: none (required for any Gmail mail operation — unset ⇒ typed `EMAIL_TOOL_NOT_CONFIGURED`). TOKEN: none (optional; sent as bearer when set). | Base URL + shared bearer of the internal `hadrontool-gmail` capability tool (alpha: `http://hadrontool-gmail:8080`; token in Doppler on both sides). Same contract, gates, and error surface as the ms-exchange rows — every existing email operation works for `provider: 'gmail'` connections with zero resolver changes (spec 002 US4). **Register in Doppler (dev + prd).** |
| `GMAIL_CLIENT_ID` | #580 — Gmail mailbox-connect authorize URL (`src/modules/platform/integrations/gmail/auth.ts`, `/auth/gmail` trio via `src/modules/platform/integrations/mailboxConnect.ts`) | none (`/auth/gmail` + `/auth/gmail/start` answer 503; Gmail connect is off) | Client id of the MAILBOX GCP project's OAuth client (restricted scopes `gmail.modify` + `gmail.send` + `openid email`) — a DIFFERENT project/client than Sign-in-with-Google's `GOOGLE_CLIENT_ID` (#583 keeps login out of restricted-scope verification). The client SECRET lives only in hadrontool-gmail's Doppler config (the tool does the code exchange). Authorized redirect URI on the client: `${BASE_URL}/auth/gmail/callback` (+ the localhost variant for dev). While the consent screen is in Testing status: 100-user cap, 7-day refresh tokens. |
| `SLACK_TOOL_URL` / `SLACK_TOOL_TOKEN` | spec 043 — Slack tool client (`src/modules/platform/lib/slackClient.ts`) | URL: none (required for any Slack operation — unset ⇒ typed `SLACK_TOOL_NOT_CONFIGURED`). TOKEN: none (optional; sent as bearer when set). | Base URL + shared bearer of the internal `hadrontool-slack` capability tool (alpha: `http://hadrontool-slack:8080`; token in Doppler on both sides). The tool's inbound events land at `POST /internal/slack-events` (same `CORE_EVENTS_TOKEN` as email events); dispatch dedupes on `(connectionId, envelopeId)` — the ingress is at-least-once by design (the tool's persist-before-ack inbox). Provider dispatch follows the emailClient `PROVIDER_TOOLS` pattern. **Register in Doppler (dev + prd).** |
| `MCP_TOOL_URL` / `MCP_TOOL_TOKEN` | hadrontool-mcp — external MCP servers as run tools (`src/modules/platform/lib/mcpToolClient.ts`, `src/modules/platform/lib/runner/tools/mcpTools.ts`) | URL: none (required for any external-MCP operation — unset ⇒ typed `MCP_TOOL_NOT_CONFIGURED`). TOKEN: none (optional; sent as bearer when set). | Base URL + shared bearer of the internal `hadrontool-mcp` capability tool — a STATELESS, DB-less conduit that speaks MCP (Streamable HTTP) to registered external servers per request (alpha: `http://hadrontool-mcp:8080`; token in Doppler on both sides). Registered servers live in the org-scoped `McpServer` table (`createMcpServer` etc., org-ADMIN; static headers encrypted via tokenCrypto, write-only); a flow node declares `mcp__<slug>__<tool>` in `data.tools`, and every call walks the policy chain as `tool.mcp__<slug>__<tool>` and costs 1 action. v1 posture: no OAuth to upstream servers, no stateful upstream sessions. **Register in Doppler (dev + prd).** |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | #581 — Sign-in-with-Google (`src/modules/auth/auth/google.ts`, `/auth/google` + `/auth/google/callback` in `src/composition/server.ts`) | Both unset (`/auth/google` answers 503; Google login is off) | OAuth client of the LOGIN-ONLY GCP project (scopes `openid email profile` — never add gmail scopes to this client; the Gmail tool (#580) uses a separate client in a separate project, so login never enters restricted-scope verification). Register in Doppler (dev + prd). Authorized redirect URIs on the client: `${BASE_URL}/auth/google/callback` (prod) + `http://localhost:4000/auth/google/callback` (dev). Identity comes from the verified ID-token claims (jose + Google JWKS); email-based account linking requires `email_verified: true`. |
| `APPLE_CLIENT_ID` / `APPLE_TEAM_ID` / `APPLE_KEY_ID` / `APPLE_PRIVATE_KEY` | #584 — Sign in with Apple (`src/modules/auth/auth/apple.ts`, `/auth/apple` + `POST /auth/apple/callback` in `src/composition/server.ts`) | All unset (`/auth/apple` answers 503 unless ALL FOUR are set; Apple login is off) | CLIENT_ID is the Services ID (e.g. `com.hadronmemory.signin`); TEAM_ID + KEY_ID + PRIVATE_KEY (the `.p8` PEM — multi-line in Doppler, `\n`-escaped tolerated) mint the per-request ES256 client-secret JWT (Apple has no static secret). Login-only scopes `name email`; identity from the verified ID token (jose + Apple JWKS); the callback is a form POST (`response_mode=form_post`) and the user's name arrives on FIRST auth only. Apple refuses localhost/http return URLs — dev round-trips need a tunnel with `BASE_URL` set to its origin. Register the return URL `${BASE_URL}/auth/apple/callback` on the Services ID. |
| `CORE_EVENTS_TOKEN` | #396 Phase 4 — email events ingress (`src/modules/platform/api/emailEvents.ts`, `POST /internal/email-events`) | none (unset ⇒ the ingress answers 503; the event plane is off) | Bearer the provider tools present when delivering normalized `email.received` / `email.sent` events (the tool's `CORE_EVENTS_URL` points at this route and carries the same token value). v1 dispatch resolves the connection + logs; consumers (AgentWebhook fan-out, spec-039 bus publish) attach in `dispatchEmailEvent` — agent-pong#1 prerequisite 2. |
| `BASE_URL` | Ten localhost-default consumers use `src/shared/lib/baseUrl.ts:getProjectBaseUrl` (login callbacks, verification/fresh-sign-in mail, passkey notices, Exchange/Gmail/Calendar/Drive callbacks). | Shared helper: `http://localhost:${process.env.PORT \|\| 4000}`. Empty BASE_URL/PORT falls back; `/` is unset only under NODE_ENV=test. | Configured nonempty values are returned byte-for-byte, without normalization or validation. The four provider callbacks now honor PORT. `src/modules/auth/auth/oauth.ts` remains separate: strict boot validator and per-request origin fallback. `src/modules/core/api/assetPublic.ts` and `src/composition/mcp/deploymentInfo.ts` keep their no-default semantics. Strongly recommended in production so emitted URLs agree; this helper does not replace OAuth strict validation. **OAuth strict shape:** `<scheme>://<host>[:<port>]`, lowercase scheme; no trailing slash, path, query, fragment, whitespace, underscore or IPv6 brackets; malformed values fail boot. Without BASE_URL, OAuth metadata derives its origin from per-request headers and depends on `trust proxy` plus `X-Forwarded-Proto` being honored at every upstream hop (EF-003: a misconfigured hop can emit HTTP links rejected by clients). |

## Seed fixtures (post-008-agent-installation)

`prisma/seed.ts` is anonymized — no real PII. The fixture set is built around
the spec-008 narrative scenarios so portal sessions can demonstrate the
two-layer model without further setup:

- **Mealplan @ Acme** — single-org install (`memberRoles: owner/cook/eater`,
  `maxMembers: unlimited`). Members: bob (owner), alice (cook).
- **Juno @ Mentor Co** + **Juno @ Client Co** — multi-install: same Juno agent,
  two different Apps in two different Orgs, same end-user (mike) in both.
  Demonstrates the `(app_id, user_id)` personal-memory isolation that 008
  hangs on.
- All three Apps print their raw `hdr_app_…` keys at the end of `seed.ts`
  output for paste-into-portal.

## Where things live

- **Schema**: `prisma/schema.prisma` (Postgres, the only supported
  database). The old SQLite/Postgres toggle's alternate schemas and
  `db:use-*` scripts were removed in #426; `src/shared/integrations/db/provider.ts`
  is the toggle's remaining vestige (a pass-through unless `DB_PROVIDER` is set).
- **Migrations**: `prisma/migrations/<timestamp>_<name>/migration.sql`.
  Hand-edited where Prisma's generator can't express what's needed (the 005
  + 008 migrations both have hand-crafted SQL). The migration directory's
  timestamp is fixed-date by convention (recent migrations all use a
  `YYYYMMDDHHMMSS` prefix typed by hand, not generated).
- **Specs**: the platform law corpus, `hrn:mem:hadronmemory.com:specs`, is the
  source of truth for what the schema and the platform mean. Read a rule with
  `hadron spec get <citation>`. The older Spec Kit trees (the sibling
  `../spec-kits/specs/` and this repo's former `specs/`) are retired history.
  Older code comments still cite them for background, but they are not law (see
  "Specs and the constitution" below).

## Things to know before editing

- **Memory owner invariant**: `class IN ('personal','private') ⇔ user_id IS NOT NULL`.
  Enforced by `chk_personal_visibility_user` (the name predates 035 — it's now
  keyed on `class`, not a `visibility = 'PERSONAL'` value, which no longer
  exists). Set the owner whenever creating a personal/private memory.
- **Memory app_id invariant** (008, 034, #653, #2064;
  `hrn:node:hadronmemory.com:specs:cor:dmo:060:01`): `app_id` is REQUIRED for
  `class='app'`. For `class='system'`, it is NULL on an Agent's own system
  memory and set only on an install memory (`is_install_memory = true`).
  `install_of_agent_id` names that install's Agent while present; it may be
  NULL after erasure detaches the retained App-owned install memory. Other
  classes require `is_install_memory = false` and `install_of_agent_id` NULL.
  `app_id` is OPTIONAL for
  `knowledge`/`group`/`personal`/`private` — set when provisioned inside an App
  (e.g. the `(app_id, user_id)` scope for personal), NULL when **free-standing**
  (created via the CLI or Cowork outside any App). #653 moved `knowledge` +
  `group` from forbidden to optional so those shared classes can attach to an
  App; an app-scoped knowledge/group row is App-internal (excluded from every
  org-wide read/write grant — `getOrgReadableMemoryIds`, `requireMemoryWriteAccess`).
  Enforced by `chk_memory_class_app_id`.
  The agent (`user_memory_of_agent_id`) is required for personal/private only
  when `app_id` is set (`chk_memory_personal_agent_id`). **MCP gate:**
  `canReadMemory` / `canWriteToMemory` treat a free-standing row (app_id + agent
  both NULL) as owner-only and short-circuit the App-isolation checks.
- **Composite-PK models** (`AgentSubscription`, `AppMember`, `AgentImport`,
  `AgentOrgGrant`) have no `id` column. The Prisma client extension at
  `src/shared/integrations/db/client.ts` keeps these out of the auto-id-injection
  list — add new composite-PK models to `MODELS_WITHOUT_ID` there.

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

## Specs and the constitution

Spec Kit, meaning both the working docs that lived under `specs/` and its
tooling (`.specify/`, the `speckit-*` skills), was retired on 2026-09-22.
Durable contracts live in the platform law corpus,
`hrn:mem:hadronmemory.com:specs`: read the corpus (`hadron spec get <citation>`),
not a plan. The retired docs remain in git history (commit "chore(specs): retire
the Spec Kit working docs").

The server constitution came from Spec Kit and was retired with it. Comments that cite
"Constitution Invariant #N" name the parent Hadron constitution in the sibling
`spec-kits` repo; the server's own refinements remain in git history. The
`no-agent-specific-code` CI guard's exemptions live in
`.github/no-agent-specific-exemptions.txt`.
