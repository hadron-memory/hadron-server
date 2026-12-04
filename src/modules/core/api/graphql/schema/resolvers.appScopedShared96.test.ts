/**
 * hadron-internal#96 (follow-up to #94): the App-scoped SHARED classes (#653), a `knowledge` or `group` memory whose `app_id`
 * names an organization App while its `organization_id` is another organization.
 *
 * Knowledge (cor:acl:010:01, cor:dmo:060:01, cor:dmo:010:02): an App-scoped knowledge memory is reached through its App, so a
 * row carrying an organization App's id under another organization is not that App's row (the read fold's comparison,
 * `isAppTenantRow`, #92): no arm reads or writes it THROUGH the App. Every refusal has a same-organization control.
 *
 * Group (cor:acl:010:01, Decided R1): an App-scoped group memory is read and written through its MemoryMembers only. Being a
 * member of the App, holding an org role or holding the App's key adds nothing, so no arm keys a group row on its App id, and
 * no App-tenant comparison refuses a MemoryMember (that would narrow R1 without a ruling).
 *
 * The structural "write never wider than read" test covers both classes and does not rely on nobody reading a group row:
 * R1 is built (#5027), and its MemoryMember writer writes both group rows here.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { requireMemoryWriteAccess } from './resolvers.helpers.js';
import { sharedChatKnowledgeMemoryIds } from '../../../../platform/api/graphql/schema/chat-scope.js';
import { canReadMemory, canWriteToMemory, getAccessibleMemoryIds } from '../../../mcp/access-control.js';
import { createTestableMcpServer } from '../../../../../composition/mcp/server.js';
import type { AuthContext } from '../../../../auth/middleware/auth.js';
import { runAuthContext } from '../../../../platform/lib/auth/runPrincipal.js';
import { attestedAuthoring } from '../../../lib/authoringAttestation.js';
import { activeMemoryWriteGrant } from '../../../../platform/test/appGrants5404.js';
import { writeNodeCore } from './resolvers.mutation.node.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;

type Mem = { id: string; urn: string };
type Who = { name: string; auth: () => AuthContext };

let org: { id: string; urn: string };
let elsewhere: { id: string; urn: string };
let app: { id: string; organizationId: string };
let agent: string;
let member: string;
let principals: Who[];

const user = async (n: number, roles: string[] = ['READER']) =>
  (await db.user.create({ data: { id: generateId(), githubId: 96_000 + n, githubUsername: `as96-${n}`, handle: `as96-${n}-${generateId().slice(-6)}`, roles: roles as never } })).id;
const userAuth = (userId: string, roles: string[] = ['READER'], appId?: string): AuthContext =>
  ({ userId, roles, ...(appId ? { appId, clientId: `app:${appId}` } : {}) } as AuthContext);
const keyAuth = (): AuthContext => ({ appId: app.id, roles: [], clientId: `app:${app.id}` } as unknown as AuthContext);
const ctxOf = (auth: AuthContext): Context => ({ db, ...auth } as unknown as Context);

/** An App-scoped shared row of the App under `organizationId`, with one node. */
async function shared(klass: 'knowledge' | 'group', name: string, organizationId: string, visibility = klass === 'group' ? 'GROUP' : 'ORGANIZATION'): Promise<Mem> {
  const mem = await db.memory.create({
    data: { id: generateId(), name, urn: `${generateId().slice(-8)}:${name}`, class: klass, appId: app.id, organizationId, visibility } as never,
  });
  await db.node.create({ data: { id: generateId(), memoryId: mem.id, loc: 'doc', name: `doc ${name}`, content: `body ${name}` } });
  return mem as Mem;
}

const sessionKey = async (memoryId: string): Promise<AuthContext> => {
  const session = await db.session.create({ data: { id: generateId(), appId: app.id, agentId: agent, memoryId } });
  return { appId: app.id, sessionId: session.id, roles: [], clientId: `app:${app.id}` } as unknown as AuthContext;
};

const userlessRun = async (): Promise<Context> => {
  const run = await db.appRun.create({ data: {
    id: generateId(), organizationId: org.id, appId: app.id, agentId: agent, userId: null, triggerKind: 'MANUAL', entryNodeUrn: 'hrn:node:x:doc',
  } as never });
  return { db, ...runAuthContext(run) } as unknown as Context;
};

/**
 * The GraphQL write gate's answer: true, or false for the gate's own typed refusal (FORBIDDEN, or UNAUTHENTICATED for a
 * principal with no user). Any other error (a TypeError, a database failure) is rethrown, so it can never pass as a refusal.
 */
