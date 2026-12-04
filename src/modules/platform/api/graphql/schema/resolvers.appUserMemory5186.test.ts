/**
 * #5186 (A4 of #5182, cor:dmo:060:20): personal and private memories in a USER-OWNED App. The person with no
 * organization who owns the App, and each member they invite, hold their own memory: the user is owner and tenant
 * (organizationId null), the URN roots on the caller's handle, `createMemoryInApp` and `attachMemoryToApp` agree, the
 * App owner never reads a member's memory (S6) and the member never reads the owner's, on any gate.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent, createDbAppMember } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { canReadMemoryRecord as gate, getAccessibleMemoryIds, requireMemoryWriteAccess } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { canReadMemory, canWriteToMemory } from '../../../../core/mcp/access-control.js';
import { creatableAppUserMemoryClasses } from './appUserMemoryEligibility.js';

type Fn = (_: unknown, a: Record<string, unknown>, c: Context) => Promise<any>;
const create = resolvers.Mutation.createMemoryInApp as Fn;
const attach = resolvers.Mutation.attachMemoryToApp as Fn;
/** The record gate takes the stored row, not an id. */
const canReadMemoryRecord = async (ctx: Context, id: string) =>
  gate(ctx, await db.memory.findUniqueOrThrow({ where: { id } }));
const code = (e: unknown) => (e as { extensions?: { code?: string } })?.extensions?.code;
const asUser = (userId: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: [], ...extra }) as Context;

let owner: { id: string; handle: string };
let guest: { id: string; handle: string };
let stranger: { id: string; handle: string };
let admin: { id: string; handle: string };
let agent: { id: string };
let app: { id: string; urn: string };

async function mkUser(handle: string, n: number) {
  return db.user.create({ data: { githubId: n, githubUsername: handle, handle } });
}
const mk = (u: { id: string }, memoryClass: string, extra: Record<string, unknown> = {}, ctx?: Context) =>
  create(null, { appRef: app.id, agentRef: agent.id, memoryClass, ...extra }, ctx ?? asUser(u.id));

beforeEach(async () => {
  await cleanDb(db);
  owner = await mkUser('olive', 5186_1);
  guest = await mkUser('gus', 5186_2);
  stranger = await mkUser('sam', 5186_3);
  admin = await mkUser('ada', 5186_4);
  agent = await db.agent.create({
    data: { id: generateId(), name: 'coach', urn: `${owner.handle}:coach`, ownerUserId: owner.id },
  });
  app = await db.app.create({
    data: { id: generateId(), name: 'tutor', urn: `${owner.handle}:tutor`, ownerUserId: owner.id },
  });
  await createDbAppAgent(db, app.id, agent.id);
  await createDbAppMember(db, app.id, guest.id, 'member');
});

