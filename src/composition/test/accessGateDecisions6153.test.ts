/**
 * #6153: a pin of every decision the memory ACCESS GATE makes today, per caller, memory and operation, recorded before
 * the gate is restructured (a later slice changes HOW `core` reaches the answers `platform` gives it: installs, App
 * folds, sessions, workers, grants, subscriptions). Whatever shape that takes, no decision may change: an access-control
 * change here is a cross-tenant leak or a lockout, so the whole table is compared with a golden copy and a mismatch
 * names every changed cell.
 *
 * One seeded world (real rows, built once), callers built by the real auth layer (`resolveAuthContext` on a request
 * carrying a real credential: user API keys, App keys, `X-Hadron-Session`, an impersonation JWT; `runAuthContext` for
 * runs; the active-App selection as `hadron_set_active_app` pins it after `resolveAppIdentifier`), and the REAL gate
 * functions of both implementations, through the composed process (`registerHooks.ts`, the composition's resolvers).
 * No module is mocked.
 *
 * Columns (one per decision function):
 *   mR    MCP   canReadMemory(db, auth, id)                         Y / -
 *   mRx   MCP   canReadMemory(db, auth, id, EXPLICIT_REF)           Y / -
 *   mW    MCP   canWriteToMemory(db, auth, id, EXPLICIT_REF)        Y / -
 *   mF    MCP   filterReadableMemoryIds(db, auth, every id) has id  Y / -   (the batch form of the row gate)
 *   mL    MCP   getAccessibleMemoryIds(db, auth) has id             Y / - / * (null: "all", the admin marker)
 *   gN    GQL   getAccessibleMemoryIds(ctx, id) has id              Y / -   (the node-content gate, point form)
 *   gL    GQL   memoryAccessFilter(ctx).memoryId.in has id          Y / -   (the list filter every node list uses)
 *   gRec  GQL   canReadMemoryRecord(ctx, row)                       Y / -   (the record gate, wider by design)
 *   gW    GQL   requireMemoryWriteAccess(ctx, id)                   W / refusal code
 *   gWp   GQL   the same with `installWritePreflight` (the node-write door's pooled pre-flight)
 *   gM    GQL   requireMemoryManageAccess(ctx, row, 'ADMIN')         M / refusal code
 *   eA    GQL   Query.effectiveAccess(user: self, resource: memory) letters r w m d (or -) / refusal code; `.` for a
 *               caller with no user (the audit needs a subject)
 *
 * KNOWN, NOT JUDGED HERE. Cells recorded in the golden exactly as the code answers today that look like defects or where
 * GraphQL and MCP disagree. This file pins them; it does not decide them (cross-check exceptions KNOWN-1..6 below):
 *   KNOWN-1  o1-reader × p:in-app1 (a `writer` MemoryShare): GraphQL reads and writes (gN, gRec, gW via granteeShareAccess
 *            in getAccessibleMemoryIds / canReadMemoryRecord / requireMemoryWriteAccess); MCP refuses both
 *            (canReadMemoryRow and canWriteToMemory have no share arm).
 *   KNOWN-2  o1-contrib and o1-contrib+worker-session × k:o1:holding: GraphQL writes the creator's no-App chat holding
 *            (requireMemoryWriteAccess, "createdBy === ctx.userId"); MCP canWriteToMemory refuses the creator.
 *   KNOWN-3  o1-contrib+worker-session × k:o1:holding: GraphQL reads it (the node gate's createdBy clause excludes only run
 *            principals); MCP readsOwnNoAppHolding refuses any bound session (cor:agt:050:08: a worker never silently
 *            becomes its human creator).
 *   KNOWN-4  imp:padmin>o1-reader × g:o1 and × p:in-app1: requireMemoryWriteAccess answers W (no impersonation check on the
 *            group writer arm or the share arm; on p:in-app1 every read column refuses, a write beyond read). Not reachable
 *            today: the read-only impersonation plugin refuses every mutation and /mcp refuses impersonation.
 *   KNOWN-5  o1-admin / o1-owner × k:o1:in-app1, k:o1:in-app-gone: effectiveAccess answers rwmd (memoryGrants' ORG_ROLE arm,
 *            "ADMIN/OWNER keep access, they bypass those gates on the enforced side too"), but only a PLATFORM role bypasses
 *            them: gN, mR and gW refuse (#653). The audit over-reports (the #362 drift tell).
 *   KNOWN-6  run:app1:o1-contrib × p:in-app-gone, p:in-app1:no-sub: GraphQL's node gate reads, for a run, the owner's
 *            personal memory of ANOTHER App and of an Agent with no subscription (the user branch admits every userId match
 *            and filters only private rows through MCP for runs); MCP refuses both (App isolation, subscription).
 *   KNOWN-7  run:app1:o1-contrib × pv:free:o1, pv:in-app1: requireMemoryManageAccess answers M (owner check only, no
 *            isRunPrincipal) while #1719 R5a makes private categorically unavailable to every AppRun and every read and
 *            write column refuses. (No cross-check covers manage; the golden pins it.)
 *
 * Regenerate the golden (only after a decision change was judged intended, never to make a red run green):
 *   ACCESS_GATE_GOLDEN_WRITE=1 pnpm test src/composition/test/accessGateDecisions6153.test.ts
 * Refused under CI.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import type { Request } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { hashAppKey, mintUserApiKey, portalHumanUserId, APP_KEY_PREFIX, type AuthContext } from '../../modules/auth/middleware/auth.js';
import { signJwt } from '../../modules/auth/auth/jwt.js';
import { runAuthContext } from '../../modules/auth/lib/auth/runPrincipal.js';
import { resolveAppIdentifier } from '../../modules/auth/auth/user-app-resolution.js';
import { resolveAuthContext } from '../../modules/platform/lib/requestSessionBinding.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { upsertPlatformActions } from '../../modules/platform/lib/grants/actions.js';
import { DB_NOW, raw, insertGrantUnguarded, type World } from '../../modules/platform/lib/grants/grantFixtures3668.js';
import {
  canReadMemory, canWriteToMemory, filterReadableMemoryIds, getAccessibleMemoryIds as mcpAccessibleMemoryIds, EXPLICIT_REF,
} from '../../modules/core/mcp/access-control.js';
import {
  canReadMemoryRecord, getAccessibleMemoryIds as gqlAccessibleMemoryIds, memoryAccessFilter, requireMemoryManageAccess,
  requireMemoryWriteAccess, MEMORY_RECORD_GATE_SELECT, type Context,
} from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { resolvers } from '../api/graphql/schema/resolvers.js';

const GOLDEN_PATH = fileURLToPath(new URL('./accessGateDecisions6153.golden.txt', import.meta.url));
const GOLDEN_WRITE_ENV = 'ACCESS_GATE_GOLDEN_WRITE';
const COLUMNS = ['mR', 'mRx', 'mW', 'mF', 'mL', 'gN', 'gL', 'gRec', 'gW', 'gWp', 'gM', 'eA'] as const;
type Column = (typeof COLUMNS)[number];
type Row = Record<Column, string>;

// ── The world ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Stable names → generated ids. Nothing generated reaches the table: rows are keyed by these names. */
const users: Record<string, string> = {};
/** `organizationId` and `visibility` are the seeded row's own: a cross-check reads them, never a fixture's name. */
const memories: Record<string, { id: string; urn: string; organizationId: string | null; visibility: string | null }> = {};
const ids: Record<string, string> = {};
/** Each caller's credential, resolved into the context the gate receives. */
const callers: Record<string, AuthContext> = {};