const WRITE_REFUSALS = new Set(['FORBIDDEN', 'UNAUTHENTICATED']);
const writes = (auth: AuthContext, memoryId: string) => requireMemoryWriteAccess(ctxOf(auth), memoryId).then(() => true, (e: any) => {
  if (!WRITE_REFUSALS.has(e?.extensions?.code)) throw e;
  return false;
});
/** `Query.memory` as this caller sees it: the record, or null when it answers as missing. Only a typed GraphQL error reads as a refusal. */
const recordOf = (auth: AuthContext, memoryId: string): Promise<{ id: string } | null> =>
  Q.memory(null, { ref: memoryId }, ctxOf(auth)).catch((e: any) => {
    if (!e?.extensions?.code) throw e;
    return null;
  });
const reads = async (auth: AuthContext, memoryId: string) => {
  const mcp = await canReadMemory(db as never, auth, memoryId);
  const gql = (await recordOf(auth, memoryId))?.id === memoryId;
  return { mcp, gql };
};
const errOf = (p: Promise<unknown>) => p.then(() => null, (e: any) => ({ code: e?.extensions?.code ?? e?.name ?? 'error', message: String(e?.message ?? e) }));

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'as96', urn: `as96-${generateId().slice(-6)}` } });
  elsewhere = await db.organization.create({ data: { id: generateId(), name: 'as96x', urn: `as96x-${generateId().slice(-6)}` } });
  app = (await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App', urn: `${org.urn}:app` } as never })) as never;
  agent = (await db.agent.create({ data: { id: generateId(), name: 'as96 agent', urn: `${org.urn}:as96-agent`, organizationId: org.id } as never })).id;
  await db.appAgent.create({ data: { appId: app.id, agentId: agent } });
  const owner = await user(1);
  const admin = await user(2);
  const contributor = await user(3);
  const appMember = await user(4);
  for (const [userId, role] of [[owner, 'OWNER'], [admin, 'ADMIN'], [contributor, 'CONTRIBUTOR']] as const) {
    await db.orgMember.create({ data: { organizationId: org.id, userId, role } as never });
  }
  await db.appMember.create({ data: { appId: app.id, userId: appMember, role: 'member' } });
  // A MemoryMember writer of the group rows, with no role in either organization and no App membership.
  member = await user(5);
  principals = [
    { name: 'org OWNER', auth: () => userAuth(owner) },
    { name: 'org ADMIN', auth: () => userAuth(admin) },
    { name: 'org CONTRIBUTOR', auth: () => userAuth(contributor) },
    { name: 'AppMember', auth: () => userAuth(appMember) },
    { name: 'org OWNER with the App selected', auth: () => userAuth(owner, ['READER'], app.id) },
    { name: 'AppMember with the App selected', auth: () => userAuth(appMember, ['READER'], app.id) },
    { name: 'App key', auth: keyAuth },
  ];
});

