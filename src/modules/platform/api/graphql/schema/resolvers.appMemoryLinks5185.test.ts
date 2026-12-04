/**
 * #5185 (A3 of #5182; cor:dmo:060:20, "An attached memory"): `attachMemoryToApp` LINKS a readable memory to an App and changes
 * nothing on it; `detachMemoryFromApp` removes links; `App.attachedMemories` lists the links. Since #5321 (cor:dmo:060:22,
 * cor:acl:140:02) a link gives NO access: a pure App key and a userless run read a linked memory only through an ACTIVE
 * `memory.read` grant (a key only while it holds the `grant:read` scope), which the reach describes below pin beside each link.
 *
 * The reach is judged by ONE module (`src/modules/platform/lib/appMemoryLinks.ts`) for both surfaces, so each reach case runs through the MCP
 * gate (`canReadMemory`, `hadron_get_node`) AND the GraphQL gate (`getAccessibleMemoryIds`).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { getAccessibleMemoryIds, holdsContentReadIndependently } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { registerOwnRightReader, judgeAppLinks } from '../../../lib/appMemoryLinks.js';
import { canReadMemory, canWriteToMemory, getMemoryAccess } from '../../../../core/mcp/access-control.js';
import { createTestableMcpServer } from '../../../../../composition/mcp/server.js';
import { mergeUsers } from '../../../../../shared/test/mergeConsent.js';
import type { AuthContext } from '../../../../auth/middleware/auth.js';
import { lockAuthorityAnchors } from '../../../../auth/lib/auth/authorityAnchors.js';
import { waitForLockWaitersOfType } from '../../../../../shared/test/lockWait.js';
import { DB_NOW, raw, insertGrantUnguarded, type World } from '../../../lib/grants/grantFixtures3668.js';
import { upsertPlatformActions } from '../../../lib/grants/actions.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

const M = resolvers.Mutation as any;

let org: { id: string; urn: string };
let alice: string; // org reader, member of both Apps: the usual attacher
let bob: string; // org reader, member of the org App, no more
let carol: string; // outsider
let otto: string; // owner of the user-owned App
let orgApp: { id: string };
let userApp: { id: string };

const asUser = (userId: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: [], ...extra } as Context);
const keyAuth = (appId: string, extra: Partial<AuthContext> = {}): AuthContext => ({ appId, roles: [], clientId: `app:${appId}`, ...extra } as AuthContext);
const runAuth = (appId: string): AuthContext => ({ appId, roles: [], clientId: 'run:r1' } as AuthContext);
const attach = (c: Context, memoryRef: string, appRef: string) => M.attachMemoryToApp(null, { memoryRef, appRef }, c);
const detach = (c: Context, memoryRef: string, appRef: string) => M.detachMemoryFromApp(null, { memoryRef, appRef }, c);
const codeOf = (e: any) => e?.extensions?.code ?? e?.code;
const refusal = async (p: Promise<unknown>) => p.then(() => null, (e: any) => ({ code: codeOf(e), message: String(e.message) }));
const links = (memoryId: string) => db.appMemoryLink.findMany({ where: { memoryId }, orderBy: { attachedBy: 'asc' } });

async function memory(data: Record<string, unknown>) {
  return db.memory.create({
    data: { id: generateId(), name: 'm', urn: `${org.urn}:m-${generateId().slice(-8)}`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: org.id, ...data } as never,
  });
}
async function personal(userId: string, tenant: 'org' | 'user', klass: 'personal' | 'private' = 'personal') {
  return memory(tenant === 'org'
    ? { class: klass, userId, visibility: null }
    : { class: klass, userId, organizationId: null, ownerUserId: userId, visibility: null, urn: `hrn-test-${generateId().slice(-8)}` });
}
const judgeFor = async (appId: string, memoryId: string) => (await import('../../../lib/appMemoryLinks.js')).judgeAppLinks(db as never, appId, { onlyMemoryIds: [memoryId] });
/** A pure key of `appId` holding the `grant:read` scope: the shape a `memory.read` grant reaches (#5321). */
async function scopedKey(appId: string): Promise<AuthContext> {
  const k = await db.appKey.create({ data: { appId, keyHash: generateId(), keyPreview: 'k' } });
  await db.$executeRawUnsafe(
    `INSERT INTO app_key_scopes (id, app_key_id, scope, granted_by_user_id) VALUES ($1, $2, 'grant:read', $3)`, generateId(), k.id, otto);
  return keyAuth(appId, { appKeyId: k.id });
}
/** An ACTIVE `memory.read` grant held by `appId`, given by `giver`, written around the ceremony (the read is what is pinned). */
const grantRead = (appId: string, memoryId: string, giver: string) => insertGrantUnguarded({ appId, userId: giver } as World, {
  user_id: null, grantee_app_id: appId, issuer_user_id: giver, action: 'memory.read', action_values: { memory: memoryId },
  activated_at: raw(DB_NOW), verification_kind: 'PASSKEY', verified_by: giver,
} as never);
async function reachFor(auth: AuthContext, memoryId: string) {
  const mcp = await canReadMemory(db as never, auth, memoryId);
  const graphql = (await getAccessibleMemoryIds({ db, ...auth } as unknown as Context, memoryId)).includes(memoryId);
  return { mcp, graphql };
}

beforeEach(async () => {
  await cleanDb(db);
  await upsertPlatformActions(db);
  const made = await createDbOrgAndGraph(db, { orgName: 'links5185', graphName: 'base' });
  org = made.org;
  const person = async (n: number, h: string) =>
    (await db.user.create({ data: { id: generateId(), githubId: 5_185_000 + n, githubUsername: h, handle: `${h}-${generateId().slice(-6)}` } })).id;
  [alice, bob, carol, otto] = [await person(1, 'alice'), await person(2, 'bob'), await person(3, 'carol'), await person(4, 'otto')];
  for (const u of [alice, bob]) await db.orgMember.create({ data: { organizationId: org.id, userId: u, role: 'READER' } });
  orgApp = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'OrgApp', urn: `${org.urn}:orgapp` } as never });
  userApp = await db.app.create({ data: { id: generateId(), ownerUserId: otto, name: 'UserApp', urn: `otto-${generateId().slice(-6)}:userapp` } as never });
  await db.appMember.create({ data: { appId: orgApp.id, userId: alice, role: 'member' } });
  await db.appMember.create({ data: { appId: orgApp.id, userId: bob, role: 'member' } });
  await db.appMember.create({ data: { appId: userApp.id, userId: alice, role: 'member' } });
  await db.appMember.create({ data: { appId: userApp.id, userId: otto, role: 'owner' } });
});