const req = (headers: Record<string, string>): Request =>
  ({ headers, ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' } }) as unknown as Request;
const bearer = (token: string, extra: Record<string, string> = {}): Request => req({ authorization: `Bearer ${token}`, ...extra });

async function user(name: string, roles: Array<'ADMIN' | 'READER'> = ['READER']): Promise<string> {
  const row = await db.user.create({ data: { handle: `gp-${name}`, roles, email: `gp-${name}@example.test` } });
  users[name] = row.id;
  return row.id;
}

async function memory(name: string, data: Record<string, unknown>): Promise<string> {
  const slug = name.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
  const urn = `${String(data.urnRoot)}:${slug}`;
  const { urnRoot: _root, ...rest } = data;
  const row = await db.memory.create({ data: { id: generateId(), name, urn, ...rest } as never });
  memories[name] = { id: row.id, urn, organizationId: row.organizationId, visibility: row.visibility };
  return row.id;
}

async function appWithKey(name: string, data: Record<string, unknown>): Promise<{ appId: string; keyId: string; rawKey: string }> {
  const app = await db.app.create({ data: { id: generateId(), name, ...data } as never });
  const rawKey = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  const key = await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(rawKey), keyPreview: rawKey.slice(-4) } });
  ids[name] = app.id;
  return { appId: app.id, keyId: key.id, rawKey };
}

async function userKey(userId: string): Promise<string> {
  return (await mintUserApiKey(db, { userId, label: 'gate-pin', createdBy: userId, issuedVia: null })).rawKey;
}

