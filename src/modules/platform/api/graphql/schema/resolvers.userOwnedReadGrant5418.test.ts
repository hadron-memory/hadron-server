/**
 * #5418 (hrn:node:hadronmemory.com:specs:cor:acl:140:02 `memory.read` form (b), which names "one or more memories" with no class
 * limit; hrn:node:hadronmemory.com:specs:cor:api:120:03, every surface agrees; hrn:node:hadronmemory.com:specs:cor:dmo:060:22, an
 * attachment gives access to nobody): a `memory.read` grant may name a USER-OWNED knowledge or group memory (`ownerUserId` set).
 * The memory's manager (its owning user) signs it; the App's userless run, and its pure key while the key holds `grant:read`, then
 * read that memory on MCP (`canReadMemory`, `hadron_get_node`, `hadron_find_nodes`) and GraphQL (`memory(ref:)`, `node(ref:)`,
 * `findNodes`, `memories`) alike, through a grant arm in the record gate. Nothing else changes: personal, private, encrypted and
 * per-user holdings stay refused, form (a) never reaches a user-owned memory, a link stays inert, a person gains nothing.
 *
 * Also the pins carried from #5411's seats (the issue's comments): the judge's holder filter (`grantee_app_id`), form (a)'s
 * holding and encryption exclusions, and the signing summary's own-organization check.
 *
 * The grants are ACTIVE rows written around the ceremony (`insertGrantUnguarded`), so these pins judge the READ; the table is
 * append-only, so a case that needs a different grant set uses a memory of its own.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { getAccessibleMemoryIds } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { canReadMemory } from '../../../../core/mcp/access-control.js';
import { createTestableMcpServer } from '../../../../../composition/mcp/server.js';
import type { AuthContext } from '../../../../auth/middleware/auth.js';
import { upsertPlatformActions } from '../../../lib/grants/actions.js';
import { appReadGrantReach, memoryReadTargetRefusal, READ_GRANT_TARGET_SELECT } from '../../../lib/grants/readGrant.js';
import { createPendingGrant, GrantCreateRefusal } from '../../../lib/grants/create.js';
import { requireActionIssuer } from '../../../lib/grants/issuers.js';
import { summaryFor, type GrantRow } from '../../../lib/signing/grantCeremony.js';
import { DB_NOW, raw, insertGrantUnguarded, type World } from '../../../lib/grants/grantFixtures3668.js';
import { testRunAgentId } from '../../../test/runAgent.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

const server = new ApolloServer<Context>({ typeDefs, resolvers });

let org: { id: string; urn: string };
let otherOrg: { id: string; urn: string };
let alice: string; // owns the user-owned memories: their manager, the giver
let bob: string; // an org member and App member who reads none of alice's memories
let carol: string; // takes over a memory, so alice stops reading it
let admin: string; // ADMIN of the App's organization
let app: { id: string; urn: string };
let app2: { id: string; urn: string };
let keyId: string;
let key2Id: string;

const keyAuth = (appId = app.id, appKeyId = keyId): AuthContext => ({ appId, appKeyId, roles: [], clientId: `app:${appId}` } as AuthContext);
const runAuth = (appId = app.id): AuthContext => ({ appId, roles: [], clientId: `run:r5418-${generateId().slice(-8)}` } as AuthContext);
const ctxOf = (auth: AuthContext): Context => ({ db, ...auth } as unknown as Context);

async function gql(auth: AuthContext, query: string, variables: Record<string, unknown> = {}) {
  const res = await server.executeOperation({ query, variables }, { contextValue: ctxOf(auth) });
  if (res.body.kind !== 'single') throw new Error('incremental');
  return res.body.singleResult as { data?: Record<string, any> | null; errors?: Array<{ message: string }> };
}
const MEMORY = `query($ref: ID!) { memory(ref: $ref) { id } }`;
const NODE = `query($ref: ID!) { node(ref: $ref) { id content } }`;
const FIND = `query($mem: [ID!]) { findNodes(filter: { memoryRefs: $mem }) { hits { node { id } } } }`;
const LIST = `query { memories(limit: 200) { items { id } } }`;

/** A user-owned memory of `cls` under alice's user root, with one node whose content is `marker`. */
async function userOwned(cls: 'knowledge' | 'group', marker = `body-${generateId().slice(-8)}`, extra: Record<string, unknown> = {}) {
  const m = await db.memory.create({
    data: { id: generateId(), name: 'u', urn: `alice-${generateId().slice(-8)}:${cls}`, class: cls, visibility: null, ownerUserId: alice, ...extra } as never,
  });
  const n = await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: 'note', name: 'N', content: marker } as never });
  return { m, n, marker, urn: `hrn:node:${m.urn}:note` };
}