describe('attachMemoryToApp: the door', () => {
  it('links a readable knowledge, personal and private memory, and the memory row is byte-identical', async () => {
    {
      const m = await memory({});
      const before = await db.memory.findUniqueOrThrow({ where: { id: m.id } });
      const out = await attach(asUser(alice), m.id, orgApp.id);
      expect(out.id).toBe(m.id);
      expect(await db.memory.findUniqueOrThrow({ where: { id: m.id } })).toEqual(before);
      expect(await links(m.id)).toMatchObject([{ appId: orgApp.id, attachedBy: alice }]);
    }
    const own = await personal(alice, 'org');
    const privateOwn = await personal(alice, 'org', 'private');
    for (const m of [own, privateOwn]) {
      const before = await db.memory.findUniqueOrThrow({ where: { id: m.id } });
      await attach(asUser(alice), m.id, orgApp.id);
      expect(await db.memory.findUniqueOrThrow({ where: { id: m.id } })).toEqual(before);
    }
  });

  it('links one memory into two Apps; detach from one leaves the other', async () => {
    const m = await memory({});
    await attach(asUser(alice), m.id, orgApp.id);
    await attach(asUser(alice), m.id, userApp.id);
    expect((await links(m.id)).map((l) => l.appId).sort()).toEqual([orgApp.id, userApp.id].sort());
    expect(await detach(asUser(alice), m.id, orgApp.id)).toBe(true);
    expect(await links(m.id)).toMatchObject([{ appId: userApp.id }]);
  });

  it('a link already held is success and writes nothing; two concurrent attaches make one row', async () => {
    const m = await memory({});
    await Promise.all([attach(asUser(alice), m.id, orgApp.id), attach(asUser(alice), m.id, orgApp.id)]);
    await attach(asUser(alice), m.id, orgApp.id);
    expect(await links(m.id)).toHaveLength(1);
  });

  it('refuses a system memory typed, an unreadable one as a missing one, in the table order', async () => {
    const sys = await memory({ class: 'system', visibility: null });
    await db.orgMember.create({ data: { organizationId: org.id, userId: carol, role: 'READER' } });
    // alice reads nothing of a system memory in her own right: the miss answers first.
    expect(await refusal(attach(asUser(alice), sys.id, orgApp.id))).toMatchObject({ code: 'MEMORY_NOT_FOUND' });
    // A platform admin reads it in their own right: now the class answers.
    const admin = await db.user.create({ data: { id: generateId(), githubId: 5_185_100, githubUsername: 'adm', roles: ['ADMIN'] } });
    await db.appMember.create({ data: { appId: orgApp.id, userId: admin.id, role: 'member' } });
    const err = await attach({ db, userId: admin.id, roles: ['ADMIN'] } as Context, sys.id, orgApp.id).then(() => null, (e: any) => e);
    expect(err?.extensions).toMatchObject({ code: 'UNSUPPORTED_MEMORY_CLASS', memoryClass: 'system' });
    expect(await links(sys.id)).toEqual([]);
    // Unknown, deleted and unreadable are one answer.
    const hidden = await personal(otto, 'user');
    const gone = await memory({});
    await db.memory.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });
    const norm = (r: { code: string; message: string } | null, id: string) => r && { code: r.code, message: r.message.split(id).join('<ref>') };
    const unknownId = generateId();
    const answers = [
      norm(await refusal(attach(asUser(alice), hidden.id, orgApp.id)), hidden.id),
      norm(await refusal(attach(asUser(alice), gone.id, orgApp.id)), gone.id),
      norm(await refusal(attach(asUser(alice), unknownId, orgApp.id)), unknownId),
    ];
    expect(answers[0]).toMatchObject({ code: 'MEMORY_NOT_FOUND' });
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
  });

  it('person only: no user, an App key, a run, a worker session and an impersonation are refused', async () => {
    const m = await memory({});
    const noUser = await attach({ db, roles: [] } as Context, m.id, orgApp.id).then(() => null, (e: any) => e);
    expect(codeOf(noUser)).toBe('UNAUTHENTICATED');
    const shapes: Array<Partial<Context>> = [
      { appKeyId: 'k1' }, { sessionId: 's1' }, { sessionBindingRefused: true }, { impersonation: { orgId: org.id } as never },
      { clientId: 'run:r1' },
    ];
    const answers = await Promise.all(shapes.map((s) => refusal(attach(asUser(alice, s), m.id, orgApp.id))));
    for (const a of answers) expect(a).toMatchObject({ code: 'FORBIDDEN', message: 'Forbidden' });
    expect(await links(m.id)).toEqual([]);
  });

  it('the App side: unknown, deleted and not-a-member are the same FORBIDDEN bytes; an uninstalled App answers APP_UNINSTALLED', async () => {
    const m = await memory({});
    const deleted = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Gone', urn: `${org.urn}:gone`, deletedAt: new Date() } as never });
    await db.orgMember.create({ data: { organizationId: org.id, userId: carol, role: 'READER' } });
    const unknown = await refusal(attach(asUser(carol), m.id, generateId()));
    const del = await refusal(attach(asUser(carol), m.id, deleted.id));
    const nonMember = await refusal(attach(asUser(carol), m.id, orgApp.id));
    expect(del).toMatchObject({ code: 'FORBIDDEN', message: 'Forbidden' });
    expect(unknown).toEqual(del);
    expect(nonMember).toEqual(del);
    await db.app.update({ where: { id: orgApp.id }, data: { uninstalledAt: new Date() } });
    expect(await refusal(attach(asUser(alice), m.id, orgApp.id))).toMatchObject({ code: 'APP_UNINSTALLED' });
    // a non-member of an uninstalled App still gets the one FORBIDDEN, not APP_UNINSTALLED
    expect(await refusal(attach(asUser(carol), m.id, orgApp.id))).toEqual(del);
  });

  it('refuses a memory the attacher reads only through another App (own right, #1349)', async () => {
    const other = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Other', urn: `${org.urn}:other` } as never });
    await db.appMember.create({ data: { appId: other.id, userId: alice, role: 'member' } });
    const team = await memory({ class: 'app', appId: other.id, visibility: null });
    expect(await refusal(attach(asUser(alice), team.id, orgApp.id))).toMatchObject({ code: 'MEMORY_NOT_FOUND' });
  });
});