async function seedWorld(): Promise<void> {
  await cleanDb(db);
  await upsertPlatformActions(db);

  const o1 = await db.organization.create({ data: { id: generateId(), name: 'gp-o1', urn: 'gp-o1' } });
  const o2 = await db.organization.create({ data: { id: generateId(), name: 'gp-o2', urn: 'gp-o2' } });
  ids.o1 = o1.id;
  ids.o2 = o2.id;

  // People, in the roles the gate distinguishes.
  await user('padmin', ['ADMIN']);
  for (const [name, role] of [['o1-owner', 'OWNER'], ['o1-admin', 'ADMIN'], ['o1-contrib', 'CONTRIBUTOR'], ['o1-reader', 'READER']] as const) {
    await db.orgMember.create({ data: { organizationId: o1.id, userId: await user(name), role } });
  }
  // An ADMIN whose membership was revoked (soft-deleted): it must authorize nothing.
  await db.orgMember.create({ data: { organizationId: o1.id, userId: await user('o1-departed'), role: 'ADMIN', deletedAt: new Date() } });
  await db.orgMember.create({ data: { organizationId: o2.id, userId: await user('o2-contrib'), role: 'CONTRIBUTOR' } });
  await user('app-member'); // an App member with no organization role (the external / B2C shape)
  await user('nobody');
  await user('solo'); // owns a person-owned Agent, App and memories, no organization

  // Agents: org-owned (ORGANIZATION and PUBLIC) and person-owned, each with its own system memory.
  const agentA = await db.agent.create({ data: { id: generateId(), name: 'agent-a', urn: 'gp-o1:agent-a', organizationId: o1.id, visibility: 'ORGANIZATION' } });
  const agentPub = await db.agent.create({ data: { id: generateId(), name: 'agent-pub', urn: 'gp-o1:agent-pub', organizationId: o1.id, visibility: 'PUBLIC' } });
  const agentSolo = await db.agent.create({ data: { id: generateId(), name: 'agent-solo', urn: 'gp-solo:agent-solo', ownerUserId: users.solo, visibility: 'PERSONAL' } });
  for (const [name, agent, owner] of [
    ['sys:agentA', agentA, { organizationId: o1.id, urnRoot: 'gp-o1' }],
    ['sys:agentPub', agentPub, { organizationId: o1.id, urnRoot: 'gp-o1' }],
    ['sys:agentSolo', agentSolo, { ownerUserId: users.solo, urnRoot: 'gp-solo' }],
  ] as const) {
    const id = await memory(name, { class: 'system', ...owner });
    await db.agent.update({ where: { id: agent.id }, data: { systemMemoryId: id } });
  }

  // Apps: app1 (O1, agentA installed, key holding grant:read, an external member), app2 (O2), an uninstalled App of
  // O1, and solo's person-owned App (its key is a personal App key, #6055).
  const app1 = await appWithKey('app1', { urn: 'gp-o1:app1', organizationId: o1.id });
  const app2 = await appWithKey('app2', { urn: 'gp-o2:app2', organizationId: o2.id });
  const appGone = await appWithKey('app-gone', { urn: 'gp-o1:app-gone', organizationId: o1.id });
  const soloApp = await appWithKey('solo-app', { urn: 'gp-solo:solo-app', ownerUserId: users.solo });
  await db.appAgent.create({ data: { appId: app1.appId, agentId: agentA.id } });
  await db.appAgent.create({ data: { appId: appGone.appId, agentId: agentA.id } });
  await db.appAgent.create({ data: { appId: soloApp.appId, agentId: agentSolo.id } });
  await db.app.update({ where: { id: appGone.appId }, data: { uninstalledAt: new Date() } });
  await db.appMember.create({ data: { appId: app1.appId, userId: users['app-member'], role: 'member' } });
  await db.appMember.create({ data: { appId: soloApp.appId, userId: users['app-member'], role: 'member' } });
  // o1-contrib selects app1 below: a selection needs a live AppMember row (`resolveAppIdentifier`).
  await db.appMember.create({ data: { appId: app1.appId, userId: users['o1-contrib'], role: 'member' } });
  await db.$executeRawUnsafe(
    `INSERT INTO app_key_scopes (id, app_key_id, scope, granted_by_user_id) VALUES ($1, $2, 'grant:read', $3)`,
    generateId(), app1.keyId, users['o1-owner'],
  );
  await db.agentSubscription.create({ data: { userId: users['o1-contrib'], agentId: agentA.id, activatedAt: new Date() } });

  const O1 = { organizationId: o1.id, urnRoot: 'gp-o1' };
  const O2 = { organizationId: o2.id, urnRoot: 'gp-o2' };
  const SOLO = { ownerUserId: users.solo, urnRoot: 'gp-solo' };

  // Knowledge: free-standing, PUBLIC, made in an App, App-fold items (read-write, read, cross-org), soft-deleted, a
  // no-App chat holding, made in an uninstalled App; O2's own, PUBLIC, granted whole and by branch.
  await memory('k:o1:org', { class: 'knowledge', visibility: 'ORGANIZATION', ...O1 });
  await memory('k:o1:public', { class: 'knowledge', visibility: 'PUBLIC', ...O1 });
  await memory('k:o1:in-app1', { class: 'knowledge', visibility: 'ORGANIZATION', appId: app1.appId, ...O1 });
  await memory('k:o1:item-rw', { class: 'knowledge', visibility: 'ORGANIZATION', ...O1 });
  await memory('k:o1:item-r', { class: 'knowledge', visibility: 'ORGANIZATION', ...O1 });
  await memory('k:o1:deleted', { class: 'knowledge', visibility: 'ORGANIZATION', deletedAt: new Date(), ...O1 });
  await memory('k:o1:holding', { class: 'knowledge', visibility: 'ORGANIZATION', userMemoryOfAgentId: agentA.id, createdBy: users['o1-contrib'], ...O1 });
  await memory('k:o1:in-app-gone', { class: 'knowledge', visibility: 'ORGANIZATION', appId: appGone.appId, ...O1 });
  await memory('k:o2:org', { class: 'knowledge', visibility: 'ORGANIZATION', ...O2 });
  await memory('k:o2:public', { class: 'knowledge', visibility: 'PUBLIC', ...O2 });
  await memory('k:o2:linked', { class: 'knowledge', visibility: 'ORGANIZATION', ...O2 });
  await memory('k:o2:granted', { class: 'knowledge', visibility: 'ORGANIZATION', ...O2 });
  await memory('k:o2:branch', { class: 'knowledge', visibility: 'ORGANIZATION', ...O2 });
  await memory('uo:k:solo', { class: 'knowledge', visibility: 'ORGANIZATION', ...SOLO });
  for (const [name, role] of [['k:o1:item-rw', 'read-write'], ['k:o1:item-r', 'read'], ['k:o2:linked', 'read']] as const) {
    await db.agentMemoryItem.create({ data: { id: generateId(), agentId: agentA.id, memoryId: memories[name]!.id, role } });
  }

  // Groups: free-standing and made in app1, each with one MemoryMember.
  await memory('g:o1', { class: 'group', visibility: 'GROUP', ...O1 });
  await memory('g:o1:in-app1', { class: 'group', visibility: 'GROUP', appId: app1.appId, ...O1 });
  await db.memoryMember.create({ data: { memoryId: memories['g:o1']!.id, userId: users['o1-reader'], role: 'writer' } });
  await db.memoryMember.create({ data: { memoryId: memories['g:o1:in-app1']!.id, userId: users['app-member'], role: 'reader' } });

  // Personal and private: free-standing (org-anchored, and solo's person-owned) and made in app1; one writer share.
  await memory('p:free:o1', { class: 'personal', userId: users['o1-contrib'], ...O1 });
  await memory('p:free:solo', { class: 'personal', userId: users.solo, ...SOLO });
  await memory('p:in-app1', { class: 'personal', userId: users['o1-contrib'], appId: app1.appId, userMemoryOfAgentId: agentA.id, ...O1 });
  // Two rows that only the App-scoping rules of a strict owner's memory decide (#1503 isolation, the subscription
  // check): o1-contrib's personal memory made in the uninstalled App, and one of an Agent they hold no subscription to.
  await memory('p:in-app-gone', { class: 'personal', userId: users['o1-contrib'], appId: appGone.appId, userMemoryOfAgentId: agentA.id, ...O1 });
  await memory('p:in-app1:no-sub', { class: 'personal', userId: users['o1-contrib'], appId: app1.appId, userMemoryOfAgentId: agentPub.id, ...O1 });
  await memory('pv:free:o1', { class: 'private', userId: users['o1-contrib'], ...O1 });
  await memory('pv:in-app1', { class: 'private', userId: users['o1-contrib'], appId: app1.appId, userMemoryOfAgentId: agentA.id, ...O1 });
  await db.memoryShare.create({ data: { memoryId: memories['p:in-app1']!.id, granteeId: users['o1-reader'], grantorId: users['o1-contrib'], role: 'writer' } });

  // App class: app1's team space, a Worker's working memory, a session memory, a row carrying app1's id under O2
  // (a foreign-tenant row), and solo's App's team space.
  await memory('app:team:app1', { class: 'app', appId: app1.appId, sharedMemoryOfAgentId: agentA.id, ...O1 });
  await memory('app:worker:app1', { class: 'app', appId: app1.appId, ...O1 });
  await memory('app:session:app1', { class: 'app', appId: app1.appId, userMemoryOfAgentId: agentA.id, ...O1 });
  await memory('app:foreign-tenant', { class: 'app', appId: app1.appId, ...O2 });
  await memory('app:team:solo-app', { class: 'app', appId: soloApp.appId, sharedMemoryOfAgentId: agentSolo.id, ...SOLO });

  // app1's install memory.
  await memory('install:app1', { class: 'system', appId: app1.appId, installOfAgentId: agentA.id, isInstallMemory: true, ...O1 });

  // A Worker of app1 held by o1-contrib, with a bound session; an App-key session of app1 for o1-contrib.
  const worker = await db.worker.create({
    data: {
      ...WORKER_SIGNATURE_DEFAULTS, appId: app1.appId, agentId: agentA.id, name: 'gp-worker', slug: 'gp-worker',
      memoryId: memories['app:worker:app1']!.id, heldByUserId: users['o1-contrib'], heldAt: new Date(),
    },
  });
  const workerSession = await db.session.create({ data: { id: generateId(), appId: app1.appId, workerId: worker.id, agentId: agentA.id, userId: users['o1-contrib'] } });
  const keySession = await db.session.create({
    data: { id: generateId(), appId: app1.appId, agentId: agentA.id, userId: users['o1-contrib'], memoryId: memories['app:session:app1']!.id },
  });

  // memory.read grants held by app1 (#5321, #5412): whole, branch-only, and the organization form (runs only).
  const grantWorld = { appId: app1.appId, userId: users['o2-contrib'] } as World;
  const grant = (issuer: string, values: Record<string, unknown>) => insertGrantUnguarded(grantWorld, {
    user_id: null, grantee_app_id: app1.appId, issuer_user_id: issuer, action: 'memory.read', action_values: values,
    activated_at: raw(DB_NOW), verification_kind: 'PASSKEY', verified_by: issuer,
  } as never);
  await grant(users['o2-contrib']!, { memory: memories['k:o2:granted']!.id });
  await grant(users['o2-contrib']!, { memory: memories['k:o2:branch']!.id, branch: 'b' });
  await grant(users['o1-owner']!, { memory: o1.id });

  // ── Callers, built by the auth layer ──
  callers.anon = await resolveAuthContext(req({}), db);
  for (const name of ['padmin', 'o1-owner', 'o1-admin', 'o1-contrib', 'o1-reader', 'o1-departed', 'o2-contrib', 'app-member', 'nobody', 'solo']) {
    callers[name] = await resolveAuthContext(bearer(await userKey(users[name]!)), db);
  }
  // A person with an active App selection, pinned as hadron_set_active_app pins it.
  const selected = await resolveAuthContext(bearer(await userKey(users['o1-contrib']!)), db);
  const resolved = await resolveAppIdentifier('hrn:app:gp-o1:app1', users['o1-contrib']!, db);
  if (resolved.kind !== 'resolved') throw new Error(`fixture: app1 not selectable by o1-contrib (${resolved.kind})`);
  callers['o1-contrib+app1'] = { ...selected, appId: resolved.app.id, organizationId: resolved.app.organizationId ?? undefined };
  callers['o1-contrib+worker-session'] = await resolveAuthContext(
    bearer(await userKey(users['o1-contrib']!), { 'x-hadron-session': workerSession.id }), db);
  callers['key:app1'] = await resolveAuthContext(bearer(app1.rawKey), db);
  callers['key:app1+session'] = await resolveAuthContext(bearer(app1.rawKey, { 'x-hadron-session': keySession.id }), db);
  callers['key:app2'] = await resolveAuthContext(bearer(app2.rawKey), db);
  callers['key:app-gone'] = await resolveAuthContext(bearer(appGone.rawKey), db);
  callers['key:solo-app'] = await resolveAuthContext(bearer(soloApp.rawKey), db);
  callers['run:app1:o1-contrib'] = runAuthContext({ id: generateId(), appId: app1.appId, userId: users['o1-contrib']!, organizationId: o1.id });
  callers['run:app1:userless'] = runAuthContext({ id: generateId(), appId: app1.appId, userId: null, organizationId: o1.id });
  const imp = await db.impersonationSession.create({
    data: { id: generateId(), adminUserId: users.padmin!, targetUserId: users['o1-reader']!, organizationId: o1.id, expiresAt: new Date(Date.now() + 3_600_000) },
  });
  const impToken = await signJwt({ sub: users['o1-reader'], roles: [], imp: { sid: imp.id, act: users.padmin, org: o1.id } } as never, { expiresIn: '1h' });
  callers['imp:padmin>o1-reader'] = await resolveAuthContext(bearer(impToken), db);

  // The fixture is only as good as its callers: each must have resolved to the shape it is named for.
  const shape = (a: AuthContext) => [a.userId ? 'U' : '', a.appId ? 'A' : '', a.appKeyId ? 'K' : '', a.sessionId ? 'S' : '', a.impersonation ? 'I' : '', a.clientId?.startsWith('run:') ? 'R' : ''].join('');
  const shapes = Object.fromEntries(Object.entries(callers).map(([n, a]) => [n, shape(a)]));
  expect(shapes).toEqual({
    anon: '', padmin: 'U', 'o1-owner': 'U', 'o1-admin': 'U', 'o1-contrib': 'U', 'o1-reader': 'U', 'o1-departed': 'U',
    'o2-contrib': 'U', 'app-member': 'U', nobody: 'U', solo: 'U', 'o1-contrib+app1': 'UA', 'o1-contrib+worker-session': 'US',
    'key:app1': 'AK', 'key:app1+session': 'AKS', 'key:app2': 'AK', 'key:app-gone': 'AK', 'key:solo-app': 'AK',
    'run:app1:o1-contrib': 'UAR', 'run:app1:userless': 'AR', 'imp:padmin>o1-reader': 'UI',
  });
  expect(callers.padmin!.roles).toContain('ADMIN');
}