describe('S1/S4/S6: the person is owner and tenant, the URN roots on their handle', () => {
  it.each(['personal', 'private'] as const)('a member creates a %s memory in a user-owned App', async (klass) => {
    const m = await mk(guest, klass);
    expect(m.urn).toBe(`gus:tutor-gus-${klass}`);
    const row = await db.memory.findUniqueOrThrow({ where: { id: m.id } });
    expect(row).toMatchObject({
      ownerUserId: guest.id, userId: guest.id, organizationId: null, appId: app.id, appUserMemory: true, class: klass,
    });
    expect(row.name).toBe(`tutor-gus-${klass}`);
  });

  it('the App owner WITHOUT a membership row creates their own, tenant the owner', async () => {
    expect(await db.appMember.count({ where: { appId: app.id, userId: owner.id } })).toBe(0);
    const m = await mk(owner, 'private');
    expect(m.urn).toBe('olive:tutor-olive-private');
    const row = await db.memory.findUniqueOrThrow({ where: { id: m.id } });
    expect(row).toMatchObject({ ownerUserId: owner.id, userId: owner.id, organizationId: null });
  });

  it('the owner and a member get equal-shaped names under different roots, both succeed', async () => {
    const a = await mk(owner, 'personal');
    const b = await mk(guest, 'personal');
    expect(a.urn.split(':')[0]).toBe('olive');
    expect(b.urn.split(':')[0]).toBe('gus');
    expect(a.id).not.toBe(b.id);
  });

  it('S2: a second of the same class is refused for a member and for the no-row owner', async () => {
    await mk(guest, 'private');
    await mk(owner, 'private');
    for (const u of [guest, owner]) {
      await expect(mk(u, 'private')).rejects.toMatchObject({ extensions: { code: 'APP_USER_MEMORY_ALREADY_EXISTS' } });
    }
  });

  it('S2: concurrent creates by the no-row owner give exactly one memory (advisory lock on App and user)', async () => {
    const results = await Promise.allSettled([mk(owner, 'private'), mk(owner, 'private'), mk(owner, 'private')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await db.memory.count({ where: { appId: app.id, userId: owner.id, class: 'private', deletedAt: null } })).toBe(1);
  });

  it('the no-row owner create WAITS on the (App, user) advisory lock (guard pinned directly: the URN unique alone would also yield one memory)', async () => {
    let released!: () => void;
    const hold = new Promise<void>((r) => { released = r; });
    let locked!: () => void;
    const gotLock = new Promise<void>((r) => { locked = r; });
    const holder = db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'app-user-memory:' + app.id}), hashtext(${owner.id}))`;
      locked();
      await hold;
    }, { timeout: 30000 });
    await gotLock;
    let done = false;
    const creating = mk(owner, 'private').then((m) => { done = true; return m; });
    await new Promise((r) => setTimeout(r, 1500));
    expect(done).toBe(false);
    released();
    await holder;
    await creating;
    expect(done).toBe(true);
  });

  it('S12: a non-member (platform admin included) is refused FORBIDDEN, an impersonation and an App key are refused', async () => {
    await expect(mk(stranger, 'private')).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    await expect(mk(admin, 'private', {}, asUser(admin.id, { roles: ['ADMIN'] }))).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    await expect(mk(owner, 'private', {}, asUser(owner.id, { impersonation: { actorUserId: admin.id } } as never))).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    await expect(mk(owner, 'private', {}, asUser(owner.id, { appKeyId: generateId() }))).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect(await db.memory.count({ where: { appId: app.id, class: 'private' } })).toBe(0);
  });

  it('the read of creatable classes agrees with the door, for the owner with no row and for a member', async () => {
    expect(await creatableAppUserMemoryClasses(asUser(owner.id), app.id)).toEqual(['personal', 'private']);
    expect(await creatableAppUserMemoryClasses(asUser(guest.id), app.id)).toEqual(['personal', 'private']);
    expect(await creatableAppUserMemoryClasses(asUser(stranger.id), app.id)).toEqual([]);
    await mk(owner, 'private');
    expect(await creatableAppUserMemoryClasses(asUser(owner.id), app.id)).toEqual(['personal']);
  });

  it('the App owner is never stored as the tenant of a member\'s memory', async () => {
    const m = await mk(guest, 'private');
    const row = await db.memory.findUniqueOrThrow({ where: { id: m.id } });
    expect(row.ownerUserId).not.toBe(owner.id);
  });
});

describe('create and attach agree on tenancy', () => {
  it('an attached member memory keeps the member as tenant, the same shape create stores', async () => {
    const created = await mk(guest, 'private');
    const mine = await db.memory.create({
      data: { id: generateId(), urn: 'gus:own-notes', name: 'own', class: 'personal', ownerUserId: guest.id, userId: guest.id, organizationId: null },
    });
    await attach(null, { memoryRef: mine.urn, appRef: app.id }, asUser(guest.id));
    const [a, b] = await Promise.all([
      db.memory.findUniqueOrThrow({ where: { id: created.id } }),
      db.memory.findUniqueOrThrow({ where: { id: mine.id } }),
    ]);
    expect({ o: a.ownerUserId, org: a.organizationId, u: a.userId }).toEqual({ o: b.ownerUserId, org: b.organizationId, u: b.userId });
  });
});

describe.each(['private', 'personal'] as const)('S6 (%s): neither direction reads, lists, searches or writes the other\'s memory', (klass) => {
  let memberMem: { id: string; urn: string };
  let ownerMem: { id: string; urn: string };

  beforeEach(async () => {
    memberMem = await mk(guest, klass);
    ownerMem = await mk(owner, klass);
  });

  it('GraphQL record gate and list gate', async () => {
    expect(await canReadMemoryRecord(asUser(owner.id), memberMem.id)).toBe(false);
    expect(await canReadMemoryRecord(asUser(admin.id, { roles: ['ADMIN'] }), memberMem.id)).toBe(false);
    expect(await canReadMemoryRecord(asUser(guest.id), ownerMem.id)).toBe(false);
    expect(await canReadMemoryRecord(asUser(guest.id), memberMem.id)).toBe(true);
    expect(await canReadMemoryRecord(asUser(owner.id), ownerMem.id)).toBe(true);
    const ownerIds = await getAccessibleMemoryIds(asUser(owner.id));
    const adminIds = await getAccessibleMemoryIds(asUser(admin.id, { roles: ['ADMIN'] }));
    const guestIds = await getAccessibleMemoryIds(asUser(guest.id));
    expect(ownerIds).not.toContain(memberMem.id);
    expect(adminIds).not.toContain(memberMem.id);
    expect(adminIds).not.toContain(ownerMem.id);
    expect(guestIds).not.toContain(ownerMem.id);
    expect(guestIds).toContain(memberMem.id);
    expect(ownerIds).toContain(ownerMem.id);
  });

  it('Query.memories: the App owner and a platform admin see no row and no count of the member\'s', async () => {
    const memories = resolvers.Query.memories as unknown as Fn;
    for (const ctx of [asUser(owner.id), asUser(admin.id, { roles: ['ADMIN'] })]) {
      const page = await memories(null, {}, ctx);
      expect(Object.keys(page).sort(), 'the page shape is read, not guessed').toContain('items');
      const rows = page.items as Array<{ id: string }>;
      expect(Array.isArray(rows)).toBe(true);
      expect(rows.map((r) => r.id)).not.toContain(memberMem.id);
    }
    // Positive controls: each person's own row IS listed, so a vacuous empty page cannot pass.
    const ownerRows = (await memories(null, {}, asUser(owner.id))).items as Array<{ id: string }>;
    expect(ownerRows.map((r) => r.id)).toContain(ownerMem.id);
    const guestRows = (await memories(null, {}, asUser(guest.id))).items as Array<{ id: string }>;
    expect(guestRows.map((r) => r.id)).toContain(memberMem.id);
    expect(guestRows.map((r) => r.id)).not.toContain(ownerMem.id);
  });

  it('memory(ref:) answers as for a memory that does not exist', async () => {
    const memory = resolvers.Query.memory as unknown as Fn;
    const missing = await memory(null, { ref: 'gus:no-such-memory' }, asUser(owner.id)).then((r) => ({ ok: r ?? null }), (e) => ({ code: code(e) }));
    const held = await memory(null, { ref: memberMem.urn }, asUser(owner.id)).then((r) => ({ ok: r ?? null }), (e) => ({ code: code(e) }));
    expect(held).toEqual(missing);
    const back = await memory(null, { ref: ownerMem.urn }, asUser(guest.id)).then((r) => ({ ok: r ?? null }), (e) => ({ code: code(e) }));
    expect(back).toEqual(await memory(null, { ref: 'olive:no-such-memory' }, asUser(guest.id)).then((r) => ({ ok: r ?? null }), (e) => ({ code: code(e) })));
  });

  it('MCP read and write gates refuse the other party in both directions', async () => {
    const auth = (userId: string, roles: string[] = []) => ({ userId, roles }) as never;
    expect(await canReadMemory(db, auth(owner.id), memberMem.id)).toBe(false);
    expect(await canReadMemory(db, auth(admin.id, ['ADMIN']), memberMem.id)).toBe(false);
    expect(await canReadMemory(db, auth(guest.id), ownerMem.id)).toBe(false);
    expect(await canReadMemory(db, auth(guest.id), memberMem.id)).toBe(true);
    expect(await canWriteToMemory(db, auth(owner.id), memberMem.id)).toBe(false);
    expect(await canWriteToMemory(db, auth(guest.id), ownerMem.id)).toBe(false);
    expect(await canWriteToMemory(db, auth(guest.id), memberMem.id)).toBe(true);
  });

  it('GraphQL write gate: each person writes their own memory and refuses the other\'s, a platform admin refuses both', async () => {
    const writes = (who: Context, id: string) => requireMemoryWriteAccess(who, id).then(() => true, () => false);
    expect(await writes(asUser(guest.id), memberMem.id)).toBe(true);
    expect(await writes(asUser(owner.id), ownerMem.id)).toBe(true);
    expect(await writes(asUser(owner.id), memberMem.id)).toBe(false);
    expect(await writes(asUser(guest.id), ownerMem.id)).toBe(false);
    expect(await writes(asUser(admin.id, { roles: ['ADMIN'] }), memberMem.id)).toBe(false);
    expect(await writes(asUser(admin.id, { roles: ['ADMIN'] }), ownerMem.id)).toBe(false);
  });

  it('a pure key of the App reads neither person\'s memory', async () => {
    expect(await canReadMemory(db, { appId: app.id, roles: [] } as never, memberMem.id)).toBe(false);
    expect(await canReadMemory(db, { appId: app.id, roles: [] } as never, ownerMem.id)).toBe(false);
  });
});

describe('erasure and App deletion leave the members\' memories (S6 detach)', () => {
  it('deleting the App keeps a member\'s memory readable by the member', async () => {
    const m = await mk(guest, 'private');
    await db.app.update({ where: { id: app.id }, data: { deletedAt: new Date() } });
    const row = await db.memory.findUniqueOrThrow({ where: { id: m.id } });
    expect(row.deletedAt).toBeNull();
    expect(await canReadMemoryRecord(asUser(guest.id), m.id)).toBe(true);
  });
});

describe('erasure (S6 detach): an account\'s erasure takes its own memory and leaves the other person\'s', () => {
  const gone = async (id: string) => {
    const row = await db.memory.findUnique({ where: { id } });
    return row === null || row.deletedAt !== null;
  };

  it.each(['private', 'personal'] as const)('erasing the App owner leaves the member\'s %s memory, detached and readable by the member', async (klass) => {
    const memberMem = await mk(guest, klass);
    const ownerMem = await mk(owner, klass);
    await resolvers.Mutation.deleteUser(null, {}, asUser(owner.id, { roles: ['READER'] }));
    expect(await gone(ownerMem.id)).toBe(true);
    expect(await gone(memberMem.id)).toBe(false);
    expect(await canReadMemoryRecord(asUser(guest.id), memberMem.id)).toBe(true);
    expect(await canReadMemory(db, { userId: guest.id, roles: [] } as never, memberMem.id)).toBe(true);
  });

  it.each(['private', 'personal'] as const)('erasing the member removes their %s memory and leaves the owner\'s', async (klass) => {
    const memberMem = await mk(guest, klass);
    const ownerMem = await mk(owner, klass);
    await resolvers.Mutation.deleteUser(null, {}, asUser(guest.id, { roles: ['READER'] }));
    expect(await gone(memberMem.id)).toBe(true);
    expect(await gone(ownerMem.id)).toBe(false);
    expect(await canReadMemoryRecord(asUser(owner.id), ownerMem.id)).toBe(true);
  });
});

describe('org Apps (#5186 blind review F13)', () => {
  it('an organization OWNER or ADMIN with no membership row in an ORG App is still refused FORBIDDEN', async () => {
    const org = await db.organization.create({ data: { id: generateId(), name: 'Acme', urn: 'acme5186.test' } });
    const orgAdmin = await mkUser('ora', 5186_9);
    await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: orgAdmin.id, role: 'ADMIN' } });
    const orgApp = await db.app.create({ data: { id: generateId(), name: 'orgapp', urn: `${org.id}:orgapp`, organizationId: org.id } });
    const orgAgent = await db.agent.create({ data: { id: generateId(), name: 'oagent', urn: 'acme5186.test:oagent', organizationId: org.id } });
    await createDbAppAgent(db, orgApp.id, orgAgent.id);
    await expect(
      create(null, { appRef: orgApp.id, agentRef: orgAgent.id, memoryClass: 'private' }, asUser(orgAdmin.id)),
    ).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect(await db.memory.count({ where: { appId: orgApp.id, class: 'private' } })).toBe(0);
  });
});