/** Hold the contested anchors on a separate connection, run `change` under them, and keep them until `release`. */
async function hold(anchors: Array<{ kind: 'app' | 'memory' | 'user' | 'org'; id: string }>, change: (tx: any) => Promise<unknown>) {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let held!: () => void;
  const isHeld = new Promise<void>((r) => { held = r; });
  const done = db.$transaction(async (tx) => {
    await lockAuthorityAnchors(tx, anchors, 'exclusive');
    await change(tx);
    held();
    await gate;
  }, { timeout: 20_000 });
  await isHeld;
  return { release, done };
}

describe('attach waits for its revokers (the second of two writers really waits)', () => {
  it('attach vs a concurrent App delete: waits on the App anchor, then writes no link', async () => {
    const m = await memory({});
    const holder = await hold([{ kind: 'app', id: orgApp.id }], (tx) => tx.app.update({ where: { id: orgApp.id }, data: { deletedAt: new Date() } }));
    const racing = attach(asUser(alice), m.id, orgApp.id);
    try { await waitForLockWaitersOfType(db, 'advisory', 1); } finally { holder.release(); await holder.done; }
    await expect(racing).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' }, message: 'Forbidden' });
    expect(await links(m.id)).toEqual([]);
  });

  it('attach vs a concurrent uninstall: waits on the App anchor, then answers APP_UNINSTALLED and writes no link', async () => {
    const m = await memory({});
    const holder = await hold([{ kind: 'app', id: orgApp.id }], (tx) => tx.app.update({ where: { id: orgApp.id }, data: { uninstalledAt: new Date() } }));
    const racing = attach(asUser(alice), m.id, orgApp.id);
    try { await waitForLockWaitersOfType(db, 'advisory', 1); } finally { holder.release(); await holder.done; }
    await expect(racing).rejects.toMatchObject({ extensions: { code: 'APP_UNINSTALLED' } });
    expect(await links(m.id)).toEqual([]);
  });

  it('attach vs loss of membership: waits, then is refused', async () => {
    const m = await memory({});
    const holder = await hold([{ kind: 'app', id: orgApp.id }], (tx) => tx.appMember.delete({ where: { appId_userId: { appId: orgApp.id, userId: alice } } }));
    const racing = attach(asUser(alice), m.id, orgApp.id);
    try { await waitForLockWaitersOfType(db, 'advisory', 1); } finally { holder.release(); await holder.done; }
    await expect(racing).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' }, message: 'Forbidden' });
    expect(await links(m.id)).toEqual([]);
  });

  it('detach vs a transfer: the former owner, judged on the rows after the wait, removes nothing', async () => {
    const m = await personal(alice, 'org');
    await db.appMember.update({ where: { appId_userId: { appId: orgApp.id, userId: bob } }, data: { role: 'member' } });
    await db.appMemoryLink.createMany({ data: [{ appId: orgApp.id, memoryId: m.id, attachedBy: alice }, { appId: orgApp.id, memoryId: m.id, attachedBy: bob }] });
    const holder = await hold([{ kind: 'memory', id: m.id }], (tx) => tx.memory.update({ where: { id: m.id }, data: { userId: carol } }));
    const racing = detach(asUser(alice), m.id, orgApp.id);
    try { await waitForLockWaitersOfType(db, 'advisory', 1); } finally { holder.release(); await holder.done; }
    // alice is still the attacher of her own row only: she is no longer the owner, so bob's link stays.
    await expect(racing).resolves.toBe(true);
    expect((await links(m.id)).map((l) => l.attachedBy)).toEqual([bob]);
  });

  it('attach vs a transfer of the memory: waits on the memory anchor, then judges the new owner (the attacher no longer reads it)', async () => {
    const m = await personal(alice, 'org');
    const holder = await hold([{ kind: 'memory', id: m.id }], (tx) => tx.memory.update({ where: { id: m.id }, data: { userId: carol } }));
    const racing = attach(asUser(alice), m.id, orgApp.id);
    try { await waitForLockWaitersOfType(db, 'advisory', 1); } finally { holder.release(); await holder.done; }
    await expect(racing).rejects.toMatchObject({ code: 'MEMORY_NOT_FOUND' });
    expect(await links(m.id)).toEqual([]);
  });
});