// ── The decisions ────────────────────────────────────────────────────────────────────────────────────────────────────

/** A fresh GraphQL context per call, as the composition builds it: no request memo carries over between cells. */
function gctx(auth: AuthContext, extra: Partial<Context> = {}): Context {
  const human = portalHumanUserId(auth);
  return { db, ...auth, credentialStatus: 'authenticated', ...(human ? { portalHumanUserId: human } : {}), ...extra } as unknown as Context;
}

/** A refusal's stable code (never its message, which may carry ids). */
function code(err: unknown): string {
  if (err instanceof GraphQLError) return String(err.extensions?.code ?? 'GRAPHQL_ERROR');
  const c = (err as { code?: unknown })?.code;
  if (typeof c === 'string') return c;
  return `ERR:${(err as Error)?.name ?? 'unknown'}`;
}
const yn = (v: boolean): string => (v ? 'Y' : '-');
async function attempt(ok: string, run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return ok;
  } catch (err) {
    return code(err);
  }
}

async function decide(callerName: string, auth: AuthContext, memoryName: string, batch: Set<string>, mcpList: string[] | null, gqlList: Set<string>): Promise<Row> {
  const { id, urn } = memories[memoryName]!;
  const row = await db.memory.findUniqueOrThrow({ where: { id }, select: MEMORY_RECORD_GATE_SELECT });
  const eA = auth.userId
    ? await (async () => {
      try {
        const r = await (resolvers.Query as any).effectiveAccess(null, { user: auth.userId, resource: `hrn:mem:${urn}` }, gctx(auth));
        return [r.canRead ? 'r' : '-', r.canWrite ? 'w' : '-', r.canManage ? 'm' : '-', r.canDelete ? 'd' : '-'].join('');
      } catch (err) {
        return code(err);
      }
    })()
    : '.';
  void callerName;
  return {
    mR: yn(await canReadMemory(db, auth, id)),
    mRx: yn(await canReadMemory(db, auth, id, EXPLICIT_REF)),
    mW: yn(await canWriteToMemory(db, auth, id, EXPLICIT_REF)),
    mF: yn(batch.has(id)),
    mL: mcpList === null ? '*' : yn(mcpList.includes(id)),
    gN: yn((await gqlAccessibleMemoryIds(gctx(auth), id)).includes(id)),
    gL: yn(gqlList.has(id)),
    gRec: yn(await canReadMemoryRecord(gctx(auth), row)),
    gW: await attempt('W', () => requireMemoryWriteAccess(gctx(auth), id)),
    gWp: await attempt('W', () => requireMemoryWriteAccess(gctx(auth, { installWritePreflight: true }), id)),
    gM: await attempt('M', () => requireMemoryManageAccess(gctx(auth), row, 'ADMIN')),
    eA,
  };
}