describe('hadron-internal#96 knowledge: the read arms that reach an App-scoped row through its App bound it to the App\'s organization', () => {
  it('an Agent item: the App key and a userless run read the own-organization PUBLIC row, never the foreign one', async () => {
    const own = await shared('knowledge', 'own', org.id, 'PUBLIC');
    const foreign = await shared('knowledge', 'foreign', elsewhere.id, 'PUBLIC');
    for (const m of [own, foreign]) await db.agentMemoryItem.create({ data: { agentId: agent, memoryId: m.id, role: 'read' } });
    const run = await userlessRun();
    for (const [name, auth] of [['App key', keyAuth()], ['userless run', run as unknown as AuthContext]] as const) {
      expect(await canReadMemory(db as never, auth, own.id), `${name}: own`).toBe(true);
      expect(await canReadMemory(db as never, auth, foreign.id), `${name}: foreign`).toBe(false);
      const listed = await getAccessibleMemoryIds(db as never, auth);
      expect(listed, `${name}: listed`).toContain(own.id);
      expect(listed, `${name}: listed`).not.toContain(foreign.id);
    }
  }, 60_000);

  it('a shared chat grounds on the App\'s own-organization knowledge item, never on the foreign one', async () => {
    const own = await shared('knowledge', 'own', org.id);
    const foreign = await shared('knowledge', 'foreign', elsewhere.id);
    for (const m of [own, foreign]) await db.agentMemoryItem.create({ data: { agentId: agent, memoryId: m.id, role: 'read' } });
    const ids = await sharedChatKnowledgeMemoryIds(db as never, agent, app.id, member);
    expect(ids).toContain(own.id);
    expect(ids).not.toContain(foreign.id);
  }, 30_000);

  it('the #982 record arm: an AppMember opens the own-organization row\'s record (Query.memory), never the foreign one\'s', async () => {
    const own = await shared('knowledge', 'own', org.id);
    const foreign = await shared('knowledge', 'foreign', elsewhere.id);
    const appMember = principals.find((p) => p.name === 'AppMember')!.auth();
    expect((await recordOf(appMember, own.id))?.id, 'AppMember: own record').toBe(own.id);
    expect(await recordOf(appMember, foreign.id), 'AppMember: foreign record').toBeNull();
    expect(await canReadMemory(db as never, appMember, foreign.id), 'AppMember: foreign (MCP)').toBe(false);
  }, 30_000);

  it('a shared chat of an App that does not exist grounds on no App-scoped row', async () => {
    const own = await shared('knowledge', 'own', org.id);
    await db.agentMemoryItem.create({ data: { agentId: agent, memoryId: own.id, role: 'read' } });
    expect(await sharedChatKnowledgeMemoryIds(db as never, agent, generateId(), member)).not.toContain(own.id);
    expect(await sharedChatKnowledgeMemoryIds(db as never, agent, app.id, member)).toContain(own.id);
  }, 30_000);

  it('a session-bound App key reads its session\'s own-organization row, never a foreign one', async () => {
    const own = await shared('knowledge', 'own', org.id);
    const foreign = await shared('knowledge', 'foreign', elsewhere.id);
    expect(await canReadMemory(db as never, await sessionKey(own.id), own.id)).toBe(true);
    expect(await canReadMemory(db as never, await sessionKey(foreign.id), foreign.id)).toBe(false);
  }, 30_000);
});