/** An ACTIVE `memory.read` grant held by `appId`, given by `issuer`. */
/** The grant-row fields a fixture varies on purpose (BLIND P3): only a revocation, so no option can rewrite the grant itself. */
type GrantRowOverrides = { revoked_at: ReturnType<typeof raw>; revoked_by: string };
async function activeGrant(values: Record<string, unknown>, opts: { appId?: string; issuer?: string; revoked?: GrantRowOverrides } = {}) {
  const appId = opts.appId ?? app.id;
  const issuer = opts.issuer ?? alice;
  return insertGrantUnguarded({ appId, userId: issuer } as World, {
    user_id: null, grantee_app_id: appId, issuer_user_id: issuer, action: 'memory.read', action_values: values,
    activated_at: raw(DB_NOW), verification_kind: 'PASSKEY', verified_by: issuer, ...opts.revoked,
  } as never);
}
async function grantScope(appKeyId: string) {
  await db.$executeRawUnsafe(
    `INSERT INTO app_key_scopes (id, app_key_id, scope, granted_by_user_id) VALUES ($1, $2, 'grant:read', $3)`, generateId(), appKeyId, admin);
}

/**
 * What each surface answers for `auth` about one user-owned memory and its node: true when it serves exactly that memory or node,
 * false ONLY for that surface's documented missing-memory answer (BLIND P2 at 38f53213). Anything else (a GraphQL error, an
 * unexpected tool error or text) throws, so a broken surface can never pass as a denial, nor a stray substring as a hit.
 */
const MCP_GET_MISSING = 'Memory not found.';
const MCP_FIND_MISSING = 'Memory not found or invalid. Use hadron_list_memories to see what is available.';
function unexpected(surface: string, answer: unknown): never {
  throw new Error(`${surface}: neither the served answer nor the documented denial: ${JSON.stringify(answer).slice(0, 400)}`);
}
async function gqlData(auth: AuthContext, query: string, variables: Record<string, unknown> = {}) {
  const r = await gql(auth, query, variables);
  if (r.errors?.length || !r.data) unexpected('graphql', r);
  return r.data!;
}
async function surfaces(auth: AuthContext, x: Awaited<ReturnType<typeof userOwned>>) {
  const ctx = ctxOf(auth);
  const mcp = createTestableMcpServer(auth);
  const text = (r: { content: Array<{ type: string; text: string }> }) => r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');

  const get = await mcp.callTool('hadron_get_node', { urn: x.urn }) as { isError?: boolean; content: Array<{ type: string; text: string }> };
  const getText = text(get);
  const mcpGetNode = !get.isError && getText.includes(`\n${x.urn}\n`) && getText.includes(`ID: ${x.n.id}`) && getText.endsWith(x.marker)
    ? true : get.isError && getText === MCP_GET_MISSING ? false : unexpected('hadron_get_node', get);

  const find = await mcp.callTool('hadron_find_nodes', { memoryUrn: `hrn:mem:${x.m.urn}`, query: '*' }) as { isError?: boolean; content: Array<{ type: string; text: string }> };
  const findText = text(find);
  const mcpFindNodes = !find.isError && findText.includes(`**${x.urn}** (id: ${x.n.id})`)
    // hadron_find_nodes answers a missing memory as a plain (non-error) text result (server.ts, the memoryUrn branch); the
    // tool's contract is text only, so the served and missing answers are both judged on the exact rendered text.
    ? true : !find.isError && findText === MCP_FIND_MISSING ? false : unexpected('hadron_find_nodes', find);

  const rec = (await gqlData(auth, MEMORY, { ref: x.m.id })).memory;
  const record = rec?.id === x.m.id ? true : rec === null ? false : unexpected('memory(ref:)', rec);
  const nd = (await gqlData(auth, NODE, { ref: x.n.id })).node;
  const node = nd?.id === x.n.id && nd.content === x.marker ? true : nd === null ? false : unexpected('node(ref:)', nd);
  const hits: Array<{ node: { id: string } }> = (await gqlData(auth, FIND, { mem: [x.m.id] })).findNodes.hits;
  const findNodes = hits.length === 1 && hits[0].node.id === x.n.id ? true : hits.length === 0 ? false : unexpected('findNodes', hits);

  return {
    mcpGate: await canReadMemory(db as never, auth, x.m.id),
    mcpGetNode, mcpFindNodes,
    nodeSet: (await getAccessibleMemoryIds(ctx, x.m.id)).includes(x.m.id),
    record, node, findNodes,
  };
}
const ALL = { mcpGate: true, mcpGetNode: true, mcpFindNodes: true, nodeSet: true, record: true, node: true, findNodes: true };
const NONE = { mcpGate: false, mcpGetNode: false, mcpFindNodes: false, nodeSet: false, record: false, node: false, findNodes: false };
const listed = async (auth: AuthContext, memoryId: string) =>
  ((await gqlData(auth, LIST)).memories.items as Array<{ id: string }>).some((m) => m.id === memoryId);