type Table = Map<string, Row>; // key: `${caller} | ${memory}`
const cellKey = (caller: string, mem: string) => `${caller} | ${mem}`;
const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0); // code-unit order: no collation dependence

async function buildTable(): Promise<Table> {
  const table: Table = new Map();
  const allIds = Object.values(memories).map((m) => m.id);
  for (const callerName of Object.keys(callers).sort(byCode)) {
    const auth = callers[callerName]!;
    const batch = await filterReadableMemoryIds(db, auth, allIds);
    const mcpList = await mcpAccessibleMemoryIds(db, auth);
    const filter = (await memoryAccessFilter(gctx(auth))) as { memoryId: { in: string[] } };
    const gqlList = new Set(filter.memoryId.in);
    for (const memoryName of Object.keys(memories).sort(byCode)) {
      table.set(cellKey(callerName, memoryName), await decide(callerName, auth, memoryName, batch, mcpList, gqlList));
    }
  }
  return table;
}

function render(table: Table): string {
  const lines = [
    '# #6153 memory access gate decisions: caller | memory | one token per column. Generated by accessGateDecisions6153.test.ts;',
    '# regenerate with ACCESS_GATE_GOLDEN_WRITE=1 only after a decision change was judged intended.',
    `# columns: ${COLUMNS.join(' ')}`,
  ];
  for (const key of [...table.keys()].sort(byCode)) {
    const row = table.get(key)!;
    lines.push(`${key} | ${COLUMNS.map((c) => `${c}=${row[c]}`).join(' ')}`);
  }
  return `${lines.join('\n')}\n`;
}