describe('hadron-internal#96 knowledge: no write door admits a write into a foreign-organization App-scoped row', () => {
  it('every App participant, the App key and a session key: the MCP and GraphQL gates refuse the foreign row', async () => {
    const own = await shared('knowledge', 'own', org.id);
    const foreign = await shared('knowledge', 'foreign', elsewhere.id);
    // A no-widening pin: none of these principals writes the own row either, before #96 or after (the App's tenant-bound
    // write arm is the userless run's signed grant, whose positive control is the 'signed write grant' test below). The
    // refusals are the gate's typed answers (see `writes`), so a gate failing for any other reason cannot pass here.
    for (const p of principals) {
      const auth = p.auth();
      expect(await canWriteToMemory(db as never, auth, foreign.id), `${p.name}: MCP gate, foreign`).toBe(false);
      expect(await writes(auth, foreign.id), `${p.name}: GraphQL gate, foreign`).toBe(false);
      expect(await canWriteToMemory(db as never, auth, own.id), `${p.name}: MCP gate, own (unchanged by #96)`).toBe(false);
    }
    const session = await sessionKey(foreign.id);
    expect(await canWriteToMemory(db as never, session, foreign.id), 'session key bound to the foreign row: MCP gate').toBe(false);
    expect(await writes(session, foreign.id), 'session key bound to the foreign row: GraphQL gate').toBe(false);
  }, 60_000);

  it('GraphQL createNode, updateNode and deleteNode: the foreign row answers as a missing memory or node', async () => {
    const foreign = await shared('knowledge', 'foreign', elsewhere.id);
    const missingUrn = `${generateId().slice(-8)}:foreign`;
    const foreignNode = await db.node.findFirstOrThrow({ where: { memoryId: foreign.id, loc: 'doc' } });
    const norm = (e: { code: string; message: string } | null, ref: string) => e && { ...e, message: e.message.replaceAll(ref, '<ref>') };
    for (const p of principals) {
      const ctx = ctxOf(p.auth());
      const refused = await errOf(M.createNode({}, { input: { memoryRef: foreign.urn, loc: 'x', name: 'no' } }, ctx));
      const missing = await errOf(M.createNode({}, { input: { memoryRef: missingUrn, loc: 'x', name: 'no' } }, ctx));
      expect(refused, `${p.name}: createNode`).not.toBeNull();
      expect(norm(refused, foreign.urn), `${p.name}: createNode`).toEqual(norm(missing, missingUrn));
      const missingId = generateId();
      const upd = await errOf(M.updateNode({}, { input: { ref: foreignNode.id, content: 'no' } }, ctx));
      expect(upd, `${p.name}: updateNode`).not.toBeNull();
      expect(norm(upd, foreignNode.id), `${p.name}: updateNode`).toEqual(norm(await errOf(M.updateNode({}, { input: { ref: missingId, content: 'no' } }, ctx)), missingId));
      const del = await errOf(M.deleteNode({}, { nodeRef: foreignNode.id }, ctx));
      expect(del, `${p.name}: deleteNode`).not.toBeNull();
      expect(norm(del, foreignNode.id), `${p.name}: deleteNode`).toEqual(norm(await errOf(M.deleteNode({}, { nodeRef: missingId }, ctx)), missingId));
    }
    expect(await db.node.count({ where: { memoryId: foreign.id } })).toBe(1);
    expect((await db.node.findUniqueOrThrow({ where: { id: foreignNode.id } })).content).toBe('body foreign');
  }, 60_000);

  it('MCP create and update: the foreign row answers as a missing memory', async () => {
    const foreign = await shared('knowledge', 'foreign', elsewhere.id);
    const missingUrn = `${generateId().slice(-8)}:foreign`;
    for (const p of principals) {
      const mcp = createTestableMcpServer(p.auth());
      const refused = await mcp.callToolText('hadron_create_node', { urn: `hrn:node:${foreign.urn}:x`, name: 'no', content: 'x' });
      const missing = await mcp.callToolText('hadron_create_node', { urn: `hrn:node:${missingUrn}:x`, name: 'no', content: 'x' });
      expect(refused.replaceAll(foreign.urn, '<ref>'), `${p.name}: create`).toBe(missing.replaceAll(missingUrn, '<ref>'));
      const upd = await mcp.callToolText('hadron_update_node', { urn: `hrn:node:${foreign.urn}:doc`, content: 'no' });
      const updMissing = await mcp.callToolText('hadron_update_node', { urn: `hrn:node:${missingUrn}:doc`, content: 'no' });
      expect(upd.replaceAll(foreign.urn, '<ref>'), `${p.name}: update`).toBe(updMissing.replaceAll(missingUrn, '<ref>'));
    }
    expect(await db.node.count({ where: { memoryId: foreign.id } })).toBe(1);
    expect((await db.node.findFirstOrThrow({ where: { memoryId: foreign.id, loc: 'doc' } })).content).toBe('body foreign');
  }, 60_000);

  it('a read-write Agent item confers no write on either row, and a userless run\'s signed write grant writes the own row only', async () => {
    const own = await shared('knowledge', 'own', org.id);
    const foreign = await shared('knowledge', 'foreign', elsewhere.id);
    for (const m of [own, foreign]) await db.agentMemoryItem.create({ data: { agentId: agent, memoryId: m.id, role: 'read-write' } });
    for (const p of principals) {
      expect(await canWriteToMemory(db as never, p.auth(), foreign.id), `${p.name}: foreign, with an item`).toBe(false);
    }
    await activeMemoryWriteGrant(app.id, own.id, { issuerUserId: null });
    await activeMemoryWriteGrant(app.id, foreign.id, { issuerUserId: null });
    const run = await userlessRun();
    const write = (memoryId: string, loc: string) => writeNodeCore(
      { memoryId, loc, name: loc, nodeType: 'record', content: 'by run' } as never, run as never, 'create',
      { ownerLimit: 'refuse', sizeCeiling: 'check', authoring: attestedAuthoring(null) },
    );
    await write(own.id, 'run-own');
    expect(await db.node.count({ where: { memoryId: own.id, loc: 'run-own' } })).toBe(1);
    await expect(write(foreign.id, 'run-foreign')).rejects.toBeTruthy();
    expect(await db.node.count({ where: { memoryId: foreign.id } })).toBe(1);
  }, 60_000);

  it('the platform ADMIN is not an App arm: it reads and writes both rows, as it reads every organization\'s row (stated)', async () => {
    const platformAdmin = await user(9, ['ADMIN']);
    for (const m of [await shared('knowledge', 'own', org.id), await shared('knowledge', 'foreign', elsewhere.id)]) {
      for (const auth of [userAuth(platformAdmin, ['ADMIN']), userAuth(platformAdmin, ['ADMIN'], app.id)]) {
        expect(await canReadMemory(db as never, auth, m.id)).toBe(true);
        expect(await canWriteToMemory(db as never, auth, m.id)).toBe(true);
      }
    }
  }, 30_000);
});

