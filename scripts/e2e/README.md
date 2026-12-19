# Disposable E2E stack (#1604)

From the **hadron-server checkout whose head you want to test**:

```sh
scripts/e2e/stack.sh up charles 18400 18500
scripts/e2e/stack.sh check charles 18400 18500
scripts/e2e/stack.sh logs charles 18400 18500
scripts/e2e/stack.sh down charles
```

`up` builds this checkout, creates an empty Postgres 17/pgvector database,
uses `pre-push.sql` → Prisma schema push → `post-push.sql`, seeds it and waits
for server readiness (`GET /ready`, #3021: a stack whose first startup failed never counts as up; `/health` stays liveness only). The seed verifies the HNSW index, generated `nodes.tsv`
and ownership/class CHECK constraints. It refuses a populated DB. To reset,
use `down` then `up`; restarting an initialized stack refuses explicitly before
Prisma or signing-key generation. The guard checks the public schema used by
this stack's fixed database URL and SQL; alternate Prisma schemas are unsupported.
Failed startup leaves the named stack available for `logs` and `down`.

Give **every concurrent stack a different name, API port and portal port**.
For example, `chip 18401 18501` runs alongside `charles 18400 18500`.
Compose project names, DB/graph/credential volumes and networks are scoped to
`hadron-e2e-NAME`. `down` destroys only that stack, including its volumes and locally built image.
There are no fixed container names, host DB connections or broad process kills.
Stacks launched before the recorded-path fix retain their old cached path; the
fix applies to new launches and does not migrate legacy lifecycle state.

On orca1 the script automatically uses the restricted Incus `qa-docker`
image and Docker Compose inside a disposable instance. It copies tracked (including staged)
server/schema/dependency files and this E2E directory, excluding local secrets,
Git metadata and host dependencies. A per-stack Node HTTP forwarder binds host
`127.0.0.1`, forwarding to the instance's bridge IP. The project forbids Incus
proxy devices; the script does not change those permissions. Backend, ports and forwarder ownership are stored under
`${XDG_STATE_HOME:-$HOME/.local/state}/hadron-e2e/hadron-e2e-NAME`. Teardown
uses that recorded backend even if another backend becomes available, checks
the actual spawned forwarder command before stopping it (including symlinked
checkouts), and also works on stopped instances.
Requirements: `incus`, `qa-docker`, Node, Git, Bash, curl and tar. On a host with Docker, Compose v2 is used directly.
Set `E2E_BACKEND=incus` or `E2E_BACKEND=docker` to choose explicitly and keep
that choice consistent for teardown; auto teardown uses the recorded choice. Docker publication binds host loopback;
the Incus publication binds the disposable instance's interfaces, reachable
only through the private QA bridge and the host-loopback forwarder.

### Private env file for mocked capability tools (Incus only)

A stack whose Compose interpolates private variables (for example a mocked
capability tool's token) is booted with an explicit opt-in:

```sh
E2E_PRIVATE_ENV_FILE=/path/to/mock.env scripts/e2e/stack.sh up NAME 18400 18500
```

The file is copied mode 600 (owner root) into `/opt/hadron-private/env` inside
the owned instance and passed as `--env-file` to every inner Compose call
(`up`, `exec`, `logs`, validation). `compose config --quiet` runs before `up`;
its output and errors are discarded, so a failure prints only a generic line
and neither the file's values nor the resolved configuration reach harness
output. The copy dies with the instance on `down`, which also removes the
stack's `private-env` state marker; other stacks are untouched. Nothing else
from the host environment is forwarded. Use synthetic values only. The Docker
backend refuses the option with a message (Compose there already reads the
host environment). Without the option nothing changes.

On Incus, `dns-guard.sh` probes name resolution inside the fresh instance before
anything needs the network (`E2E_DNS_POLL_SECONDS`, `E2E_DNS_SEED_AFTER`,
`E2E_DNS_WAIT_PROBES`). A resolver that comes up by itself is left alone. Only
if it stays dead is `1.1.1.1` seeded, by REPLACING the instance's
`/etc/resolv.conf` (a fresh image's is a symlink into `/run/systemd/resolve/`
that can still dangle; appending through it fails with `Directory nonexistent`).
If the write fails it says so on stderr, and the run stops with `DNS not
answering` unless a later probe succeeds. Only the disposable instance is touched.

The stack includes server, DB, an object store and a synthetic provider tool. Run a local portal as described
below; NATS, git-source fixtures and automated browser suites are not part of this stack. Real mail and LLM spend are off, and so are the headless workers unless you opt in (see
"Run worker and the script-node fixture" below).
No CI wiring or production snapshots are used.

## Synthetic provider connections

The private `provider-mock` service implements the tool-side connection exchange for Gmail,
Google Calendar, Google Drive and Microsoft Exchange. It stores only synthetic, in-memory
state; it never reads the stack database or calls Hadron, and it makes no authorization
choices. Each code is bound to the provider that issued it, and a successful exchange
consumes it. Unknown or explicitly failing codes are refused. A failing code stays in the mock's in-memory map until
the mock restarts. No real provider tokens are returned or stored.
A request body over 16 KiB gets a 413, and the mock closes the connection about a second later.
Malformed input gets a 400; a fault inside the mock gets a 500 with no error text.

`POST /__test/issue` has no authentication and is reachable by peers on the private stack
network. The mock also does not verify bearer tokens on tool requests, so this walk does
not test tool bearer authentication. Use only synthetic values and disposable private
stacks, never real provider credentials.

Run the full link → mock code → callback → connection-row walk from the app container:

```sh
# Incus backend; for Docker, omit `incus exec ... --`.
incus exec hadron-e2e-NAME -- docker exec -i hadron-e2e-NAME-app-1 node --input-type=module < scripts/e2e/provider-walk.mjs
```

Each HTTP step of the walk has a deadline (30 s; `PROVIDER_WALK_TIMEOUT_MS` sets it, a positive integer of milliseconds), so an unresponsive app or mock fails the walk with `provider walk step "<step>" timed out after N ms` instead of hanging it. The message names the step only: never the URL, a credential, a code or an OAuth state. `PROVIDER_WALK_BASE`, `PROVIDER_WALK_MOCK` and `PROVIDER_WALK_CREDENTIALS` point the walk at a local stub for its own test (`provider-walk-timeout6221.test.mjs`).

The walk opens the real Hadron consent link and obtains the state from the real provider
redirect, but does **not** visit the external provider. It asks the internal mock's
`POST /__test/issue` for a synthetic code and sends it to the real callback. To exercise a
provider failure, request a code with `{ "provider": "gmail", "fail": true }` instead.
Issue codes from within the stack network; the mock has no published host port. The walk
can be repeated on the same stack: successful reconnects upsert the existing row for the
same organization, provider and synthetic mailbox. Use a fresh stack when an independent
clean state is needed; repeating the walk is not a clean-state run. The walk uses the
stack's synthetic admin credential without printing it.

The Compose defaults are synthetic client IDs and internal tool URLs. Override them using
`E2E_MICROSOFT_CLIENT_ID`, `E2E_GMAIL_CLIENT_ID`, `E2E_GOOGLE_CAL_CLIENT_ID`,
`E2E_GOOGLE_DRIVE_CLIENT_ID`, `E2E_MS_EXCHANGE_TOOL_URL`, `E2E_GMAIL_TOOL_URL`,
`E2E_GOOGLE_CAL_TOOL_URL`, `E2E_GOOGLE_DRIVE_TOOL_URL` and matching `E2E_*_TOOL_TOKEN`
variables. For Incus these may be host exports or entries in `E2E_PRIVATE_ENV_FILE`;
host-set values take precedence. On Incus, host-exported synthetic tool tokens can appear
in process arguments passed to `incus exec`; use the private env file when appropriate.
Use only synthetic values and stack-local tools. These settings and defaults are limited
to this disposable Compose stack.

## Object store

Every stack runs its own SeaweedFS (#5167; the same pinned image as local dev): the `s3` service, with the bucket
`hadron-assets-e2e` created by the one-shot `s3-init` service, whose CORS rule allows the stack's own portal origin
(`http://localhost:<portal-port>`). The app's `ASSET_STORAGE_*` point at `http://s3:8333` with dev-only credentials
(`scripts/objectstore/seaweedfs-s3.json`). The stack has no scanner, so `HADRON_ASSET_SCAN_AUTO_CLEAN=true` makes an
upload born CLEAN, and a download works straight after `completeAssetUpload`.

Nothing is published: a presigned URL names the host `s3:8333`, which resolves only on the stack's network, and its
SigV4 signature covers that host. So run the QA leg's `curl` inside the `s3` container (the image ships curl), with
the URLs from `beginAssetUploadV2`'s `putUrl` and `assetDownloadUrl`'s `url`:

```bash
# Incus backend (the default here); on the Docker backend drop the `incus exec ... --` prefix.
s3() { incus exec "hadron-e2e-<worker>" -- docker exec -i "hadron-e2e-<worker>-s3-1" "$@"; }
s3 curl -sS -X PUT -H 'Content-Type: text/plain' --data-binary @- "<putUrl>" < ./upload.txt   # 200
s3 curl -sS "<download url>"                                                                   # the bytes back
```

Between them, `completeAssetUpload(input: { uploadId })` promotes the staging object (server-side copy, then delete) and
returns the asset CLEAN. Real-store checks of the client itself live in
`src/modules/core/integrations/objectstore/s3/realStore.test.ts`.

## Run worker and the script-node fixture

By default no AppRun executes on a stack (`DISABLE_RUN_WORKER` and `DISABLE_SCHEDULER` are `true`): a triggered run stays
`PENDING`. To exercise the run path, start a FRESH stack with the worker on:

```bash
E2E_RUN_WORKER=true ./scripts/e2e/stack.sh up <worker> <api-port> <portal-port>
```

Only the exact value `true` counts; every other value leaves the default. It switches the run worker only: the scheduler
stays off, so no schedule fires and cadence is out of scope. The stack still holds no LLM key or real mail provider, so an LLM
node fails for want of an AI config instead of spending. The flag applies from first boot, like the passkey switches.

The script-node fixture flows (the `<org>:flows` memory and the App's one write grant, #4624) are seeded only on that stack: the seed,
its `--check` and `stack.sh check` all read the container's `DISABLE_RUN_WORKER` (`false` only for `E2E_RUN_WORKER=true`), so the default stack
holds no flows memory and verifies green, and a worker stack holds it and verifies green too (#4753).

On a worker stack each org seeds a synthetic `<org>:flows` memory with two entry flows. A script node makes one run-tool call with no model hop
(`hadron_create_node`, an in-process write), so these run without any AI config. Both run through the product's own path:
`triggerAppRun` as an org admin (name the agent, e.g. the coordinator: the App has two) resolves the principal and consent,
and the write is authorized by the App's write grant on the `runs` prefix, not by the fixture.

| Entry node | Expected after the run |
| --- | --- |
| `hrn:node:<org>:flows:flows:script-write` | run `COMPLETED`, node `runs:script-write-result` present in `<org>:flows` |
| `hrn:node:<org>:flows:flows:script-refused` | run `FAILED` with `TOOL_FAILED` (`no write access to this memory`), nothing written under `denied:` |

With no bus the sweep executes pending runs every 60 seconds, so allow about a minute plus the run itself after `triggerAppRun`.
With the flag unset the same trigger leaves the run `PENDING` and nothing is written. `src/modules/platform/test/e2eScriptFlow.test.ts`
runs these two flows through the real executor.

## Fixture inventory

All users have platform **READER**, except the org-less **platform-admin**,
which has platform **ADMIN**. Org administrators are not platform admins,
so tenant journeys exercise normal membership access. Emails are
`HANDLE@e2e.test` (synthetic); there are no passwords or real identities.

<!-- fixture-users -->
| Handle | e2e-alpha | e2e-beta |
| --- | --- | --- |
| alpha-owner | OWNER | — |
| alpha-admin | ADMIN | — |
| alpha-member | CONTRIBUTOR | — |
| beta-owner | — | OWNER |
| beta-admin | — | ADMIN |
| beta-member | — | CONTRIBUTOR |
| shared | READER | READER |
| outsider | — | — |
| visitor | — | — |
| multi-app | CONTRIBUTOR | CONTRIBUTOR |
| fresh-user | — | — |
| platform-admin | — | — |
| google-user | — | — |
| apple-user | — | — |
| email-code-user | — | — |
| personal-owner | — | — |
<!-- /fixture-users -->

In **each org**:

- `knowledge` (ORGANIZATION), `group` (GROUP), `personal`, `private`,
  `app` and `system` memories, each containing `welcome`. All except `app`
  are free-standing; personal/private belong to that org's admin. The admin
  owns the group membership. Group and strict-owner memories do not become
  visible to every org member merely because they have a membership.
- `team` App with its admin, coordinator and QA role agents, two cast workers
  (`Test Coordinator`, `Test Reviewer`), worker memories, an App key and a
  default team Channel in the `app` memory; runnable `tasks:check-stack`.
  The role agents' shared `system` memory holds one conversation, `welcome` (one stage,
  `greet`), so an unnamed `startChat` on the coordinator opens it (#3160).
- `specs` memory with `rule:001` and `rule:002`: current approvals, mint
  hashes and revision fingerprints. Its `spec.rule` role has a locked
  ADMIN-writer rule, so member-authored edits are protected.

Additional principal shapes:

| Fixture key | Identity / initial state | App membership |
| --- | --- | --- |
| multi-app | EMAIL, CONTRIBUTOR in both orgs | Both `e2e-alpha:team` and `e2e-beta:team` |
| fresh-user | Created through the real email verify + handoff routes; `isNew=true`, no org or memory | None |
| platform-admin | Platform ADMIN; no fixture-org membership or owned memory | None |
| google-user | GOOGLE identity from a locally signed token, verified and provisioned by the real Google helpers | None |
| apple-user | APPLE identity from a locally signed token, verified and provisioned by the real Apple helpers | None |
| email-code-user | EMAIL identity; signs in through the actual REVIEW_DEMO code-entry form during seeding | None |
| personal-owner | EMAIL; only free-standing personal and private memories | None |
| e2e-alpha:team / e2e-beta:team | App-key-only; no User identity | The credential's own App |

`check` verifies all 16 user identities, platform roles, exact org/App membership
sets and memory record sets, both pure App credentials, and MCP switching for
multi-app. `/fixtures/principals.json` records generated handles/IDs and which
sign-in simulation ran; it contains no token. The **fresh-user** handle is
allocated by the real signup path, so use its email or the metadata when finding
it in the portal.

`outsider` and `visitor` each own a separate free-standing private memory
with a welcome node. The API check verifies their own memory and empty org
membership lists. Every user has one `hdr_user_*` credential; each team App
has one `hdr_app_*` credential. Existing fixture IDs and content are deterministic; the three signup paths
allocate their own user IDs (and fresh-user handle).
Credentials are freshly random on every new stack.

`up` prints raw credentials **once at the end** after readiness and inventory
checks. Only hashes are stored in DB, with raw values in a stack-scoped
credential volume for check scripts. Seed and application logs do not print
the raw credentials. Capture the final output privately if needed; `down`
removes the credential volume. Signing, encryption and App-secret root keys (`JWT_SECRET`, `HADRON_ENCRYPTION_KEY`, `SECRET_ROOT_KEY`, #4747) are also randomly generated inside each fresh
app launch, so a JWT from one stack does not authenticate to another, and App secrets can be stored on a fresh stack with no manual change. The root key is
never logged and never a development, test or production value; it is safe per launch because a stack's database is empty when it starts. These
fixtures belong only in this local environment.

## Sign-in simulation limits

Seeding runs a temporary loopback server using the normal routes, then closes
it before the stack server starts. Test mode disables background sweeps in this
short-lived route server; the real stack server still runs in development. No mail or IdP request leaves the stack.
For **fresh-user**, only email delivery is simulated by inserting a short-lived,
browser-bound verification token; the real email verify route creates the user
and the real handoff route proves `isNew=true` and the empty initial state.
Later dev-login sessions use the existing-user handoff and report `isNew=false`,
which `check` asserts for every user. fresh-user is therefore not fresh after
seeding: a portal first-run journey needs a new signup, not this account.
Seeding the code-entry form also creates a synthetic OAuth client,
`e2e-review` (redirect `http://localhost:4000/e2e-callback`).

Google/Apple use a locally generated signing key injected through the existing
verifiers' test seam, followed by the normal find/link/create helpers. This
covers signature/issuer/audience checks and provisioning of synthetic provider
subjects. It does **not** exercise real provider JWKS, consent, code exchange,
provider callback/state transport, Apple relay mail, or actual Google/Apple
accounts. The public Google/Apple routes remain unconfigured in this stack.

Main currently has **no general delivered email-code sign-in**: ordinary email
uses a magic link. The code-entry fixture exercises the existing one-account
`REVIEW_DEMO` path with its CSRF form and signed cookie. Its random code is local
to the temporary seed process; the review bypass is disabled in the running
stack. This fixture is not evidence of a production email-OTP ceremony or a
fresh-auth/step-up guarantee.

## CLI and MCP

Use a fixture user token from the final output. A one-command environment
avoids replacing your team's normal CLI login or server configuration:

```sh
HADRON_TOKEN="$FIXTURE_USER_TOKEN" hadron --server http://localhost:18400 auth whoami
HADRON_TOKEN="$FIXTURE_USER_TOKEN" hadron --server http://localhost:18400 memory list
```

GraphQL is `http://localhost:18400/graphql`; MCP is
`http://localhost:18400/mcp` with `Authorization: Bearer <fixture token>`.
User tokens represent users; App keys represent installed team Apps, not
users. Browser portal login uses the dev-login handoff below, not an App key.

## Local portal

In a separate **hadron-portal checkout**, with its dependencies installed:

```sh
LOCAL_SERVER_URL=http://localhost:18400 PUBLIC_SERVER_URL=http://localhost:18400 \
  pnpm dev --host 127.0.0.1 --port 18500 --strictPort
```

The portal must use the port passed to `up` (FRONTEND_URL). If using a browser
on another machine, forward both localhost ports through SSH to orca1 first.
Visit, for example:

```text
http://localhost:18400/auth/dev/login?email=alpha-admin@e2e.test
http://localhost:18400/auth/dev/login?email=beta-admin@e2e.test
http://localhost:18400/auth/dev/login?email=shared@e2e.test
http://localhost:18400/auth/dev/login?email=outsider@e2e.test
```

Use a separate browser profile, or log out between identities. The fixture proxy makes published-port requests local to the dev-login handler.
Consequently, every peer that can reach the disposable Incus QA bridge can use
these synthetic logins; loopback publication does not isolate that private bridge.
Use this stack only for disposable synthetic data, never on a public interface.
The server and internal proxy are supervised together; published readiness (`/ready`) and login
are verified before credentials are printed and again by `check`. `check` tests the handoff redemption, authenticated API identities and MCP
initialize/tools discovery for a user and an App key; independent QA must also exercise the
rendered portal and concurrent stacks before calling the issue done.

## Adding fixtures

The shared `catalog.ts` drives seed users, memberships and exact API access
expectations; `checkDocumentInventory()` checks this README table against it.
Edit the catalog, `seed.ts` and this inventory together. Preserve synthetic `.test` emails,
READER platform roles and the memory CHECK invariants. Update `check()` for
the expected DB shape and the catalog's golden memory sets for observable access.
Run `down`/`up`/`check` on a fresh stack. Lifecycle/forwarder regressions run with
`node --test scripts/e2e/*.test.mjs`. Keep epic-specific fixtures (passkeys,
virtual authenticators, comments) in their later slices; do not change the
canonical dev seed or shared `hadron_test` database for an E2E fixture.

## Synthetic scale fixture (#2899)

`scale-fixture.mjs` emits a bounded bulk-SQL program, not a million-row host file.
It accepts a node count (1..1,000,000) and an optional deterministic seed. Pipe it
only to the **named disposable stack's** `e2e` database, after the normal seed:

```sh
node scripts/e2e/scale-fixture.mjs 10000 | \
  incus exec hadron-e2e-YOUR-NAME -- \
  docker exec -i hadron-e2e-YOUR-NAME-db-1 psql -X -U e2e -d e2e
```

Use `set -o pipefail` in the invoking shell. The SQL refuses a non-`e2e`
database/role, missing synthetic catalog, an existing scale memory, or a
colliding control identity. It inserts one count-specific knowledge memory and
one shared one-node control per seed. Repeating a count refuses rather than
replacing anything. The same seed/count produces identical ids and counts.
`stack.sh down YOUR-NAME` removes all calibration and final fixture data.

The data is synthetic: about 900 bytes of body per node, deterministic tags,
1000 top-level folders, wide groups of up to 5000 children, and a final chain
(maximum loc depth 11). Small calibration counts have correspondingly smaller
shapes. The generated `nodes.tsv` and revision-fingerprint triggers stay on;
approval-hash v1 and abstract lineage are populated. Each node has one pre-edit
history snapshot at revision 1 and live revision 2 with identical curated
content. This models a metadata-only edit without inventing a history row for
the live revision. No embeddings are generated; vector indexing is disabled
for these memories, leaving the shared vector index without fixture entries.

Before a million-node pass, measure 10k and 100k first and record their build
cost and storage slope. Set the stack's CPU/memory limits **before** bulk
seeding; use private disk-backed TMPDIR, monitor the host owner's stated
load/free-space limits, and stop on a threshold. Do not infer permission to
load-test, retain a staging server, or seed any host database from this script.