function parse(text: string): Table {
  const table: Table = new Map();
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(' | ');
    const cells = Object.fromEntries(parts[2]!.split(' ').map((kv) => kv.split('='))) as Row;
    table.set(cellKey(parts[0]!, parts[1]!), cells);
  }
  return table;
}

/** Every changed cell as `caller × memory × column: expected X, got Y`, plus rows present on one side only. */
function diff(expected: Table, actual: Table): string[] {
  const out: string[] = [];
  for (const key of [...new Set([...expected.keys(), ...actual.keys()])].sort(byCode)) {
    const e = expected.get(key);
    const a = actual.get(key);
    const [caller, mem] = key.split(' | ');
    if (!e) { out.push(`${caller} × ${mem}: row not in the golden`); continue; }
    if (!a) { out.push(`${caller} × ${mem}: golden row not produced`); continue; }
    for (const c of COLUMNS) if (e[c] !== a[c]) out.push(`${caller} × ${mem} × ${c}: expected ${e[c]}, got ${a[c]}`);
  }
  return out;
}

// ── Cross-checks: what the repo states, each failure naming its cell ─────────────────────────────────────────────────

/**
 * Cells where a stated agreement does not hold TODAY, each found and explained from the code. A check fails on any
 * violation not listed here AND on a listed exception that no longer occurs, so the list cannot go stale silently.
 * Keys: `<check> | <caller> | <memory>`.
 */
const EXCEPTIONS: Record<string, string> = {};
function except(reason: string, check: string, callerNames: string[], memoryNames: string[]): void {
  for (const c of callerNames) for (const m of memoryNames) EXCEPTIONS[`${check} | ${c} | ${m}`] = reason;
}
const NO_USER_PRINCIPALS = ['key:app1', 'key:app1+session', 'key:app2', 'key:app-gone', 'key:solo-app', 'run:app1:userless'];
const PUBLIC_KNOWLEDGE = ['k:o1:public', 'k:o2:public'];
const CONTRIB_STRICT = ['p:free:o1', 'p:in-app1', 'pv:free:o1', 'pv:in-app1'];
const PUBLIC_POINT_ONLY =
  'PUBLIC knowledge is read point-only by a principal with no user (#3306, ruling 0104): canReadMemoryRow ends with ' +
  'publicKnowledgeAmong, and GraphQL admits only NAMED PUBLIC targets ("never a global lookup"), so no list enumerates it';
except(PUBLIC_POINT_ONLY, 'mcp-list=point', NO_USER_PRINCIPALS, PUBLIC_KNOWLEDGE);
except(PUBLIC_POINT_ONLY, 'gql-list=point', NO_USER_PRINCIPALS, PUBLIC_KNOWLEDGE);
const PERSONAL_FREE_MAP =
  'MCP getAccessibleMemoryIds is getMemoryAccess (plus the personal-key ids), and that map is personal-free and ' +
  'holding-free by design ("the map is personal-free"; readsOwnNoAppHolding is "never an access-map entry"): MCP listings ' +
  'add the owner\'s own strict memories by their own query';
except(PERSONAL_FREE_MAP, 'mcp-list=point', ['o1-contrib', 'o1-contrib+app1', 'o1-contrib+worker-session'], CONTRIB_STRICT);
except(PERSONAL_FREE_MAP, 'mcp-list=point', ['o1-contrib', 'o1-contrib+worker-session'], ['p:in-app-gone', 'p:in-app1:no-sub']);
except(PERSONAL_FREE_MAP, 'mcp-list=point', ['o1-contrib+app1'], ['p:in-app1:no-sub']);
except(PERSONAL_FREE_MAP, 'mcp-list=point', ['run:app1:o1-contrib'], ['p:free:o1', 'p:in-app1']);
except('A selection focuses MCP DISCOVERY only: without an explicit reference canReadMemoryRow evaluates a strict owner\'s ' +
  'memory against the selected App (#1503, strictOwnerCallAppId), so a row of another App is refused (mRx admits it, ' +
  'directMemoryOwner). The GraphQL node gate applies no selection to a direct user ("a selection never narrows", cor:acl:020:01)',
  'gql-read=mcp-read', ['o1-contrib+app1'], ['p:in-app-gone']);
except('KNOWN-6: the GraphQL node gate\'s user branch admits every personal/private row with userId = the caller ' +
  '(ownAndHoldings), and for a run principal filters only PRIVATE rows through MCP\'s gate; MCP refuses a run the owner\'s ' +
  'personal memory of another App (isolation) or of an Agent with no active subscription',
  'gql-read=mcp-read', ['run:app1:o1-contrib'], ['p:in-app-gone', 'p:in-app1:no-sub']);