describe('hadron-internal#96 group: no arm keys an App-scoped group row on its App id (cor:acl:010:01 R1)', () => {
  it('a MemoryMember writer reads and writes the row in either organization; the App\'s participants and key reach neither', async () => {
    const own = await shared('group', 'own', org.id);
    const foreign = await shared('group', 'foreign', elsewhere.id);
    for (const m of [own, foreign]) await db.memoryMember.create({ data: { memoryId: m.id, userId: member, role: 'writer' } });
    for (const m of [own, foreign]) {
      expect(await canReadMemory(db as never, userAuth(member), m.id), 'member reads').toBe(true);
      expect(await canWriteToMemory(db as never, userAuth(member), m.id), 'member writes (MCP)').toBe(true);
      expect(await writes(userAuth(member), m.id), 'member writes (GraphQL)').toBe(true);
      for (const p of principals) {
        expect(await canReadMemory(db as never, p.auth(), m.id), `${p.name}: reads`).toBe(false);
        expect(await canWriteToMemory(db as never, p.auth(), m.id), `${p.name}: MCP write`).toBe(false);
        expect(await writes(p.auth(), m.id), `${p.name}: GraphQL write`).toBe(false);
      }
    }
  }, 60_000);

  it('neither an Agent item, a shared chat, a userless run nor a session binding reaches a group row through the App', async () => {
    const own = await shared('group', 'own', org.id);
    const foreign = await shared('group', 'foreign', elsewhere.id);
    for (const m of [own, foreign]) await db.agentMemoryItem.create({ data: { agentId: agent, memoryId: m.id, role: 'read-write' } });
    const run = (await userlessRun()) as unknown as AuthContext;
    const chat = await sharedChatKnowledgeMemoryIds(db as never, agent, app.id, member);
    for (const m of [own, foreign]) {
      expect(chat).not.toContain(m.id);
      expect(await canReadMemory(db as never, run, m.id), 'userless run').toBe(false);
      expect(await canReadMemory(db as never, keyAuth(), m.id), 'App key with an item').toBe(false);
      expect(await canReadMemory(db as never, await sessionKey(m.id), m.id), 'session key bound to the row').toBe(false);
    }
  }, 60_000);
});

describe('hadron-internal#96 the write gate is never wider than the read gate on App-scoped knowledge and group rows', () => {
  it('every principal writes only rows it can read, over both classes and both organizations', async () => {
    const rows = {
      knowledgeOwn: await shared('knowledge', 'k-own', org.id),
      knowledgeForeign: await shared('knowledge', 'k-foreign', elsewhere.id),
      knowledgePublicForeign: await shared('knowledge', 'kp-foreign', elsewhere.id, 'PUBLIC'),
      groupOwn: await shared('group', 'g-own', org.id),
      groupForeign: await shared('group', 'g-foreign', elsewhere.id),
    };
    for (const m of Object.values(rows)) await db.agentMemoryItem.create({ data: { agentId: agent, memoryId: m.id, role: 'read-write' } });
    for (const m of [rows.groupOwn, rows.groupForeign]) await db.memoryMember.create({ data: { memoryId: m.id, userId: member, role: 'writer' } });
    const platformAdmin = await user(8, ['ADMIN']);
    const everyone: Who[] = [
      ...principals,
      { name: 'group MemoryMember writer', auth: () => userAuth(member) },
      { name: 'group MemoryMember writer with the App selected', auth: () => userAuth(member, ['READER'], app.id) },
      { name: 'platform ADMIN', auth: () => userAuth(platformAdmin, ['ADMIN']) },
    ];
    let admitted = 0;
    let memberWrites = 0;
    for (const p of everyone) {
      for (const [name, mem] of Object.entries(rows)) {
        const auth = p.auth();
        const w = await canWriteToMemory(db as never, auth, mem.id);
        const g = await writes(auth, mem.id);
        const r = await reads(auth, mem.id);
        if (w) admitted++;
        if (w && p.name.startsWith('group MemoryMember')) memberWrites++;
        if (w) expect(r.mcp, `${p.name} writes ${name} (MCP gate) but cannot read it`).toBe(true);
        if (g) expect(r.mcp && r.gql, `${p.name} writes ${name} (GraphQL gate) but a read refuses it`).toBe(true);
      }
    }
    // Not vacuous: the member writes both group rows under each of its two shapes (R1), the platform ADMIN every row.
    expect(memberWrites).toBe(4);
    expect(admitted).toBeGreaterThanOrEqual(4 + Object.keys(rows).length);
  }, 120_000);
});