// #5321 (cor:dmo:060:22, cor:acl:140:02): an attachment gives no access. Every case below first pins that the link ALONE reads
// nothing for a pure key holding the `grant:read` scope (the shape a grant would reach) and for a userless run, then gives the
// same reach through an ACTIVE `memory.read` grant, the one way an App reads outside its own memories now. The lapse rules are
// the grant's (the giver's own read, judged at every read); the link row stays and is never what decides.
describe('the reach of a link, on both surfaces', () => {
  it('a link alone reads nothing for a pure App key or a userless run; a grant does, and nothing else gains', async () => {
    const m = await memory({});
    const key = await scopedKey(orgApp.id);
    expect(await reachFor(key, m.id)).toEqual({ mcp: false, graphql: false });
    await attach(asUser(alice), m.id, orgApp.id);
    expect(await reachFor(key, m.id)).toEqual({ mcp: false, graphql: false }); // #5321: was true under the #5258 interim
    expect(await reachFor(runAuth(orgApp.id), m.id)).toEqual({ mcp: false, graphql: false });
    await grantRead(orgApp.id, m.id, alice);
    expect(await reachFor(key, m.id)).toEqual({ mcp: true, graphql: true });
    expect(await reachFor(runAuth(orgApp.id), m.id)).toEqual({ mcp: true, graphql: true });
    // Another App's key gains nothing, scoped or not.
    expect(await reachFor(await scopedKey(userApp.id), m.id)).toEqual({ mcp: false, graphql: false });
    expect(await reachFor(keyAuth(userApp.id), m.id)).toEqual({ mcp: false, graphql: false });
  });

  it('a user, an impersonation, a session-bound key, a refused binding and a run with a user id gain nothing from a link or a grant (both surfaces)', async () => {
    // A knowledge memory of an organization alice alone belongs to (as OWNER): she reads it, bob does not, and she links it into
    // the organization's App and grants it. (#5345: a user-owned memory is no grant target, `user-owned`, so not her user tenant.)
    const own = await db.organization.create({ data: { id: generateId(), name: `al-${generateId().slice(-8)}`, urn: `al-${generateId().slice(-8)}` } });
    await db.orgMember.create({ data: { organizationId: own.id, userId: alice, role: 'OWNER' } });
    const mine = await db.memory.create({
      data: { id: generateId(), name: 'mine', urn: `${own.urn}:mine`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: own.id } as never,
    });
    await attach(asUser(alice), mine.id, orgApp.id);
    await grantRead(orgApp.id, mine.id, alice);
    const key = await scopedKey(orgApp.id);
    expect(await reachFor(key, mine.id)).toEqual({ mcp: true, graphql: true }); // the control: the key reads it through the grant
    const shapes: Array<[string, AuthContext]> = [
      ['bob, App selected', { userId: bob, appId: orgApp.id, roles: [], clientId: `user:${bob}` } as AuthContext],
      ['bob, no selection', { userId: bob, roles: [], clientId: `user:${bob}` } as AuthContext],
      ['impersonation', { ...key, impersonation: { orgId: org.id } } as AuthContext],
      ['session-bound key', { ...key, sessionId: generateId() } as AuthContext],
      ['refused binding', { ...key, sessionBindingRefused: true } as AuthContext],
      ['run with a user id', { ...runAuth(orgApp.id), userId: bob } as AuthContext],
    ];
    for (const [name, auth] of shapes) expect({ name, ...(await reachFor(auth, mine.id)) }).toEqual({ name, mcp: false, graphql: false });
  });

  it('a link with a grant reads only: the key cannot write the memory', async () => {
    const m = await memory({});
    await attach(asUser(alice), m.id, orgApp.id);
    const key = await scopedKey(orgApp.id);
    expect(await canReadMemory(db as never, key, m.id)).toBe(false); // the link alone (#5321)
    await grantRead(orgApp.id, m.id, alice);
    expect(await canReadMemory(db as never, key, m.id)).toBe(true);
    expect(await canWriteToMemory(db as never, key, m.id)).toBe(false);
  });

  it('a link with a grant gives no write through GraphQL either: createNode, updateNode and deleteNode with the App key are refused', async () => {
    const m = await memory({});
    const node = await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: 'wnote', name: 'W', content: 'body' } });
    await attach(asUser(alice), m.id, orgApp.id);
    await grantRead(orgApp.id, m.id, alice);
    const key = await scopedKey(orgApp.id);
    expect(await canReadMemory(db as never, key, m.id)).toBe(true); // the key reads it, so the refusals below are the write gate's
    const keyCtx = { db, ...key } as unknown as Context;
    const denied = { code: 'FORBIDDEN', message: 'Forbidden: no write access to this memory' };
    expect(await refusal(M.createNode(null, { input: { memoryRef: m.id, loc: 'new', name: 'N', content: 'x' } }, keyCtx))).toEqual(denied);
    expect(await refusal(M.updateNode(null, { input: { memoryRef: m.id, loc: 'wnote', content: 'changed' } }, keyCtx))).toEqual(denied);
    expect(await refusal(M.deleteNode(null, { nodeRef: node.id }, keyCtx))).toEqual(denied);
    // The control: the same calls reach the write gate and pass it for someone who may write the memory, so the refusals
    // above are the gate's, not argument validation or a missing App key shape.
    const admin = await db.user.create({ data: { id: generateId(), githubId: 5_185_600, githubUsername: 'adm4', roles: ['ADMIN'] } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
    const adminCtx = { db, userId: admin.id, roles: ['ADMIN'] } as unknown as Context;
    expect(await refusal(M.createNode(null, { input: { memoryRef: m.id, loc: 'new', name: 'N', content: 'x' } }, adminCtx))).toBeNull();
    await db.node.deleteMany({ where: { memoryId: m.id, loc: 'new' } });
    expect(await db.node.count({ where: { memoryId: m.id } })).toBe(1);
    expect((await db.node.findUniqueOrThrow({ where: { id: node.id } })).content).toBe('body');
  });

  it('hadron_get_node through the key reads a node of the linked memory only once a grant names it', async () => {
    const m = await memory({});
    await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: 'note', name: 'N', content: 'linked-body-5185' } });
    const urn = `hrn:node:${m.urn.replace(/^hrn:mem:/, '')}:note`;
    const key = await scopedKey(orgApp.id);
    expect(await createTestableMcpServer(key).callToolText('hadron_get_node', { urn })).not.toContain('linked-body-5185');
    await attach(asUser(alice), m.id, orgApp.id);
    expect(await createTestableMcpServer(key).callToolText('hadron_get_node', { urn })).not.toContain('linked-body-5185'); // #5321
    await grantRead(orgApp.id, m.id, alice);
    expect(await createTestableMcpServer(key).callToolText('hadron_get_node', { urn })).toContain('linked-body-5185');
  });

  it('personal and private: links grant nothing; owner personal reach is independent and runs and private stay denied', async () => {
    // (a) a member's own private memory linked into an organization's App: attach succeeds, the key gets nothing.
    const mine = await personal(alice, 'org', 'private');
    await attach(asUser(alice), mine.id, orgApp.id);
    expect(await links(mine.id)).toHaveLength(1);
    expect(await reachFor(await scopedKey(orgApp.id), mine.id)).toEqual({ mcp: false, graphql: false });
    // (b) #6055: the key reads its owner's personal memory independently of the link; private and runs stay denied.
    const ottos = await personal(otto, 'user');
    const ottosPrivate = await personal(otto, 'user', 'private');
    await attach(asUser(otto), ottos.id, userApp.id);
    await attach(asUser(otto), ottosPrivate.id, userApp.id);
    const ukey = await scopedKey(userApp.id);
    expect(await reachFor(ukey, ottos.id)).toEqual({ mcp: true, graphql: true });
    expect(await reachFor(ukey, ottosPrivate.id)).toEqual({ mcp: false, graphql: false });
    expect(await reachFor(runAuth(userApp.id), ottos.id)).toEqual({ mcp: false, graphql: false });
    expect((await reachFor(runAuth(userApp.id), ottosPrivate.id)).mcp).toBe(false);
    // An ACTIVE grant written around the door adds nothing to that owner reach and does not open private memory.
    await grantRead(userApp.id, ottos.id, otto);
    await grantRead(userApp.id, ottosPrivate.id, otto);
    expect(await reachFor(ukey, ottos.id)).toEqual({ mcp: true, graphql: true });
    expect(await reachFor(runAuth(userApp.id), ottosPrivate.id)).toEqual({ mcp: false, graphql: false });
    // (b2) the owner's personal memory is reachable whether a grantee or the owner attached it.
    const shared = await personal(otto, 'user');
    await db.memoryShare.create({ data: { memoryId: shared.id, granteeId: alice, grantorId: otto, role: 'reader' } });
    await attach(asUser(alice), shared.id, userApp.id);
    expect(await links(shared.id)).toHaveLength(1);
    expect(await reachFor(ukey, shared.id)).toEqual({ mcp: true, graphql: true });
    await attach(asUser(otto), shared.id, userApp.id);
    expect(await reachFor(ukey, shared.id)).toEqual({ mcp: true, graphql: true }); // #6055: owner reach, not link reach
    // (c) another person's personal memory shared with the attacher grants the key nothing.
    const theirs = await personal(carol, 'user');
    await db.memoryShare.create({ data: { memoryId: theirs.id, granteeId: alice, grantorId: carol, role: 'reader' } });
    await attach(asUser(alice), theirs.id, userApp.id);
    expect(await links(theirs.id)).toHaveLength(1);
    expect(await reachFor(ukey, theirs.id)).toEqual({ mcp: false, graphql: false });
  });

  it('a grant lapses once per way its giver loses read, restores with the read; the link row stays and decides nothing', async () => {
    const m = await memory({});
    await attach(asUser(alice), m.id, orgApp.id);
    await grantRead(orgApp.id, m.id, alice);
    const key = await scopedKey(orgApp.id);
    expect(await reachFor(key, m.id)).toEqual({ mcp: true, graphql: true });
    // org membership removed
    await db.orgMember.updateMany({ where: { userId: alice, organizationId: org.id }, data: { deletedAt: new Date() } });
    expect(await reachFor(key, m.id)).toEqual({ mcp: false, graphql: false });
    await db.orgMember.updateMany({ where: { userId: alice, organizationId: org.id }, data: { deletedAt: null } });
    expect(await reachFor(key, m.id)).toEqual({ mcp: true, graphql: true });
    // the memory leaves her reach (visibility removed and moved to another tenant)
    await db.memory.update({ where: { id: m.id }, data: { organizationId: null, ownerUserId: carol, visibility: null } });
    expect(await reachFor(key, m.id)).toEqual({ mcp: false, graphql: false });
    expect(await links(m.id)).toHaveLength(1);
    // a share revoked: the attachment judge still reports the grantee's link inert, and the row stays.
    const sharedMem = await personal(carol, 'user');
    await db.memoryShare.create({ data: { memoryId: sharedMem.id, granteeId: alice, grantorId: carol, role: 'reader' } });
    await attach(asUser(alice), sharedMem.id, userApp.id);
    expect((await judgeFor(userApp.id, sharedMem.id)).every((l) => !l.active)).toBe(true);
    await db.memoryShare.deleteMany({ where: { memoryId: sharedMem.id } });
    expect((await links(sharedMem.id)).length).toBe(1);
    // a soft-deleted memory is read by nobody
    const m2 = await memory({});
    await attach(asUser(alice), m2.id, orgApp.id);
    await grantRead(orgApp.id, m2.id, alice);
    await db.memory.update({ where: { id: m2.id }, data: { deletedAt: new Date() } });
    expect(await reachFor(key, m2.id)).toEqual({ mcp: false, graphql: false });
    // an erased giver leaves the grant active (cor:acl:140:08); under #5258 a deleted attacher's link went inert, and it still does
    const m4 = await memory({});
    await attach(asUser(alice), m4.id, orgApp.id);
    await grantRead(orgApp.id, m4.id, alice);
    expect(await reachFor(key, m4.id)).toEqual({ mcp: true, graphql: true });
    await db.user.update({ where: { id: alice }, data: { deletedAt: new Date() } });
    expect(await reachFor(key, m4.id)).toEqual({ mcp: true, graphql: true }); // #5321: the grant, not the link
    expect((await judgeFor(orgApp.id, m4.id)).map((l) => l.active)).toEqual([false]); // the link row is there, inert
    expect(await links(m4.id)).toHaveLength(1);
    await db.user.update({ where: { id: alice }, data: { deletedAt: null } });
    // an App that is uninstalled reads nothing through its grants
    const m3 = await memory({});
    await attach(asUser(alice), m3.id, orgApp.id);
    await grantRead(orgApp.id, m3.id, alice);
    expect(await reachFor(key, m3.id)).toEqual({ mcp: true, graphql: true });
    await db.app.update({ where: { id: orgApp.id }, data: { uninstalledAt: new Date() } });
    expect(await reachFor(key, m3.id)).toEqual({ mcp: false, graphql: false });
  });

  it('a link whose attacher reads only through another App grants nothing, nor does a grant naming that team space', async () => {
    const other = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Other', urn: `${org.urn}:other2` } as never });
    await db.appMember.create({ data: { appId: other.id, userId: alice, role: 'member' } });
    const team = await memory({ class: 'app', appId: other.id, visibility: null });
    // A row written around the door (or left from before): it reaches nothing.
    await db.appMemoryLink.create({ data: { appId: orgApp.id, memoryId: team.id, attachedBy: alice } });
    expect(await reachFor(keyAuth(orgApp.id), team.id)).toEqual({ mcp: false, graphql: false });
    await grantRead(orgApp.id, team.id, alice);
    expect(await reachFor(await scopedKey(orgApp.id), team.id)).toEqual({ mcp: false, graphql: false });
  });

  it('a system memory linked and granted around the door reaches nothing, even from a giver who reads it', async () => {
    const sys = await memory({ class: 'system', visibility: null });
    const admin = await db.user.create({ data: { id: generateId(), githubId: 5_185_101, githubUsername: 'adm2', roles: ['ADMIN'] } });
    // The control: an ordinary memory this admin reads reaches the key through their grant; the system one does not.
    const plain = await memory({});
    await db.appMemoryLink.createMany({ data: [
      { appId: orgApp.id, memoryId: sys.id, attachedBy: admin.id },
      { appId: orgApp.id, memoryId: plain.id, attachedBy: admin.id },
    ] });
    const key = await scopedKey(orgApp.id);
    expect(await reachFor(key, plain.id)).toEqual({ mcp: false, graphql: false }); // the links alone (#5321)
    await grantRead(orgApp.id, plain.id, admin.id);
    await grantRead(orgApp.id, sys.id, admin.id);
    expect(await reachFor(key, plain.id)).toEqual({ mcp: true, graphql: true });
    expect(await reachFor(key, sys.id)).toEqual({ mcp: false, graphql: false });
  });

  it('the key\'s memory listing (the access map) carries a granted memory READ_ONLY, a merely linked one not at all, and no other shape does', async () => {
    const m = await memory({});
    await attach(asUser(alice), m.id, orgApp.id);
    const key = await scopedKey(orgApp.id);
    expect((await getMemoryAccess(db as never, key)).has(m.id)).toBe(false); // #5321: the link alone
    await grantRead(orgApp.id, m.id, alice);
    expect((await getMemoryAccess(db as never, key)).get(m.id)).toBe('READ_ONLY');
    expect((await getMemoryAccess(db as never, await scopedKey(userApp.id))).has(m.id)).toBe(false);
    expect((await getMemoryAccess(db as never, { ...key, impersonation: { orgId: org.id } } as AuthContext)).has(m.id)).toBe(false);
  });
});