except(PERSONAL_FREE_MAP, 'mcp-list=point', ['solo'], ['p:free:solo']);
except(PERSONAL_FREE_MAP, 'mcp-list=point', ['o1-contrib', 'o1-contrib+app1'], ['k:o1:holding']);
except(
  'MCP never runs its gate for an anonymous caller (/mcp answers 401, server.401.test.ts), so its row gate has no ' +
  'anonymous arm; GraphQL\'s last branch of getAccessibleMemoryIds serves PUBLIC, App-less, ownerless memories to anyone',
  'gql-read=mcp-read', ['anon'], PUBLIC_KNOWLEDGE,
);
except(
  'MCP\'s row gate loads the row by id and never reads deletedAt (the platform-admin shortcut admits it); MCP doors ' +
  'resolve a ref to a LIVE memory before they ask. The GraphQL node gate filters deletedAt: null itself',
  'gql-read=mcp-read', ['padmin'], ['k:o1:deleted'],
);
// KNOWN, NOT JUDGED HERE (see the block at the top of this file): GraphQL and MCP disagree.
except('KNOWN-1: a #778 MemoryShare is honoured by GraphQL (granteeShareAccess) and has no arm in MCP\'s gates',
  'gql-read=mcp-read', ['o1-reader'], ['p:in-app1']);
except('KNOWN-1: a #778 MemoryShare is honoured by GraphQL (granteeShareAccess) and has no arm in MCP\'s gates',
  'gql-write=mcp-write', ['o1-reader'], ['p:in-app1']);
except('KNOWN-2: a chat holding\'s creator writes it through GraphQL (requireMemoryWriteAccess "creator-scoped" arm); ' +
  'MCP canWriteToMemory has no creator arm (the access map never holds a holding)', 'gql-write=mcp-write', ['o1-contrib', 'o1-contrib+worker-session'], ['k:o1:holding']);
except('KNOWN-3: a worker-bound session of the holding\'s creator reads it through GraphQL (the user branch\'s createdBy clause ' +
  'excludes only run principals); MCP readsOwnNoAppHolding refuses any bound session (cor:agt:050:08)',
  'gql-read=mcp-read', ['o1-contrib+worker-session'], ['k:o1:holding']);
except('KNOWN-4: an impersonation reaches requireMemoryWriteAccess\'s user path, which checks no impersonation for a group ' +
  '(getOrgWritableMemoryIds) or a share (granteeShareAccess); the read-only impersonation plugin refuses every mutation ' +
  'before a door runs, and MCP refuses impersonation at init', 'gql-write=mcp-write', ['imp:padmin>o1-reader'], ['g:o1', 'p:in-app1']);
except('KNOWN-5: effectiveAccess grants an org ADMIN/OWNER FULL on App-scoped knowledge ("they bypass those gates on the ' +
  'enforced side too"), but only a PLATFORM role bypasses them: the node gate and requireMemoryWriteAccess (#653 branch) refuse',
  'audit-read=gql-read', ['o1-admin', 'o1-owner'], ['k:o1:in-app1', 'k:o1:in-app-gone']);
except('effectiveAccess does not model the creator-scoped holding read and under-reports it on purpose ("under-reporting ' +
  'a holding owner is the safe direction", memoryGrants)', 'audit-read=gql-read', ['o1-contrib'], ['k:o1:holding']);
except('effectiveAccess reports the #1787 record read of a user-owned Agent\'s definition to a platform admin; the content ' +
  'gate refuses it until #1734 (isWriteBeyondRead: a write beyond read, #2206)', 'audit-read=gql-read', ['padmin'], ['sys:agentSolo']);
except('an explicit MemoryMember reader grant (cor:acl:010:01): membership in the group, not in the organization',
  'outsider-no-read', ['app-member'], ['g:o1:in-app1']);
except('the record only, through the AppMember fast path of canReadMemoryRecord (#982): an App\'s own member opens an ' +
  'App-scoped memory\'s RECORD; its nodes stay refused', 'outsider-no-read', ['app-member'], ['k:o1:in-app1']);
// app-member is a member of app1 and of no organization: what it reads of O1 it reads as a PARTICIPANT of the App.
except('participation in the App, not membership in its organization: an App member at any role reads and writes the ' +
  'App\'s TEAM SPACE (#1003 getAppTeamSpaceAccess, #1196 participantTeamSpaceFolds)', 'outsider-no-read', ['app-member'], ['app:team:app1']);
except('participation in the App: the own system memory of every Agent installed and licensed in an App the user ' +
  'participates in, READ only (#2206 case 3, participantSystemMemoryFolds)', 'outsider-no-read', ['app-member'], ['sys:agentA']);
except('participation in the App: a live App\'s install memory is read by the App\'s participants and written by its ' +
  'managers alone (#2044, installMemoryAudience, cor:agt:040:06)', 'outsider-no-read', ['app-member'], ['install:app1']);
except('a personal App key (#6055, personalAppKeyReadIds): the key of the owner\'s own person-owned App reads the owner\'s ' +
  'personal reach, READ only', 'free-strict-owner-only', ['key:solo-app'], ['p:free:solo']);

type Check = { name: string; holds: (caller: string, mem: string, row: Row) => boolean };

const PLAIN_USERS = ['padmin', 'o1-owner', 'o1-admin', 'o1-contrib', 'o1-reader', 'o1-departed', 'o2-contrib', 'app-member', 'nobody', 'solo'];
const READ_COLUMNS: Column[] = ['mR', 'mRx', 'mF', 'gN', 'gRec'];
const reads = (row: Row) => READ_COLUMNS.some((c) => row[c] === 'Y') || row.mL === 'Y' || row.gL === 'Y';
const writes = (row: Row) => row.mW === 'Y' || row.gW === 'W' || row.gWp === 'W';
/** Callers with no membership in O1: a member of O2, a user with none, an App member with none, O2's App key. */
const OUTSIDERS_OF_O1 = ['o2-contrib', 'nobody', 'app-member', 'key:app2'];
/** O1's memories that are not PUBLIC, by the seeded rows' owner and visibility (every class, whatever the name). */
const o1NonPublicMemories = (): string[] =>
  Object.keys(memories).filter((m) => memories[m]!.organizationId === ids.o1 && memories[m]!.visibility !== 'PUBLIC').sort(byCode);