beforeEach(async () => {
  await cleanDb(db);
  await upsertPlatformActions(db);
  org = (await createDbOrgAndGraph(db, { orgName: 'uo5418', graphName: 'base' })).org;
  otherOrg = (await createDbOrgAndGraph(db, { orgName: 'uo5418b', graphName: 'base' })).org;
  const person = async (h: string, roles: string[] = []) =>
    (await db.user.create({ data: { id: generateId(), handle: `${h}-${generateId().slice(-6)}`, roles } as never })).id;
  [alice, bob, carol, admin] = [await person('alice'), await person('bob'), await person('carol'), await person('admin')];
  await db.orgMember.create({ data: { organizationId: org.id, userId: alice, role: 'READER' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: bob, role: 'READER' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'ADMIN' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App', urn: `${org.urn}:app` } as never });
  app2 = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App2', urn: `${org.urn}:app2` } as never });
  for (const u of [alice, bob]) await db.appMember.create({ data: { appId: app.id, userId: u, role: 'member' } });
  keyId = (await db.appKey.create({ data: { appId: app.id, keyHash: generateId(), keyPreview: 'k1' } })).id;
  key2Id = (await db.appKey.create({ data: { appId: app2.id, keyHash: generateId(), keyPreview: 'k2' } })).id;
});

describe('the target rule: a user-owned knowledge or group memory may be named (ask 2)', () => {
  it('is no refusal any more; every other refusal stands', async () => {
    for (const cls of ['knowledge', 'group'] as const) {
      const { m } = await userOwned(cls);
      const row = await db.memory.findUniqueOrThrow({ where: { id: m.id }, select: READ_GRANT_TARGET_SELECT });
      expect({ cls, refusal: await memoryReadTargetRefusal(db as never, app.id, row) }).toEqual({ cls, refusal: null });
      expect(await memoryReadTargetRefusal(db as never, app.id, { ...row, isEncrypted: true })).toBe('encrypted');
      expect(await memoryReadTargetRefusal(db as never, app.id, { ...row, userMemoryOfAgentId: generateId() })).toBe('user-holding');
      expect(await memoryReadTargetRefusal(db as never, app.id, { ...row, deletedAt: new Date() })).toBe('deleted');
      expect(await memoryReadTargetRefusal(db as never, app.id, { ...row, class: 'personal', userId: alice })).toBe('strict-owner');
      expect(await memoryReadTargetRefusal(db as never, app.id, { ...row, class: 'private', userId: alice })).toBe('strict-owner');
    }
  });

  it('the creation door takes it, and its owner alone is an eligible signer (issuer check; the reads below use ACTIVE rows)', async () => {
    const { m } = await userOwned('knowledge');
    const create = (values: unknown) => db.$transaction((tx) => createPendingGrant(tx, {
      appId: app.id, requester: { userId: alice, workerId: null, sessionId: null }, holder: { kind: 'app', id: app.id },
      action: 'memory.read', values, reason: 'r', canReadMemory: async () => true,
    } as never)).then(() => 'OK', (e) => e instanceof GrantCreateRefusal ? e.code : String(e));
    expect(await create({ memory: m.id })).toBe('OK');
    const signer = (userId: string, roles: string[] = []) =>
      requireActionIssuer({ db, userId, roles } as unknown as Context, 'memory.read', app.id, { memory: m.id })
        .then(() => 'OK', (e: any) => e?.extensions?.code ?? String(e));
    expect(await signer(alice)).toBe('OK');
    expect(await signer(bob)).not.toBe('OK');
    expect(await signer(admin)).not.toBe('OK');
    const platform = (await db.user.create({ data: { handle: `pa-${generateId().slice(-6)}`, roles: ['ADMIN'] } })).id;
    expect(await signer(platform, ['ADMIN'])).not.toBe('OK');
  });
});

describe('the grant reaches the App on every surface alike (ask 1, cor:api:120:03)', () => {
  it.each(['knowledge', 'group'] as const)('a userless run and a scoped key read a user-owned %s memory on MCP and GraphQL', async (cls) => {
    const x = await userOwned(cls);
    await activeGrant({ memory: x.m.id });
    expect(await surfaces(runAuth(), x)).toEqual(ALL);
    expect(await surfaces(keyAuth(), x)).toEqual(NONE); // no grant:read scope yet: "only keys whose scopes say so"
    await grantScope(keyId);
    expect(await surfaces(keyAuth(), x)).toEqual(ALL);
  });

  it('read only: neither the run nor the key may write it', async () => {
    const x = await userOwned('knowledge');
    await activeGrant({ memory: x.m.id });
    await grantScope(keyId);
    const { canWriteToMemory } = await import('../../../../core/mcp/access-control.js');
    expect(await canWriteToMemory(db as never, runAuth(), x.m.id)).toBe(false);
    expect(await canWriteToMemory(db as never, keyAuth(), x.m.id)).toBe(false);
  });
});

describe('without a counting grant every surface gives the missing-memory answer', () => {
  it('no grant, a revoked grant, a grant held by another App', async () => {
    await grantScope(keyId);
    const none = await userOwned('knowledge');
    const revoked = await userOwned('knowledge');
    await activeGrant({ memory: revoked.m.id }, { revoked: { revoked_at: raw(DB_NOW), revoked_by: alice } });
    const elsewhere = await userOwned('group');
    await activeGrant({ memory: elsewhere.m.id }, { appId: app2.id });
    for (const x of [none, revoked, elsewhere]) {
      expect(await surfaces(runAuth(), x)).toEqual(NONE);
      expect(await surfaces(keyAuth(), x)).toEqual(NONE);
    }
  });

  it('a giver who no longer reads the memory (it moved to another owner) opens nothing', async () => {
    await grantScope(keyId);
    const x = await userOwned('knowledge');
    await activeGrant({ memory: x.m.id });
    expect(await surfaces(runAuth(), x)).toEqual(ALL);
    await db.memory.update({ where: { id: x.m.id }, data: { ownerUserId: carol } });
    expect(await surfaces(runAuth(), x)).toEqual(NONE);
    expect(await surfaces(keyAuth(), x)).toEqual(NONE);
  });

  it('a person gains nothing from the App\'s grant, with or without the App selected; another App\'s key and runs gain nothing', async () => {
    const x = await userOwned('knowledge');
    await activeGrant({ memory: x.m.id });
    await grantScope(key2Id);
    const bobAlone = { userId: bob, roles: [], clientId: `user:${bob}` } as AuthContext;
    const bobInApp = { userId: bob, roles: [], clientId: `user:${bob}`, appId: app.id } as AuthContext;
    const userRun = { userId: bob, appId: app.id, roles: [], clientId: 'run:r5418-user' } as AuthContext;
    for (const auth of [bobAlone, bobInApp, userRun, keyAuth(app2.id, key2Id), runAuth(app2.id)]) {
      expect(await surfaces(auth, x)).toEqual(NONE);
    }
  });

  it('a link stays inert: attaching the memory with no grant opens nothing (ask 4, #5345)', async () => {
    await grantScope(keyId);
    const x = await userOwned('knowledge');
    await db.appMemoryLink.create({ data: { appId: app.id, memoryId: x.m.id, attachedBy: alice } as never });
    expect(await surfaces(runAuth(), x)).toEqual(NONE);
    expect(await surfaces(keyAuth(), x)).toEqual(NONE);
  });

  it('form (a) never reaches a user-owned memory (ask 3)', async () => {
    const x = await userOwned('knowledge');
    await activeGrant({ memory: org.id }, { issuer: admin });
    expect(await surfaces(runAuth(), x)).toEqual(NONE);
  });
});

describe('the restricted grants keep their limits on a user-owned memory (the FIT additions 1 and 2)', () => {
  it('a branch-only grant admits the nodes inside the branch, and memory(ref:) still answers missing', async () => {
    await grantScope(keyId);
    const x = await userOwned('knowledge');
    const inside = await db.node.create({ data: { id: generateId(), memoryId: x.m.id, loc: 'docs:a', name: 'A', content: 'inside-5418' } as never });
    await activeGrant({ memory: x.m.id, branch: 'docs' });
    for (const auth of [keyAuth(), runAuth()]) {
      expect((await gqlData(auth, NODE, { ref: inside.id })).node).toEqual({ id: inside.id, content: 'inside-5418' });
      expect((await gqlData(auth, NODE, { ref: x.n.id })).node).toBeNull(); // outside the branch
      expect((await gqlData(auth, MEMORY, { ref: x.m.id })).memory).toBeNull();
      expect(await canReadMemory(db as never, auth, x.m.id)).toBe(false);
      expect(await listed(auth, x.m.id)).toBe(false);
    }
  });

  it('a one-automation grant admits a run of that automation alone: not a run of another automation, a manual run or the key', async () => {
    // BLIND P2 at 38f53213: two REAL automations (live schedules of this App) and runs rooted in each, so the positive case
    // proves the grant works for its own automation and the negatives are not a run with no trigger at all.
    await grantScope(keyId);
    const x = await userOwned('knowledge');
    const ENTRY = 'hrn:node:example.com:m:flows:entry';
    const schedule = () => db.agentSchedule.create({ data: { id: generateId(), organizationId: org.id, appId: app.id, name: 'S', cron: '* * * * *', entryNodeUrn: ENTRY } });
    const run = async (triggerKind: 'SCHEDULE' | 'MANUAL', triggerId: string | null) =>
      db.appRun.create({ data: { id: generateId(), organizationId: org.id, appId: app.id, agentId: await testRunAgentId(db, org.id, app.id), triggerKind, triggerId, entryNodeUrn: ENTRY } });
    const [mine, other] = [await schedule(), await schedule()];
    const runOf = async (kind: 'SCHEDULE' | 'MANUAL', triggerId: string | null) =>
      ({ appId: app.id, roles: [], clientId: `run:${(await run(kind, triggerId)).id}` } as AuthContext);
    await activeGrant({ memory: x.m.id, automation: mine.id });

    expect(await surfaces(await runOf('SCHEDULE', mine.id), x)).toEqual(ALL);
    expect(await surfaces(await runOf('SCHEDULE', other.id), x)).toEqual(NONE);
    expect(await surfaces(await runOf('MANUAL', null), x)).toEqual(NONE);
    expect(await surfaces(keyAuth(), x)).toEqual(NONE);
    expect(await listed(keyAuth(), x.m.id)).toBe(false);
  });
});

describe('the key\'s memory list follows the read (the FIT addition 3, cor:api:120:03)', () => {
  it('memories lists the granted memory while the grant counts, and drops it when the giver stops reading it', async () => {
    await grantScope(keyId);
    const x = await userOwned('group');
    expect(await listed(keyAuth(), x.m.id)).toBe(false);
    await activeGrant({ memory: x.m.id });
    expect(await listed(keyAuth(), x.m.id)).toBe(true);
    await db.memory.update({ where: { id: x.m.id }, data: { ownerUserId: carol } });
    expect(await listed(keyAuth(), x.m.id)).toBe(false);
  });

  it('a revoked grant lists nothing', async () => {
    await grantScope(keyId);
    const x = await userOwned('knowledge');
    await activeGrant({ memory: x.m.id }, { revoked: { revoked_at: raw(DB_NOW), revoked_by: alice } });
    expect(await listed(keyAuth(), x.m.id)).toBe(false);
  });
});

describe('carried from #5411\'s seats: the defense-in-depth guards, pinned', () => {
  const orgKnowledge = (extra: Record<string, unknown> = {}) => db.memory.create({
    data: { id: generateId(), name: 'k', urn: `${org.urn}:k-${generateId().slice(-8)}`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: org.id, ...extra } as never,
  });
  const reach = (appId: string, memoryId: string) => appReadGrantReach(db as never, appId, { run: true, onlyMemoryIds: [memoryId] }).then((s) => s.has(memoryId));

  it('the judge reads only grants its own App holds (grantee_app_id): a row in this App held by another App or a person opens nothing', async () => {
    const x = await userOwned('knowledge');
    // A row in `app`'s grant table held by app2, and one held by a person: neither is this App's read grant.
    await insertGrantUnguarded({ appId: app.id, userId: alice } as World, {
      user_id: null, grantee_app_id: app2.id, issuer_user_id: alice, action: 'memory.read', action_values: { memory: x.m.id },
      activated_at: raw(DB_NOW), verification_kind: 'PASSKEY', verified_by: alice,
    } as never);
    await insertGrantUnguarded({ appId: app.id, userId: alice } as World, {
      user_id: bob, issuer_user_id: alice, action: 'memory.read', action_values: { memory: x.m.id },
      activated_at: raw(DB_NOW), verification_kind: 'PASSKEY', verified_by: alice,
    } as never);
    expect(await reach(app.id, x.m.id)).toBe(false);
    expect(await reach(app2.id, x.m.id)).toBe(false);
    expect(await surfaces(runAuth(), x)).toEqual(NONE);
  });

  it('form (a) leaves out a per-user holding and an encrypted memory of the organization', async () => {
    await activeGrant({ memory: org.id }, { issuer: admin });
    const agent = await db.agent.create({ data: { name: 'ag', urn: `${org.urn}:ag-${generateId().slice(-6)}`, organizationId: org.id } as never });
    const holding = await orgKnowledge({ userMemoryOfAgentId: agent.id });
    const encrypted = await orgKnowledge({ isEncrypted: true });
    const control = await orgKnowledge();
    expect(await reach(app.id, holding.id)).toBe(false);
    expect(await reach(app.id, encrypted.id)).toBe(false);
    expect(await reach(app.id, control.id)).toBe(true);
  });

  it('the signing summary writes form (a) only for the App\'s own organization: another organization is unsignable', async () => {
    const row = (values: Record<string, unknown>): GrantRow => ({
      id: generateId(), app_id: app.id, user_id: null, agent_id: null, worker_id: null, grantee_app_id: app.id, action: 'memory.read',
      action_values: values, starts_at: null, expires_at: null, max_uses: null, reason: 'r', version: 1, activated_at: null, revoked_at: null,
      holder_departed_at: null, requested_by_user_id: admin, requested_by_worker_id: null, requested_by_run_id: null, requested_by_agent_id: null,
    });
    const sentence = (values: Record<string, unknown>) =>
      db.$transaction((tx) => summaryFor({ db, userId: admin, roles: [] } as never, tx, row(values), `hrn:app:${app.urn}`));
    expect(await sentence({ memory: org.id })).toContain('all ORGANIZATION knowledge of');
    expect(await sentence({ memory: otherOrg.id })).toBeNull();
  });
});
