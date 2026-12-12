/**
 * #6153: the seeded world and the decision table of the memory access gate pin (`accessGateDecisions6153.test.ts`),
 * moved here unchanged so that further pins of the gate (the register of access rules, `coreAccessRules6153.test.ts`, and
 * the partial table with the memory-only rules, `accessGateMemoryOnly6153.test.ts`) reuse the same world and the same
 * decisions. What the world holds and what each column means is written in the pin's header.
 */
import { randomBytes } from 'node:crypto';
import type { Request } from 'express';
import { expect } from 'vitest';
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

export const COLUMNS = ['mR', 'mRx', 'mW', 'mF', 'mL', 'gN', 'gL', 'gRec', 'gW', 'gWp', 'gM', 'eA'] as const;
export type Column = (typeof COLUMNS)[number];
export type Row = Record<Column, string>;

// ── The world ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Stable names → generated ids. Nothing generated reaches the table: rows are keyed by these names. */
export const users: Record<string, string> = {};
/** `organizationId` and `visibility` are the seeded row's own: a cross-check reads them, never a fixture's name. */
export const memories: Record<string, { id: string; urn: string; organizationId: string | null; visibility: string | null }> = {};
export const ids: Record<string, string> = {};
/** Each caller's credential, resolved into the context the gate receives. */
export const callers: Record<string, AuthContext> = {};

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

export async function seedWorld(): Promise<void> {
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

  // Personal and private: free-standing (org-anchored, and solo's person-owned) and made in app1; one writer share and
  // one reader share.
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
  // A `reader` share beside the `writer` one (hadron-server#6153 follow-up, gate-pin mutant gp-08): the same grantee
  // reads this memory and may not write it, so the table tells the share's two roles apart (granteeShareAccess'
  // `requireWrite` check). A memory of its own, so no cell of the memories above changes.
  await memory('p:free:o1:reader-share', { class: 'personal', userId: users['o1-contrib'], ...O1 });
  await db.memoryShare.create({ data: { memoryId: memories['p:free:o1:reader-share']!.id, granteeId: users['o1-reader'], grantorId: users['o1-contrib'], role: 'reader' } });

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

  // ── The App fold's installs (hadron-server#6153 S4, the pins before the fold moves to `platform`) ──
  // New Agents, Apps and people only, each with its own system memory, so no cell of a memory or caller above changes:
  // - app-x (O1) installs three Agents in this order: agent-x of O2 (a cross-organization install, licensed by an
  //   AgentOrgGrant of O1), agent-z of O1 (a second installed Agent, same organization), agent-y of O2 (a third, cross-
  //   organization with no grant: unlicensed). Its participants read the system memory of every licensed Agent
  //   (participantSystemMemoryFolds); a key of app-x reads its first Agent's only (getAppMemoryAccess's primary).
  //   x-member is an AppMember of app-x and an O1 READER: a participant by its member row alone.
  // - po-app is po-owner's own App (person-owned; po-owner is an O1 READER) installing two ORGANIZATION Agents of O1:
  //   agent-po, licensed by po-owner's subscription (the text licence of #1148, ruling 0235), and agent-po2, held by no
  //   subscription (unlicensed). po-member-in (an O1 READER) and po-member-out (no organization) are its members: the
  //   text of an organization's Agent is read only by a current member of that organization.
  const T0 = Date.now() - 60_000;
  const agentX = await db.agent.create({ data: { id: generateId(), name: 'agent-x', urn: 'gp-o2:agent-x', organizationId: o2.id, visibility: 'ORGANIZATION' } });
  const agentZ = await db.agent.create({ data: { id: generateId(), name: 'agent-z', urn: 'gp-o1:agent-z', organizationId: o1.id, visibility: 'ORGANIZATION' } });
  const agentY = await db.agent.create({ data: { id: generateId(), name: 'agent-y', urn: 'gp-o2:agent-y', organizationId: o2.id, visibility: 'ORGANIZATION' } });
  const agentPo = await db.agent.create({ data: { id: generateId(), name: 'agent-po', urn: 'gp-o1:agent-po', organizationId: o1.id, visibility: 'ORGANIZATION' } });
  const agentPo2 = await db.agent.create({ data: { id: generateId(), name: 'agent-po2', urn: 'gp-o1:agent-po2', organizationId: o1.id, visibility: 'ORGANIZATION' } });
  for (const [name, agent, owner] of [
    ['sys:agentX', agentX, O2], ['sys:agentZ', agentZ, O1], ['sys:agentY', agentY, O2], ['sys:agentPo', agentPo, O1], ['sys:agentPo2', agentPo2, O1],
  ] as const) {
    const id = await memory(name, { class: 'system', ...owner });
    await db.agent.update({ where: { id: agent.id }, data: { systemMemoryId: id } });
  }
  const appX = await appWithKey('app-x', { urn: 'gp-o1:app-x', organizationId: o1.id });
  for (const [i, agent] of [agentX, agentZ, agentY].entries()) {
    await db.appAgent.create({ data: { appId: appX.appId, agentId: agent.id, createdAt: new Date(T0 + i * 1000) } });
  }
  await db.agentOrgGrant.create({ data: { orgId: o1.id, agentId: agentX.id, activatedAt: new Date() } });
  await db.orgMember.create({ data: { organizationId: o1.id, userId: await user('x-member'), role: 'READER' } });
  await db.appMember.create({ data: { appId: appX.appId, userId: users['x-member']!, role: 'member' } });
  await db.orgMember.create({ data: { organizationId: o1.id, userId: await user('po-owner'), role: 'READER' } });
  await db.orgMember.create({ data: { organizationId: o1.id, userId: await user('po-member-in'), role: 'READER' } });
  await user('po-member-out');
  const poApp = await appWithKey('po-app', { urn: 'gp-po:po-app', ownerUserId: users['po-owner'] });
  for (const [i, agent] of [agentPo, agentPo2].entries()) {
    await db.appAgent.create({ data: { appId: poApp.appId, agentId: agent.id, createdAt: new Date(T0 + i * 1000) } });
  }
  await db.agentSubscription.create({ data: { userId: users['po-owner']!, agentId: agentPo.id, activatedAt: new Date() } });
  for (const name of ['po-member-in', 'po-member-out']) {
    await db.appMember.create({ data: { appId: poApp.appId, userId: users[name]!, role: 'member' } });
  }

  // ── Callers, built by the auth layer ──
  callers.anon = await resolveAuthContext(req({}), db);
  for (const name of [
    'padmin', 'o1-owner', 'o1-admin', 'o1-contrib', 'o1-reader', 'o1-departed', 'o2-contrib', 'app-member', 'nobody', 'solo',
    'x-member', 'po-owner', 'po-member-in', 'po-member-out',
  ]) {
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
  callers['key:app-x'] = await resolveAuthContext(bearer(appX.rawKey), db);
  callers['key:po-app'] = await resolveAuthContext(bearer(poApp.rawKey), db);
  // A worker session bound through the MCP REQUEST session (#2123): the user's transport was initialized with no session
  // and this request presents the worker's, so the transport sets `auth.requestSession` and leaves `auth.sessionId`
  // unset (`composition/mcp/transportRegistry.ts`); the gate reads it through `mcpRequestSessionContext`.
  callers['o1-contrib+mcp-request-session'] = { ...callers['o1-contrib']!, requestSession: { sessionId: workerSession.id, refused: false } };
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
    'x-member': 'U', 'po-owner': 'U', 'po-member-in': 'U', 'po-member-out': 'U', 'key:app-x': 'AK', 'key:po-app': 'AK',
    'o1-contrib+mcp-request-session': 'U',
  });
  expect(callers['o1-contrib+mcp-request-session']!.requestSession?.sessionId).toBe(workerSession.id);
  expect(callers.padmin!.roles).toContain('ADMIN');
}