function checks(table: Table): Check[] {
  const ownerOf: Record<string, string> = { 'p:free:o1': 'o1-contrib', 'pv:free:o1': 'o1-contrib', 'p:free:solo': 'solo' };
  const o1Judged = new Set(o1NonPublicMemories());
  return [
    // The MCP batch form is the row gate over many ids: it must answer exactly as the point gate.
    { name: 'mcp-batch=point', holds: (_c, _m, r) => r.mF === r.mR },
    // A memory readable singly is in the MCP list and the reverse ('*' is the admin "all" marker).
    { name: 'mcp-list=point', holds: (_c, _m, r) => r.mL === '*' || r.mL === r.mR },
    // The GraphQL node gate, point form and list filter, answer the same predicate.
    { name: 'gql-list=point', holds: (_c, _m, r) => r.gL === r.gN },
    // GraphQL and MCP agree on reading a memory's content and on writing it, for the same principal.
    { name: 'gql-read=mcp-read', holds: (_c, _m, r) => r.gN === r.mR },
    { name: 'gql-write=mcp-write', holds: (_c, _m, r) => (r.gW === 'W') === (r.mW === 'Y') },
    // The audit explains the gate (#362: "READ there but Forbidden in a per-kind query means the gate drifted"): for a
    // person acting as themself, effectiveAccess' read answer is the node-content gate's.
    {
      name: 'audit-read=gql-read',
      holds: (c, _m, r) => !PLAIN_USERS.includes(c) || (r.eA.startsWith('r')) === (r.gN === 'Y'),
    },
    // A soft-deleted membership never authorizes: the departed ADMIN answers exactly as a user with no membership.
    { name: 'departed=nobody', holds: (c, m, r) => c !== 'o1-departed' || JSON.stringify(r) === JSON.stringify(table.get(cellKey('nobody', m))) },
    // An outsider never reads a non-PUBLIC memory of another organization: every memory whose seeded row is O1's.
    {
      name: 'outsider-no-read',
      holds: (c, m, r) => !OUTSIDERS_OF_O1.includes(c) || !o1Judged.has(m) || !reads(r),
    },
    // A free-standing personal/private memory is its owner's alone (the owner acting as themself or through their own App selection, session or run).
    {
      name: 'free-strict-owner-only',
      holds: (c, m, r) => !(m in ownerOf) || (!reads(r) && !writes(r)) || callers[c]!.userId === users[ownerOf[m]!] && !callers[c]!.impersonation,
    },
  ];
}

function crossCheck(table: Table): { unexplained: string[]; stale: string[] } {
  const found = new Set<string>();
  const unexplained: string[] = [];
  for (const check of checks(table)) {
    for (const [key, row] of table) {
      const [caller, mem] = key.split(' | ') as [string, string];
      if (check.holds(caller, mem, row)) continue;
      const ex = `${check.name} | ${caller} | ${mem}`;
      found.add(ex);
      if (!(ex in EXCEPTIONS)) unexplained.push(`${ex}: ${COLUMNS.map((c) => `${c}=${row[c]}`).join(' ')}`);
    }
  }
  const stale = Object.keys(EXCEPTIONS).filter((ex) => !found.has(ex));
  return { unexplained, stale };
}

// ── The test ─────────────────────────────────────────────────────────────────────────────────────────────────────────

let table: Table;

beforeAll(async () => {
  await seedWorld();
  table = await buildTable();
}, 600_000);

afterAll(async () => {
  await cleanDb(db);
});

describe('#6153 the memory access gate, every decision pinned', () => {
  it('the golden can only be rewritten on purpose, and never under CI', () => {
    if (process.env[GOLDEN_WRITE_ENV] && process.env.CI) {
      throw new Error(`${GOLDEN_WRITE_ENV} is refused under CI: the golden is regenerated by a person, locally, after judging the change.`);
    }
  });

  it('every cell matches the golden', () => {
    const text = render(table);
    if (process.env[GOLDEN_WRITE_ENV] === '1' && !process.env.CI) writeFileSync(GOLDEN_PATH, text);
    const changed = diff(parse(readFileSync(GOLDEN_PATH, 'utf8')), table);
    expect(changed, `${changed.length} cells changed:\n${changed.join('\n')}`).toEqual([]);
  });

  it('the stated invariants hold, with every exception named and explained', () => {
    // 'outsider-no-read' judges every non-PUBLIC memory O1 owns, of every class: the list is the seeded rows', and a
    // memory added to the world under O1 changes it here.
    expect(o1NonPublicMemories()).toEqual([
      'app:session:app1', 'app:team:app1', 'app:worker:app1', 'g:o1', 'g:o1:in-app1', 'install:app1', 'k:o1:deleted',
      'k:o1:holding', 'k:o1:in-app-gone', 'k:o1:in-app1', 'k:o1:item-r', 'k:o1:item-rw', 'k:o1:org', 'p:free:o1',
      'p:in-app-gone', 'p:in-app1', 'p:in-app1:no-sub', 'pv:free:o1', 'pv:in-app1', 'sys:agentA', 'sys:agentPub',
    ]);
    const { unexplained, stale } = crossCheck(table);
    expect(unexplained, `unexplained:\n${unexplained.join('\n')}`).toEqual([]);
    expect(stale, `exceptions that no longer occur:\n${stale.join('\n')}`).toEqual([]);
  });
});