describe('detachMemoryFromApp', () => {
  it('who may detach, and the answers of the table', async () => {
    const m = await memory({});
    await attach(asUser(alice), m.id, orgApp.id);
    // bob reads the memory and has no authority over the link: FORBIDDEN; carol cannot read it: the missing-memory answer.
    expect(await refusal(detach(asUser(bob), m.id, orgApp.id))).toMatchObject({ code: 'FORBIDDEN', message: 'Forbidden' });
    expect(await refusal(detach(asUser(carol), m.id, orgApp.id))).toMatchObject({ code: 'MEMORY_NOT_FOUND' });
    expect(await links(m.id)).toHaveLength(1);
    // the App's manager removes every link of that memory in that App
    await db.appMember.update({ where: { appId_userId: { appId: orgApp.id, userId: bob } }, data: { role: 'owner' } });
    await attach(asUser(bob), m.id, orgApp.id);
    expect(await links(m.id)).toHaveLength(2);
    expect(await detach(asUser(bob), m.id, orgApp.id)).toBe(true);
    expect(await links(m.id)).toEqual([]);
    // no link, and the caller may detach: success, nothing written
    expect(await detach(asUser(bob), m.id, orgApp.id)).toBe(true);
  });

  it('an administrator of the memory\'s organization removes the links of that memory, with no say over the App', async () => {
    const m = await memory({});
    await attach(asUser(alice), m.id, orgApp.id);
    const other = await db.user.create({ data: { id: generateId(), githubId: 5_185_400, githubUsername: 'orgadmin', handle: `orgadmin-${generateId().slice(-6)}` } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: other.id, role: 'ADMIN' } });
    expect(await detach(asUser(other.id), m.id, orgApp.id)).toBe(true);
    expect(await links(m.id)).toEqual([]);
  });

  it('the memory-org administrator arm stands alone: an admin of the memory\'s organization, with no relation to the App\'s, detaches', async () => {
    const orgB = await db.organization.create({ data: { id: generateId(), name: 'org-b-5185', urn: 'org-b-5185.example' } });
    const memB = await db.memory.create({ data: { id: generateId(), name: 'mb', urn: `${orgB.urn}:mb`, class: 'knowledge', visibility: 'PUBLIC', organizationId: orgB.id } as never });
    await attach(asUser(alice), memB.id, orgApp.id); // public knowledge of another tenant: alice reads it, links it into orgApp
    expect(await links(memB.id)).toHaveLength(1);
    const adminB = await db.user.create({ data: { id: generateId(), githubId: 5_185_700, githubUsername: 'admb', handle: `admb-${generateId().slice(-6)}` } });
    // no say over orgApp (not its org's member, not an App member): refused, can read the public memory, so FORBIDDEN
    expect(await refusal(detach(asUser(adminB.id), memB.id, orgApp.id))).toMatchObject({ code: 'FORBIDDEN' });
    await db.orgMember.create({ data: { organizationId: orgB.id, userId: adminB.id, role: 'ADMIN' } });
    expect(await detach(asUser(adminB.id), memB.id, orgApp.id)).toBe(true);
    expect(await links(memB.id)).toEqual([]);
  });

  it('#5670: a memory-org administrator who does not manage the App is refused on an organization-anchored private or personal memory; the owner and the App manager still detach', async () => {
    const orgB = await db.organization.create({ data: { id: generateId(), name: 'org-b-5670', urn: 'org-b-5670.example' } });
    const emp = await db.user.create({ data: { id: generateId(), githubId: 5_670_100, githubUsername: 'emp', handle: `emp-${generateId().slice(-6)}` } });
    const adminB = await db.user.create({ data: { id: generateId(), githubId: 5_670_101, githubUsername: 'admb5670', handle: `admb5670-${generateId().slice(-6)}` } });
    await db.orgMember.create({ data: { organizationId: orgB.id, userId: emp.id, role: 'READER' } });
    await db.orgMember.create({ data: { organizationId: orgB.id, userId: adminB.id, role: 'ADMIN' } });
    await db.appMember.create({ data: { appId: orgApp.id, userId: emp.id, role: 'member' } });
    for (const klass of ['private', 'personal'] as const) {
      const m = await db.memory.create({ data: { id: generateId(), name: `m-${klass}`, urn: `${orgB.urn}:${klass}-${generateId().slice(-6)}`, class: klass, userId: emp.id, visibility: null, organizationId: orgB.id } as never });
      await attach(asUser(emp.id), m.id, orgApp.id);
      expect(await links(m.id)).toHaveLength(1);
      // the administrator cannot read an employee's own memory, so the answer is the missing-memory one; the link stays
      expect(await refusal(detach(asUser(adminB.id), m.id, orgApp.id))).toMatchObject({ code: 'MEMORY_NOT_FOUND' });
      expect(await links(m.id)).toHaveLength(1);
      // controls: the owner detaches; the App's manager detaches
      expect(await detach(asUser(emp.id), m.id, orgApp.id)).toBe(true);
      expect(await links(m.id)).toEqual([]);
      await attach(asUser(emp.id), m.id, orgApp.id);
      await db.appMember.update({ where: { appId_userId: { appId: orgApp.id, userId: bob } }, data: { role: 'owner' } });
      expect(await detach(asUser(bob), m.id, orgApp.id)).toBe(true);
      expect(await links(m.id)).toEqual([]);
      await db.appMember.update({ where: { appId_userId: { appId: orgApp.id, userId: bob } }, data: { role: 'member' } });
    }
  });

  it('#5670: a memory-org administrator still detaches a group and an app memory', async () => {
    const orgB = await db.organization.create({ data: { id: generateId(), name: 'org-c-5670', urn: 'org-c-5670.example' } });
    const adminB = await db.user.create({ data: { id: generateId(), githubId: 5_670_200, githubUsername: 'admc5670', handle: `admc5670-${generateId().slice(-6)}` } });
    await db.orgMember.create({ data: { organizationId: orgB.id, userId: adminB.id, role: 'ADMIN' } });
    for (const klass of ['group', 'app'] as const) {
      const m = await db.memory.create({ data: { id: generateId(), name: `m-${klass}`, urn: `${orgB.urn}:${klass}-${generateId().slice(-6)}`, class: klass, visibility: klass === 'group' ? 'GROUP' : null, organizationId: orgB.id, ...(klass === 'app' ? { appId: orgApp.id } : {}) } as never });
      await db.appMemoryLink.create({ data: { appId: orgApp.id, memoryId: m.id, attachedBy: alice } });
      expect(await detach(asUser(adminB.id), m.id, orgApp.id)).toBe(true);
      expect(await links(m.id)).toEqual([]);
    }
  });

  it('the attacher removes their own link even after losing read; the memory never changes', async () => {
    const m = await memory({});
    await attach(asUser(alice), m.id, orgApp.id);
    const before = await db.memory.findUniqueOrThrow({ where: { id: m.id } });
    await db.orgMember.updateMany({ where: { userId: alice, organizationId: org.id }, data: { deletedAt: new Date() } });
    expect(await detach(asUser(alice), m.id, orgApp.id)).toBe(true);
    expect(await links(m.id)).toEqual([]);
    expect(await db.memory.findUniqueOrThrow({ where: { id: m.id } })).toEqual(before);
  });

  it('person only, and an unknown or deleted App is FORBIDDEN', async () => {
    const m = await memory({});
    await attach(asUser(alice), m.id, orgApp.id);
    expect(codeOf(await detach({ db, roles: [] } as Context, m.id, orgApp.id).then(() => null, (e: any) => e))).toBe('UNAUTHENTICATED');
    expect(await refusal(detach(asUser(alice, { appKeyId: 'k' }), m.id, orgApp.id))).toMatchObject({ code: 'FORBIDDEN' });
    const deleted = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Gone', urn: `${org.urn}:gone2`, deletedAt: new Date() } as never });
    expect(await refusal(detach(asUser(alice), m.id, deleted.id))).toMatchObject({ code: 'FORBIDDEN', message: 'Forbidden' });
  });
});

