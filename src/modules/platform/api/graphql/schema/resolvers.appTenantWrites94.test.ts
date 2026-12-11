/**
 * hadron-internal#94 (follow-up to #92, QA F1): an app-class row that carries an organization App's id under ANOTHER
 * organization is not that App's row, so no write gate admits a write into it through the App: not the participant arm
 * (an org CONTRIBUTOR, ADMIN or OWNER of the App's organization, an AppMember), and not the platform ADMIN/OWNER role arm.
 * The write gates consume the same shared comparison as the read fold (`isAppTenantRow`, src/lib/auth/teamSpace.ts), so the
 * write gate on a row is never wider than the read gate.
 *
 * Every refusal has a same-organization control that still writes. A user-owned App is as strict (hadron-internal#98, which
 * retired ruling B on #92 and the #2441 pre-transfer shape): a row under any organization is not its own.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { requireMemoryWriteAccess } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { canReadMemory, canWriteToMemory } from '../../../../core/mcp/access-control.js';
import { createTestableMcpServer } from '../../../../../composition/mcp/server.js';
import type { AuthContext } from '../../../../auth/middleware/auth.js';
import { memoryWriteTargetRefusal } from '../../../lib/grants/writeGrant.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { WRITE_GRANT_TARGET_SELECT as WRITE_TARGET } from '../../../lib/grants/writeGrant.js';
import { runAuthContext } from '../../../../auth/lib/auth/runPrincipal.js';
import { attestedAuthoring } from '../../../../core/lib/authoringAttestation.js';
import { upsertPlatformActions } from '../../../lib/grants/actions.js';
import { createPendingGrant, GrantCreateRefusal } from '../../../lib/grants/create.js';
import { activeMemoryWriteGrant } from '../../../test/appGrants5404.js';
import { testRunAgentId } from '../../../test/runAgent.js';
import { writeNodeCore } from '../../../../core/api/graphql/schema/resolvers.mutation.node.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;

type Mem = { id: string; urn: string };
type AppRow = { id: string; ownerUserId: string | null; organizationId: string | null; urn: string };
type Who = { name: string; auth: () => AuthContext };

let org: { id: string; urn: string };
let elsewhere: { id: string; urn: string };
let orgApp: AppRow;
let userApp: AppRow;
let otto: string;
let principals: Who[];

const user = async (n: number, roles: string[] = ['READER']) =>
  (await db.user.create({ data: { id: generateId(), githubId: 94_000 + n, githubUsername: `tw94-${n}`, handle: `tw94-${n}-${generateId().slice(-6)}`, roles: roles as never } })).id;
const userAuth = (userId: string, roles: string[] = ['READER'], appId?: string): AuthContext =>
  ({ userId, roles, ...(appId ? { appId, clientId: `app:${appId}` } : {}) } as AuthContext);
const ctxOf = (auth: AuthContext): Context => ({ db, ...auth } as unknown as Context);

async function row(app: AppRow, name: string, organizationId: string | null, ownerUserId: string | null = null, userMemoryOfAgentId: string | null = null): Promise<Mem> {
  const mem = await db.memory.create({
    data: {
      id: generateId(), name, urn: `${generateId().slice(-8)}:${name}`, class: 'app', appId: app.id, visibility: null,
      organizationId, ownerUserId, userMemoryOfAgentId,
    } as never,
  });
  await db.node.create({ data: { id: generateId(), memoryId: mem.id, loc: 'doc', name: `doc ${name}`, content: `body ${name}` } });
  return mem as Mem;
}

const writes = (auth: AuthContext, memoryId: string) =>
  requireMemoryWriteAccess(ctxOf(auth), memoryId).then(() => true, () => false);
const errOf = (p: Promise<unknown>) => p.then(() => null, (e: any) => ({ code: e?.extensions?.code ?? e?.name ?? 'error', message: String(e?.message ?? e) }));

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'tw94', urn: `tw94-${generateId().slice(-6)}` } });
  elsewhere = await db.organization.create({ data: { id: generateId(), name: 'tw94x', urn: `tw94x-${generateId().slice(-6)}` } });
  orgApp = (await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'OrgApp', urn: `${org.urn}:orgapp` } as never })) as AppRow;
  otto = await user(9);
  userApp = (await db.app.create({ data: { id: generateId(), ownerUserId: otto, name: 'UserApp', urn: `tw94o-${generateId().slice(-6)}:userapp` } as never })) as AppRow;
  const owner = await user(1);
  const admin = await user(2);
  const contributor = await user(3);
  const appMember = await user(4);
  const platformAdmin = await user(5, ['ADMIN']);
  for (const [userId, role] of [[owner, 'OWNER'], [admin, 'ADMIN'], [contributor, 'CONTRIBUTOR']] as const) {
    await db.orgMember.create({ data: { organizationId: org.id, userId, role } as never });
  }
  await db.appMember.create({ data: { appId: orgApp.id, userId: appMember, role: 'member' } });
  principals = [
    { name: 'org OWNER', auth: () => userAuth(owner) },
    { name: 'org ADMIN', auth: () => userAuth(admin) },
    { name: 'org CONTRIBUTOR', auth: () => userAuth(contributor) },
    { name: 'AppMember', auth: () => userAuth(appMember) },
    { name: 'org ADMIN with the App selected', auth: () => userAuth(admin, ['READER'], orgApp.id) },
    { name: 'platform ADMIN', auth: () => userAuth(platformAdmin, ['ADMIN']) },
    { name: 'platform ADMIN with the App selected', auth: () => userAuth(platformAdmin, ['ADMIN'], orgApp.id) },
  ];
});

describe('hadron-internal#94 the write gates bound an organization App\'s rows to its organization', () => {
  it('every participant and the platform role are refused on a foreign-organization row and still write their own', async () => {
    const own = await row(orgApp, 'own', org.id);
    const foreign = await row(orgApp, 'foreign', elsewhere.id);
    for (const p of principals) {
      expect(await canWriteToMemory(db as never, p.auth(), own.id), `${p.name}: MCP gate, own`).toBe(true);
      expect(await canWriteToMemory(db as never, p.auth(), foreign.id), `${p.name}: MCP gate, foreign`).toBe(false);
      expect(await writes(p.auth(), own.id), `${p.name}: GraphQL gate, own`).toBe(true);
      expect(await writes(p.auth(), foreign.id), `${p.name}: GraphQL gate, foreign`).toBe(false);
    }
  }, 60_000);

  it('GraphQL createNode, updateNode and deleteNode: refused on the foreign row, as a missing memory or node answers', async () => {
    const own = await row(orgApp, 'own', org.id);
    const foreign = await row(orgApp, 'foreign', elsewhere.id);
    const missingUrn = `${generateId().slice(-8)}:foreign`;
    const foreignNode = await db.node.findFirstOrThrow({ where: { memoryId: foreign.id, loc: 'doc' } });
    for (const p of principals.filter((x) => !x.name.startsWith('platform'))) {
      const ctx = ctxOf(p.auth());
      // Control: the same calls succeed on the App's own row.
      await M.createNode({}, { input: { memoryRef: own.urn, loc: `n${principals.indexOf(p)}`, name: 'ok' } }, ctx);
      const refused = await errOf(M.createNode({}, { input: { memoryRef: foreign.urn, loc: 'x', name: 'no' } }, ctx));
      const missing = await errOf(M.createNode({}, { input: { memoryRef: missingUrn, loc: 'x', name: 'no' } }, ctx));
      expect(refused, p.name).not.toBeNull();
      expect({ ...refused, message: refused!.message.replaceAll(foreign.urn, '<ref>') }, p.name)
        .toEqual({ ...missing, message: missing!.message.replaceAll(missingUrn, '<ref>') });
      // The same code AND text as a missing node, the node reference normalised.
      const missingId = generateId();
      const norm = (e: { code: string; message: string } | null, ref: string) => e && { ...e, message: e.message.replaceAll(ref, '<ref>') };
      const upd = await errOf(M.updateNode({}, { input: { ref: foreignNode.id, content: 'no' } }, ctx));
      const updMissing = await errOf(M.updateNode({}, { input: { ref: missingId, content: 'no' } }, ctx));
      expect(upd, `${p.name}: updateNode`).not.toBeNull();
      expect(norm(upd, foreignNode.id), `${p.name}: updateNode`).toEqual(norm(updMissing, missingId));
      const del = await errOf(M.deleteNode({}, { nodeRef: foreignNode.id }, ctx));
      const delMissing = await errOf(M.deleteNode({}, { nodeRef: missingId }, ctx));
      expect(del, `${p.name}: deleteNode`).not.toBeNull();
      expect(norm(del, foreignNode.id), `${p.name}: deleteNode`).toEqual(norm(delMissing, missingId));
    }
    expect(await db.node.count({ where: { memoryId: foreign.id } })).toBe(1);
    expect((await db.node.findUniqueOrThrow({ where: { id: foreignNode.id } })).content).toBe('body foreign');
  }, 60_000);

  it('the platform ADMIN reads the foreign row but creates, updates and deletes nothing in it over GraphQL', async () => {
    const own = await row(orgApp, 'own', org.id);
    const foreign = await row(orgApp, 'foreign', elsewhere.id);
    const foreignNode = await db.node.findFirstOrThrow({ where: { memoryId: foreign.id, loc: 'doc' } });
    for (const p of principals.filter((x) => x.name.startsWith('platform'))) {
      const ctx = ctxOf(p.auth());
      expect((await Q.memory(null, { ref: foreign.id }, ctx))?.id, `${p.name}: reads`).toBe(foreign.id);
      await M.createNode({}, { input: { memoryRef: own.urn, loc: `p${principals.indexOf(p)}`, name: 'ok' } }, ctx);
      expect(await errOf(M.createNode({}, { input: { memoryRef: foreign.urn, loc: 'x', name: 'no' } }, ctx)), `${p.name}: create`).not.toBeNull();
      expect(await errOf(M.updateNode({}, { input: { ref: foreignNode.id, content: 'no' } }, ctx)), `${p.name}: update`).not.toBeNull();
      expect(await errOf(M.deleteNode({}, { nodeRef: foreignNode.id }, ctx)), `${p.name}: delete`).not.toBeNull();
    }
    expect(await db.node.count({ where: { memoryId: foreign.id } })).toBe(1);
    expect((await db.node.findUniqueOrThrow({ where: { id: foreignNode.id } })).content).toBe('body foreign');
  }, 60_000);

  it('MCP create and update: refused on the foreign row with the missing-memory answer, and the own row is written', async () => {
    const own = await row(orgApp, 'own', org.id);
    const foreign = await row(orgApp, 'foreign', elsewhere.id);
    const missingUrn = `${generateId().slice(-8)}:foreign`;
    for (const p of principals.filter((x) => !x.name.startsWith('platform'))) {
      const mcp = createTestableMcpServer(p.auth());
      const loc = `m${principals.indexOf(p)}`;
      await mcp.callToolText('hadron_create_node', { urn: `hrn:node:${own.urn}:${loc}`, name: 'ok', content: 'x' });
      expect(await db.node.count({ where: { memoryId: own.id, loc } }), p.name).toBe(1);
      const refused = await mcp.callToolText('hadron_create_node', { urn: `hrn:node:${foreign.urn}:${loc}`, name: 'no', content: 'x' });
      const missing = await mcp.callToolText('hadron_create_node', { urn: `hrn:node:${missingUrn}:${loc}`, name: 'no', content: 'x' });
      expect(refused.replaceAll(foreign.urn, '<ref>'), p.name).toBe(missing.replaceAll(missingUrn, '<ref>'));
      const upd = await mcp.callToolText('hadron_update_node', { urn: `hrn:node:${foreign.urn}:doc`, content: 'no' });
      const updMissing = await mcp.callToolText('hadron_update_node', { urn: `hrn:node:${missingUrn}:doc`, content: 'no' });
      expect(upd.replaceAll(foreign.urn, '<ref>'), `${p.name}: update`).toBe(updMissing.replaceAll(missingUrn, '<ref>'));
    }
    expect(await db.node.count({ where: { memoryId: foreign.id } })).toBe(1);
    expect((await db.node.findFirstOrThrow({ where: { memoryId: foreign.id, loc: 'doc' } })).content).toBe('body foreign');
  }, 60_000);

  it('a reader refused on the foreign row gets no App hint: neither participation nor joining the App would help (explainWriteRefusal)', async () => {
    const foreign = await row(orgApp, 'foreign', elsewhere.id);
    // A platform ADMIN reads every org row, and as an org CONTRIBUTOR of the App's organization it participates in the App.
    const both = await user(8, ['ADMIN']);
    await db.orgMember.create({ data: { organizationId: org.id, userId: both, role: 'CONTRIBUTOR' } as never });
    const mcp = createTestableMcpServer(userAuth(both, ['ADMIN']));
    const text = await mcp.callToolText('hadron_update_node', { urn: `hrn:node:${foreign.urn}:doc`, content: 'no' });
    expect(text).toContain('Write access denied for this memory.');
    expect(text).not.toContain('You participate in this memory\'s App');
    expect(text).not.toContain('This memory belongs to an App');
    expect(text).not.toContain('hadron_set_active_app');
    expect((await db.node.findFirstOrThrow({ where: { memoryId: foreign.id, loc: 'doc' } })).content).toBe('body foreign');
  }, 30_000);

  it('each app-class shape still writes its own-tenant row and is refused the same shape under another organization', async () => {
    // The bound sits ahead of the session key, Worker and per-user arms of canWriteToMemory; each keeps its own-tenant row.
    const agent = await db.agent.create({ data: { id: generateId(), name: 'tw94 agent', urn: `${org.urn}:tw94-agent`, organizationId: org.id } as never });
    await db.appAgent.create({ data: { appId: orgApp.id, agentId: agent.id } });
    const holder = await user(10);
    const platformAdmin = await user(11, ['ADMIN']);
    const worker = async (slug: string, memoryId: string) => db.worker.create({ data: {
      ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: orgApp.id, agentId: agent.id, name: slug, slug, memoryId, heldByUserId: holder, heldAt: new Date(),
    } });
    const shapes = {
      worker: { own: await row(orgApp, 'worker-own', org.id), foreign: await row(orgApp, 'worker-foreign', elsewhere.id) },
      perUser: { own: await row(orgApp, 'per-user-own', org.id, null, agent.id), foreign: await row(orgApp, 'per-user-foreign', elsewhere.id, null, agent.id) },
      session: { own: await row(orgApp, 'session-own', org.id, null, agent.id), foreign: await row(orgApp, 'session-foreign', elsewhere.id, null, agent.id) },
    };
    await worker('w-own', shapes.worker.own.id);
    await worker('w-foreign', shapes.worker.foreign.id);
    const sessionKey = async (memoryId: string) => {
      const session = await db.session.create({ data: { id: generateId(), appId: orgApp.id, agentId: agent.id, memoryId } });
      return { appId: orgApp.id, sessionId: session.id, roles: [], clientId: `app:${orgApp.id}` } as unknown as AuthContext;
    };
    const cases: Array<[string, AuthContext, AuthContext, Mem, Mem]> = [
      ['Worker holder', userAuth(holder), userAuth(holder), shapes.worker.own, shapes.worker.foreign],
      ['platform ADMIN on a Worker row', userAuth(platformAdmin, ['ADMIN']), userAuth(platformAdmin, ['ADMIN']), shapes.worker.own, shapes.worker.foreign],
      ['platform ADMIN on a per-user row', userAuth(platformAdmin, ['ADMIN']), userAuth(platformAdmin, ['ADMIN']), shapes.perUser.own, shapes.perUser.foreign],
      ['session-bound App key on its bound row', await sessionKey(shapes.session.own.id), await sessionKey(shapes.session.foreign.id), shapes.session.own, shapes.session.foreign],
    ];
    for (const [name, ownAuth, foreignAuth, own, foreign] of cases) {
      expect(await canWriteToMemory(db as never, ownAuth, own.id), `${name}: MCP gate, own`).toBe(true);
      expect(await writes(ownAuth, own.id), `${name}: GraphQL gate, own`).toBe(true);
      expect(await canWriteToMemory(db as never, foreignAuth, foreign.id), `${name}: MCP gate, foreign`).toBe(false);
      expect(await writes(foreignAuth, foreign.id), `${name}: GraphQL gate, foreign`).toBe(false);
    }
  }, 60_000);

  it('an org-less row in an organization App (owned by a user) is foreign to the App: only its owner writes it, by the owner arm', async () => {
    // isAppTenantRow refuses a null organization against an organization App, as the read fold does (#92). The user-owned
    // branch of canWriteToMemory runs first, so the row's owner keeps it; no App or platform role reaches it.
    const orgLess = await row(orgApp, 'org-less', null, otto);
    expect(await canWriteToMemory(db as never, userAuth(otto), orgLess.id)).toBe(true);
    expect(await canReadMemory(db as never, userAuth(otto), orgLess.id)).toBe(true);
    for (const p of principals) {
      expect(await canWriteToMemory(db as never, p.auth(), orgLess.id), `${p.name}: MCP gate`).toBe(false);
      expect(await writes(p.auth(), orgLess.id), `${p.name}: GraphQL gate`).toBe(false);
    }
  }, 60_000);

  it('a userless run\'s signed write grant targets its App\'s own-tenant row only (memoryWriteTargetRefusal, at signing and at use)', async () => {
    const own = await db.memory.findUniqueOrThrow({ where: { id: (await row(orgApp, 'own', org.id)).id }, select: WRITE_TARGET });
    const foreign = await db.memory.findUniqueOrThrow({ where: { id: (await row(orgApp, 'foreign', elsewhere.id)).id }, select: WRITE_TARGET });
    const orgLess = await db.memory.findUniqueOrThrow({ where: { id: (await row(orgApp, 'org-less', null, otto)).id }, select: WRITE_TARGET });
    expect(memoryWriteTargetRefusal(orgApp, own)).toBeNull();
    expect(memoryWriteTargetRefusal(orgApp, foreign)).toBe('tenancy');
    expect(memoryWriteTargetRefusal(orgApp, orgLess)).toBe('tenancy');
    // #98: a user-owned App is strict too, so a row under an organization is refused and its own organization-less row is not.
    const uappForeign = await db.memory.findUniqueOrThrow({ where: { id: (await row(userApp, 'uapp-foreign', elsewhere.id)).id }, select: WRITE_TARGET });
    expect(memoryWriteTargetRefusal(userApp, uappForeign)).toBe('tenancy');
    const uappOwn = await db.memory.findUniqueOrThrow({ where: { id: (await row(userApp, 'uapp-own', null, otto)).id }, select: WRITE_TARGET });
    expect(memoryWriteTargetRefusal(userApp, uappOwn)).toBeNull();
  }, 30_000);

  it('a userless run holding a signed write grant writes its App\'s own-tenant row and nothing under another organization (creation, use, never wider than read)', async () => {
    await upsertPlatformActions(db);
    const own = await row(orgApp, 'own', org.id);
    const foreign = await row(orgApp, 'foreign', elsewhere.id);
    const giver = await user(12);
    await db.orgMember.create({ data: { organizationId: org.id, userId: giver, role: 'ADMIN' } as never });
    // Creation: the target rule refuses the foreign row (the read half of creation is stubbed open, so only the target rule decides).
    const create = (memoryId: string) => db.$transaction((tx) => createPendingGrant(tx, {
      appId: orgApp.id, requester: { userId: giver, workerId: null, sessionId: null }, holder: { kind: 'app', id: orgApp.id },
      action: 'memory.write', values: { memory: memoryId, prefix: '*' }, reason: 'r', canReadMemory: async () => true,
    } as never)).then(() => 'OK', (e) => e instanceof GrantCreateRefusal ? e.code : String(e));
    expect(await create(own.id)).toBe('OK');
    expect(await create(foreign.id)).toBe('GRANT_VALUES_INVALID');
    // Use: ACTIVE grants from an erased giver (which counts, cor:acl:140:08), so the target rule alone decides the write.
    await activeMemoryWriteGrant(orgApp.id, own.id, { issuerUserId: null });
    await activeMemoryWriteGrant(orgApp.id, foreign.id, { issuerUserId: null });
    const run = await db.appRun.create({ data: {
      id: generateId(), organizationId: org.id, appId: orgApp.id, agentId: await testRunAgentId(db, org.id, orgApp.id), userId: null,
      triggerKind: 'MANUAL', entryNodeUrn: `hrn:node:${own.urn}:doc`,
    } as never });
    const principal = { db, ...runAuthContext(run) } as unknown as Context;
    const runAuth = principal as unknown as AuthContext;
    const write = (memoryId: string, loc: string) => writeNodeCore(
      { memoryId, loc, name: loc, nodeType: 'record', content: 'by run' } as never, principal as never, 'create',
      { ownerLimit: 'refuse', sizeCeiling: 'check', authoring: attestedAuthoring(null) },
    );
    await write(own.id, 'run-own');
    expect(await db.node.count({ where: { memoryId: own.id, loc: 'run-own' } })).toBe(1);
    await expect(write(foreign.id, 'run-foreign')).rejects.toBeTruthy();
    expect(await db.node.count({ where: { memoryId: foreign.id } })).toBe(1);
    for (const mem of [own, foreign]) {
      if (await canWriteToMemory(db as never, runAuth, mem.id, { destination: { loc: 'x', verb: 'create' } })) {
        expect(await canReadMemory(db as never, runAuth, mem.id), 'the grant-holding run writes a row it cannot read').toBe(true);
      }
    }
    expect(await canWriteToMemory(db as never, runAuth, foreign.id, { destination: { loc: 'x', verb: 'create' } })).toBe(false);
  }, 60_000);

  it('the App key stays refused and an outsider stays refused, on both rows as before', async () => {
    const own = await row(orgApp, 'own', org.id);
    const foreign = await row(orgApp, 'foreign', elsewhere.id);
    const outsider = await user(7);
    const key = { appId: orgApp.id, roles: [], clientId: `app:${orgApp.id}` } as unknown as AuthContext;
    expect(await canWriteToMemory(db as never, key, foreign.id)).toBe(false);
    expect(await canWriteToMemory(db as never, userAuth(outsider), foreign.id)).toBe(false);
    expect(await canWriteToMemory(db as never, userAuth(outsider), own.id)).toBe(false);
  }, 30_000);
});

describe('hadron-internal#94 the write gate is never wider than the read gate', () => {
  it('over own, foreign, unkeyed, user-owned and user-owned-App rows, every principal writes only rows it can read', async () => {
    // Every row here is unkeyed (`sharedMemoryOfAgentId` null, the #723 key); the user-owned ones are org-less (chk_memory_owner_xor).
    const rows = {
      own: await row(orgApp, 'own', org.id),
      foreign: await row(orgApp, 'foreign', elsewhere.id),
      userOwnedInOrgApp: await row(orgApp, 'user-owned', null, otto),
      userAppForeign: await row(userApp, 'uapp-foreign', elsewhere.id),
      userAppOwn: await row(userApp, 'uapp-own', null, otto),
    };
    const everyone: Who[] = [...principals, { name: 'user-owned App owner', auth: () => userAuth(otto) }];
    let admitted = 0;
    for (const p of everyone) {
      for (const [name, mem] of Object.entries(rows)) {
        const auth = p.auth();
        const w = await canWriteToMemory(db as never, auth, mem.id);
        const g = await writes(auth, mem.id);
        const r = await canReadMemory(db as never, auth, mem.id);
        const viaQuery = (await Q.memory(null, { ref: mem.id }, ctxOf(auth)))?.id === mem.id;
        if (w) admitted++;
        if (w) expect(r, `${p.name} writes ${name} (MCP gate) but cannot read it`).toBe(true);
        if (g) expect(r && viaQuery, `${p.name} writes ${name} (GraphQL gate) but memory(ref) hides it`).toBe(true);
      }
    }
    // Not vacuous: every principal writes the own row, and the two owners theirs.
    expect(admitted).toBeGreaterThanOrEqual(principals.length + 2);
  }, 120_000);

  it('#98: a user-owned App is strict: its owner neither writes nor reads a row under another organization that carries its id, and still does its own', async () => {
    const foreign = await row(userApp, 'uapp-foreign', elsewhere.id);
    expect(await canWriteToMemory(db as never, userAuth(otto), foreign.id)).toBe(false);
    expect(await canReadMemory(db as never, userAuth(otto), foreign.id)).toBe(false);
    const own = await row(userApp, 'uapp-own2', null, otto);
    expect(await canWriteToMemory(db as never, userAuth(otto), own.id)).toBe(true);
    expect(await canReadMemory(db as never, userAuth(otto), own.id)).toBe(true);
  }, 30_000);
});

// An inventory of the callers of the two write gates, which now carry the bound: a new call site changes these counts, so its
// author decides here whether it inherits the bound by calling a gate. It cannot see a door that writes WITHOUT calling either
// gate (that stays a review question), nor a gate passed by reference or under an alias. Definitions are not counted.
const GATE_CALLS: Record<string, number> = {
  'src/modules/platform/api/graphql/schema/chatHome.ts': 1,
  // #5453 Ask 5: compiling a boot prompt from a worker session needs the write gate of the memory that holds the compiled node, so
  // the compile inherits the #94 bound; no person, an App key or no memory refuses before the gate (assertSessionMayWrite).
  'src/modules/platform/api/graphql/schema/compileBootPrompt.ts': 1,
  'src/modules/platform/api/graphql/schema/resolvers.appMemoryScope.ts': 1,
  'src/modules/platform/api/graphql/schema/resolvers.channel.ts': 3,
  'src/modules/core/api/graphql/schema/resolvers.comments.ts': 3,
  'src/modules/core/api/graphql/schema/resolvers.contentValidationReport.ts': 2,
  'src/modules/core/api/graphql/schema/resolvers.helpers.ts': 6,
  'src/modules/platform/api/graphql/schema/resolvers.mutation.agent.ts': 1,
  'src/modules/platform/api/graphql/schema/resolvers.mutation.agentMemory.ts': 1,
  'src/modules/platform/api/graphql/schema/resolvers.mutation.chat.ts': 6,
  'src/modules/platform/api/graphql/schema/resolvers.mutation.importNode.ts': 1,
  'src/modules/core/api/graphql/schema/resolvers.mutation.memory.ts': 4,
  'src/modules/core/api/graphql/schema/resolvers.mutation.node.ts': 29,
  'src/modules/specs/api/graphql/schema/resolvers.mutation.retireSpec.ts': 2,
  'src/modules/core/api/graphql/schema/resolvers.nodeApproval.ts': 1,
  'src/modules/platform/api/graphql/schema/resolvers.questions.ts': 3,
  'src/modules/core/api/graphql/schema/resolvers.recovery.ts': 1,
  'src/modules/specs/api/graphql/schema/resolvers.searchReplaceSpec.ts': 2,
  'src/modules/core/api/graphql/schema/resolvers.signing.ts': 1,
  'src/modules/specs/api/graphql/schema/resolvers.specCorpus.ts': 6,
  'src/modules/platform/api/graphql/schema/resolvers.teamChat.ts': 2,
  'src/modules/team/api/graphql/schema/resolvers.teamRole.ts': 2,
  'src/modules/core/api/graphql/schema/resolvers.validationTaskSet.ts': 1,
  'src/modules/core/controller/operations/assetMemoryWriteGate.ts': 1,
  'src/modules/core/controller/operations/beginAssetUpload.ts': 1,
  'src/modules/platform/controller/operations/chatTurn.ts': 1, // #1418: the chat's host memory, as sendChatMessage gates it
  'src/modules/core/controller/operations/createAssetReferenceNode.ts': 1,
  'src/modules/platform/jobs/appRunDeps.ts': 1,
  'src/modules/team/lib/resolveRegister.ts': 1,
  'src/modules/platform/lib/runner/tools/storeTools.ts': 1,
  'src/modules/core/lib/signing/requestCeremony.ts': 1,
  'src/modules/core/mcp/access-control.ts': 1,
  // hadron-server#46 moved some of server.ts's fourteen calls, unchanged, into its seam-A modules; the total is still 14.
  'src/modules/core/mcp/edgeWriters.ts': 3, // addEdge (twice), assertLockedMemoryWriteAccess
  'src/composition/mcp/server.ts': 10,
  'src/modules/core/mcp/urnResolution.ts': 1, // isMemoryHiddenFrom
};
const CALL = /(?<!\bfunction\s+)\b(?:canWriteToMemory|requireMemoryWriteAccess)\s*\(/g;
const withoutComments = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
const walk = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? (f === 'generated' ? [] : walk(p)) : [p];
});

describe('hadron-internal#94 every caller of the write gates is listed', () => {
  it('the list and the source agree, by file and count', () => {
    const found: Record<string, number> = {};
    for (const p of walk('src')) {
      if (!p.endsWith('.ts') || p.endsWith('.test.ts') || /^src\/(?:modules\/[^/]+|shared|composition|tools\/gh)\/test\//.test(p)) continue;
      const n = (withoutComments(readFileSync(p, 'utf8')).match(CALL) ?? []).length;
      if (n) found[p.split(sep).join('/')] = n;
    }
    expect(found).toEqual(GATE_CALLS);
  });
});