// ── The decisions ────────────────────────────────────────────────────────────────────────────────────────────────────

/** A fresh GraphQL context per call, as the composition builds it: no request memo carries over between cells. */
export function gctx(auth: AuthContext, extra: Partial<Context> = {}): Context {
  const human = portalHumanUserId(auth);
  return { db, ...auth, credentialStatus: 'authenticated', ...(human ? { portalHumanUserId: human } : {}), ...extra } as unknown as Context;
}

/** A refusal's stable code (never its message, which may carry ids). */
export function code(err: unknown): string {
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

export async function decide(auth: AuthContext, memoryName: string, batch: Set<string>, mcpList: string[] | null, gqlList: Set<string>): Promise<Row> {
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

export type Table = Map<string, Row>; // key: `${caller} | ${memory}`
export const cellKey = (caller: string, mem: string) => `${caller} | ${mem}`;
export const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0); // code-unit order: no collation dependence

export async function buildTable(): Promise<Table> {
  const table: Table = new Map();
  const allIds = Object.values(memories).map((m) => m.id);
  for (const callerName of Object.keys(callers).sort(byCode)) {
    const auth = callers[callerName]!;
    const batch = await filterReadableMemoryIds(db, auth, allIds);
    const mcpList = await mcpAccessibleMemoryIds(db, auth);
    const filter = (await memoryAccessFilter(gctx(auth))) as { memoryId: { in: string[] } };
    const gqlList = new Set(filter.memoryId.in);
    for (const memoryName of Object.keys(memories).sort(byCode)) {
      table.set(cellKey(callerName, memoryName), await decide(auth, memoryName, batch, mcpList, gqlList));
    }
  }
  return table;
}

export function render(table: Table): string {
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

export function parse(text: string): Table {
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
export function diff(expected: Table, actual: Table): string[] {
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