describe('detach is no App-existence oracle for a caller who cannot read the memory', () => {
  it('an existing, an unknown and a deleted App answer the same missing-memory error', async () => {
    const hidden = await personal(otto, 'user'); // alice cannot read it
    const deleted = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Gone', urn: `${org.urn}:gone3`, deletedAt: new Date() } as never });
    const norm = (r: { code: string; message: string } | null) => r && { code: r.code, message: r.message.split(hidden.id).join('<ref>') };
    const a = norm(await refusal(detach(asUser(alice), hidden.id, orgApp.id)));
    const b = norm(await refusal(detach(asUser(alice), hidden.id, generateId())));
    const c = norm(await refusal(detach(asUser(alice), hidden.id, deleted.id)));
    expect(a).toMatchObject({ code: 'MEMORY_NOT_FOUND' });
    expect(b).toEqual(a);
    expect(c).toEqual(a);
  });
});

describe('detach for a caller who CAN read the memory, with a missing App', () => {
  it('an unknown App, a deleted App and an existing App with no say over the link all answer the same FORBIDDEN', async () => {
    const m = await memory({}); // alice reads it (org reader)
    const deleted = await db.app.create({
      data: { id: generateId(), organizationId: org.id, name: 'Gone', urn: `${org.urn}:gone4`, deletedAt: new Date() } as never,
    });
    const norm = (r: { code: string; message: string } | null) => r && { code: r.code, message: r.message.split(m.id).join('<ref>') };
    const unknown = norm(await refusal(detach(asUser(alice), m.id, generateId())));
    const gone = norm(await refusal(detach(asUser(alice), m.id, deleted.id)));
    // The third cell: an EXISTING App, with a link made by someone else; bob reads the memory and has no say over that link.
    await attach(asUser(alice), m.id, orgApp.id);
    const noSay = norm(await refusal(detach(asUser(bob), m.id, orgApp.id)));
    expect(unknown).toMatchObject({ code: 'FORBIDDEN' });
    expect(gone).toEqual(unknown);
    expect(noSay).toEqual(unknown);
    expect(await links(m.id)).toHaveLength(1); // the refused detach removed nothing
  });
});

describe('a throwing own-right judgement', () => {
  it('makes only that link inert; the rest of the listing survives and a fail-open catch would not', async () => {
    const good = await memory({});
    const bad = await memory({});
    await attach(asUser(alice), good.id, orgApp.id);
    await attach(asUser(alice), bad.id, orgApp.id);
    try {
      registerOwnRightReader((async (c: Context, memoryId: string) => {
        if (memoryId === bad.id) throw new Error('boom');
        return holdsContentReadIndependently(c, memoryId);
      }) as never);
      const judged = await (await import('../../../lib/appMemoryLinks.js')).judgeAppLinks(db as never, orgApp.id);
      expect(judged.find((j) => j.memoryId === good.id)?.active).toBe(true);
      expect(judged.find((j) => j.memoryId === bad.id)?.active).toBe(false);
    } finally {
      registerOwnRightReader(holdsContentReadIndependently as never);
    }
  });
});

describe('GraphQL memory(ref:) for a linked knowledge memory of another tenant', () => {
  it('the key reads the record once granted, not when merely linked, and not before', async () => {
    const m = await memory({});
    const keyCtx = { db, ...(await scopedKey(userApp.id)) } as unknown as Context;
    const get = (id: string) => (resolvers.Query as any).memory(null, { ref: id }, keyCtx).then((r: any) => r?.id ?? null, () => null);
    expect(await get(m.id)).toBeNull();
    await attach(asUser(alice), m.id, userApp.id);
    expect(await get(m.id)).toBeNull(); // #5321: was the record under the #5258 interim
    await grantRead(userApp.id, m.id, alice);
    expect(await get(m.id)).toBe(m.id);
  });
});

describe('GraphQL memory(ref:) for a linked personal memory of the App owner', () => {
  it('the key reads owner personal with or without a link, while private and run reads remain denied', async () => {
    const ottos = await personal(otto, 'user');
    const ottosPrivate = await personal(otto, 'user', 'private');
    const keyCtx = { db, ...(await scopedKey(userApp.id)) } as unknown as Context;
    const runCtx = { db, appId: userApp.id, roles: [], clientId: 'run:r1' } as unknown as Context;
    const get = (c: Context, id: string) => (resolvers.Query as any).memory(null, { ref: id }, c).then((r: any) => r?.id ?? null, () => null);
    expect(await get(keyCtx, ottos.id)).toBe(ottos.id);
    await attach(asUser(otto), ottos.id, userApp.id);
    await attach(asUser(otto), ottosPrivate.id, userApp.id);
    expect(await get(keyCtx, ottos.id)).toBe(ottos.id); // #6055: owner reach, not link reach
    expect(await get(keyCtx, ottosPrivate.id)).toBeNull(); // #5321: was the record under the #5258 interim
    expect(await get(runCtx, ottosPrivate.id)).toBeNull();
  });
});

describe('the links of a soft-deleted memory', () => {
  it('cannot be detached (the memory is missing to every caller) and sit inert; its grant reads again on restore', async () => {
    const m = await memory({});
    await attach(asUser(alice), m.id, orgApp.id);
    await grantRead(orgApp.id, m.id, alice);
    const key = await scopedKey(orgApp.id);
    await db.memory.update({ where: { id: m.id }, data: { deletedAt: new Date() } });
    expect(await refusal(detach(asUser(alice), m.id, orgApp.id))).toMatchObject({ code: 'MEMORY_NOT_FOUND' });
    expect(await links(m.id)).toHaveLength(1);
    expect(await reachFor(key, m.id)).toEqual({ mcp: false, graphql: false });
    await db.memory.update({ where: { id: m.id }, data: { deletedAt: null } });
    expect(await reachFor(key, m.id)).toEqual({ mcp: true, graphql: true });
  });
});

describe('App.attachedMemories', () => {
  const field = (appId: string, c: Context) => (resolvers as any).App.attachedMemories({ id: appId }, {}, c);

  it('lists the links with their attacher and whether they count, to a viewer who reads the memory in their own right', async () => {
    const m = await memory({});
    await attach(asUser(alice), m.id, orgApp.id);
    const seen = await field(orgApp.id, asUser(bob));
    expect(seen).toMatchObject([{ attachedById: alice, active: true }]);
    expect(seen[0].memory.id).toBe(m.id);
    await db.orgMember.updateMany({ where: { userId: alice, organizationId: org.id }, data: { deletedAt: new Date() } });
    expect(await field(orgApp.id, asUser(bob))).toMatchObject([{ active: false }]);
  });

  it('omits an entry whose memory the viewer cannot read, and counts none', async () => {
    const mine = await personal(alice, 'org');
    await attach(asUser(alice), mine.id, orgApp.id);
    expect(await field(orgApp.id, asUser(bob))).toEqual([]);
    expect(await field(orgApp.id, asUser(alice))).toHaveLength(1);
  });

  // The roster guard in App.attachedMemories (appRosterWithheld) is a second line behind loadReadableNestedApp: every caller the guard
  // would withhold from (an impersonated owner, a member, an administrator) already gets [] before it runs, so no viewer reaches
  // attachedById: null today and the branch cannot be pinned from outside. The tests below pin the first line.
  it('a user-owned App\'s links are the owner\'s alone: neither a member nor a platform administrator sees them', async () => {
    const m = await memory({ visibility: 'PUBLIC' });
    await attach(asUser(alice), m.id, userApp.id);
    // the owner sees who attached it; another member of the user-owned App does not (#2089), nor learns it any other way.
    expect(await field(userApp.id, asUser(otto))).toMatchObject([{ attachedById: alice }]);
    // nobody else reaches a user-owned App's links: not a platform administrator, not another member (the roster guard in the
    // field stays as the second line)
    const admin = await db.user.create({ data: { id: generateId(), githubId: 5_185_500, githubUsername: 'adm3', roles: ['ADMIN'] } });
    expect(await field(userApp.id, asUser(admin.id, { roles: ['ADMIN'] }))).toEqual([]);
    expect(await field(userApp.id, asUser(alice))).toBeNull(); // #5636: a plain member reads the App, and the links answer null = withheld (was an empty list)
  });

  it('reaches no other App\'s links', async () => {
    const m = await memory({});
    await attach(asUser(alice), m.id, userApp.id);
    expect(await field(orgApp.id, asUser(alice))).toEqual([]);
  });
});

describe('the own-right reader is a registration, and a missing one fails closed', () => {
  // #5321: a link's `active` is what AppAttachedMemory.active shows; it no longer gives the App any read.
  const activeIds = async (appId: string) => (await judgeAppLinks(db as never, appId)).filter((l) => l.active).map((l) => l.memoryId);
  it('with no reader registered every link counts for nothing, and one warning is logged', async () => {
    const m = await memory({});
    await attach(asUser(alice), m.id, orgApp.id);
    expect(await activeIds(orgApp.id)).toEqual([m.id]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    registerOwnRightReader(null);
    try {
      expect(await activeIds(orgApp.id)).toEqual([]);
      expect(await activeIds(orgApp.id)).toEqual([]);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('no_own_right_reader'))).toHaveLength(1);
    } finally {
      registerOwnRightReader(holdsContentReadIndependently as never);
      warn.mockRestore();
    }
    expect(await activeIds(orgApp.id)).toEqual([m.id]);
  });
});

describe('merge, erasure and hard deletes', () => {
  it('a merge moves the attacher, and a link both accounts hold is kept once', async () => {
    const m = await memory({});
    const m2 = await memory({});
    const twin = await db.user.create({ data: { id: generateId(), githubId: 5_185_200, githubUsername: 'twin', handle: `twin-${generateId().slice(-6)}` } });
    await db.appMemoryLink.createMany({ data: [
      { appId: orgApp.id, memoryId: m.id, attachedBy: alice },
      { appId: orgApp.id, memoryId: m.id, attachedBy: twin.id },
      { appId: orgApp.id, memoryId: m2.id, attachedBy: twin.id },
    ] });
    await mergeUsers(db as never, { sourceUserId: twin.id, targetUserId: alice } as never);
    expect((await db.appMemoryLink.findMany({ where: { appId: orgApp.id } })).map((l) => `${l.memoryId}:${l.attachedBy}`).sort())
      .toEqual([`${m.id}:${alice}`, `${m2.id}:${alice}`].sort());
  });

  it('a hard-deleted App, memory or attacher takes its rows', async () => {
    const m = await memory({});
    const m2 = await memory({});
    const temp = await db.user.create({ data: { id: generateId(), githubId: 5_185_300, githubUsername: 'temp', handle: `temp-${generateId().slice(-6)}` } });
    await db.appMemoryLink.createMany({ data: [
      { appId: orgApp.id, memoryId: m.id, attachedBy: alice },
      { appId: userApp.id, memoryId: m2.id, attachedBy: alice },
      { appId: orgApp.id, memoryId: m2.id, attachedBy: temp.id },
    ] });
    await db.user.delete({ where: { id: temp.id } });
    expect(await db.appMemoryLink.count({ where: { attachedBy: temp.id } })).toBe(0);
    await db.memory.delete({ where: { id: m.id } });
    expect(await db.appMemoryLink.count({ where: { memoryId: m.id } })).toBe(0);
    await db.app.delete({ where: { id: userApp.id } });
    expect(await db.appMemoryLink.count({ where: { appId: userApp.id } })).toBe(0);
  });
});
