/**
 * #5256 (follow-ups of #5239, #5183): pins for the name mint of a personal or private memory in an App that #5239's reviews
 * left open: tail exhaustion, a deterministic race retry, the odd-handle fallback, knowledge creation after the refactor, and a
 * stored mixed-case handle.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent, createDbAppMember } from '../../../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../../../test/appWithKey.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { appUserMemorySlug, APP_USER_MEMORY_MAX_TAIL } from '../../../lib/appUserMemoryName.js';

// One-shot hook: when armed, the FIRST write of a memory row inside an authority transaction first commits a rival row at the
// same URN on a separate connection (the race between the mint's probe and the insert), so that insert hits the memories.urn unique.
const race = vi.hoisted(() => ({ armedUrn: null as string | null, fired: 0, rival: null as null | ((urn: string) => Promise<void>) }));
vi.mock('../../../../auth/api/graphql/schema/authorizedTx.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../../auth/api/graphql/schema/authorizedTx.js')>();
  return {
    ...real,
    withAuthorizedTx: ((ctx: never, anchors: never, authorize: never, write: (tx: any, txCtx: any) => Promise<unknown>, options: never) =>
      real.withAuthorizedTx(ctx, anchors, authorize, async (tx: any, txCtx: any) => {
        if (!race.armedUrn) return write(tx, txCtx);
        const wrapped = new Proxy(tx, {
          get(target, prop, receiver) {
            if (prop !== 'memory') return Reflect.get(target, prop, receiver);
            return new Proxy(target.memory, {
              get(m, p, r) {
                if (p !== 'create') return Reflect.get(m, p, r);
                return async (args: unknown) => {
                  const urn = race.armedUrn;
                  if (urn) { race.armedUrn = null; race.fired++; await race.rival!(urn); }
                  return m.create(args);
                };
              },
            });
          },
        });
        return write(wrapped, txCtx);
      }, options)) as typeof real.withAuthorizedTx,
  };
});
vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

type Fn = (_: unknown, a: Record<string, unknown>, c: Context) => Promise<any>;
const create = resolvers.Mutation.createMemoryInApp as Fn;
const code = (e: unknown) => (e as { extensions?: { code?: string } })?.extensions?.code;
const asUser = (userId: string): Context => ({ db, userId, roles: [] });

let org: { id: string; urn: string };
let agent: { id: string; urn: string };
let app: { id: string; urn: string };

async function mkUser(handle: string, n: number) {
  const u = await db.user.create({ data: { githubId: n, githubUsername: `gh${n}`, handle } });
  await createDbAppMember(db, app.id, u.id, 'eater');
  return u;
}
const mk = (u: { id: string }, memoryClass = 'private', extra: Record<string, unknown> = {}) =>
  create(null, { appRef: app.id, agentRef: agent.id, memoryClass, ...extra }, asUser(u.id));
const live = (ownerUserId: string, urn: string) => db.memory.create({ data: {
  id: generateId(), ownerUserId, urn, name: urn.split(':')[1]!, class: 'knowledge', tags: [],
} as never });

beforeEach(async () => {
  race.armedUrn = null; race.fired = 0;
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'acme', urn: 'acme' } });
  agent = await db.agent.create({ data: { id: generateId(), name: 'coach', urn: `${org.urn}:coach`, organizationId: org.id } });
  const seeded = await createDbAppWithKey(db, 'tutor', org.id);
  await createDbAppAgent(db, seeded.app.id, agent.id);
  app = { id: seeded.app.id, urn: seeded.app.urn };
});

describe('#5256 tail exhaustion', () => {
  it('every candidate taken: MEMORY_URN_CONFLICT with no URN, and nothing is created', async () => {
    const alice = await mkUser('alice', 11);
    for (let n = 1; n <= APP_USER_MEMORY_MAX_TAIL; n++) {
      await live(alice.id, `alice:${appUserMemorySlug({ appSlug: 'tutor', handle: 'alice', memoryClass: 'private' }, n)}`);
    }
    const before = await db.memory.count();
    const err = await mk(alice, 'private').then(() => null, (e) => e);
    expect(code(err)).toBe('MEMORY_URN_CONFLICT');
    expect(String(err.message)).not.toMatch(/alice:/); // the answer names no URN: the holder may not be the caller's
    expect(await db.memory.count()).toBe(before);
  });
  it('the last tail is still free: candidate MAX_TAIL is taken, not refused', async () => {
    const alice = await mkUser('alice', 11);
    for (let n = 1; n < APP_USER_MEMORY_MAX_TAIL; n++) {
      await live(alice.id, `alice:${appUserMemorySlug({ appSlug: 'tutor', handle: 'alice', memoryClass: 'private' }, n)}`);
    }
    expect((await mk(alice, 'private')).urn).toBe(`alice:tutor-alice-private-${APP_USER_MEMORY_MAX_TAIL}`);
  });
});

describe('#5256 the race retry is deterministic', () => {
  it('a rival commits the derived URN between the probe and the insert: the retry takes -2, once, never a refusal', async () => {
    const alice = await mkUser('alice', 11);
    const rival = await live(alice.id, 'alice:placeholder');
    race.rival = async (urn) => { await db.memory.update({ where: { id: rival.id }, data: { urn } }); };
    race.armedUrn = 'alice:tutor-alice-private';
    const m = await mk(alice, 'private');
    expect(race.fired).toBe(1);
    expect(m.urn).toBe('alice:tutor-alice-private-2');
    expect((await db.memory.findUniqueOrThrow({ where: { id: rival.id } })).urn).toBe('alice:tutor-alice-private');
  });
  it('a rival on every attempt (3) refuses with MEMORY_URN_CONFLICT and no URN', async () => {
    const alice = await mkUser('alice', 11);
    let n = 0;
    race.rival = async (urn) => {
      await live(alice.id, urn);
      n++;
      if (n < 3) race.armedUrn = `alice:${appUserMemorySlug({ appSlug: 'tutor', handle: 'alice', memoryClass: 'private' }, n + 1)}`;
    };
    race.armedUrn = 'alice:tutor-alice-private';
    const err = await mk(alice, 'private').then(() => null, (e) => e);
    expect(n).toBe(3);
    expect(code(err)).toBe('MEMORY_URN_CONFLICT');
    expect(String(err.message)).not.toMatch(/alice:/);
  });
});

describe('#5256 handles the name fallback has to carry', () => {
  it.each([['', 'x'], ['é', 'x'], ['日本語', 'x'], ['---', 'x'], ['😀', 'x'], ['a', 'a']])('helper: handle %j reads as %j', (handle, part) => {
    expect(appUserMemorySlug({ appSlug: 'tutor', handle, memoryClass: 'private' }, 1)).toBe(`tutor-${part}-private`);
    expect(appUserMemorySlug({ appSlug: handle, handle: 'bob', memoryClass: 'personal' }, 2)).toBe(`${part}-bob-personal-2`);
  });
  it.each([['é', 'x'], ['日本語', 'x'], ['ab', 'ab'], ['q', 'q']])('door: a user whose handle is %j gets <app>-%s-<class> under their stored handle', async (handle, part) => {
    const u = await mkUser(handle, 21);
    const m = await mk(u, 'personal');
    expect(m.name).toBe(`tutor-${part}-personal`);
    expect(m.urn).toBe(`${handle}:tutor-${part}-personal`);
  });
  it('two users whose handles both fall back to x do not collide: the URN root is the stored handle', async () => {
    const a = await mkUser('é', 21);
    const b = await mkUser('日本語', 22);
    expect((await mk(a, 'private')).urn).toBe('é:tutor-x-private');
    expect((await mk(b, 'private')).urn).toBe('日本語:tutor-x-private');
  });
  it('a mixed-case stored handle roots the URN as stored; the slug part is lower-cased', async () => {
    const u = await mkUser('MixedCase', 23);
    const m = await mk(u, 'private');
    expect(m.urn).toBe('MixedCase:tutor-mixedcase-private');
    expect(m.name).toBe('tutor-mixedcase-private');
  });
});

describe('#5256 knowledge creation after the refactor', () => {
  it('an org admin gets the org-owned, name-addressed, agent-linked knowledge memory; no user tenancy, no marker', async () => {
    const admin = await mkUser('adm', 31);
    await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
    await db.appMember.update({ where: { appId_userId: { appId: app.id, userId: admin.id } }, data: { role: 'owner' } }).catch(() => undefined);
    const k = await mk(admin, 'knowledge', { name: 'Ref docs' });
    const row = await db.memory.findUniqueOrThrow({ where: { id: k.id } });
    expect(row).toMatchObject({
      class: 'knowledge', name: 'Ref docs', organizationId: org.id, ownerUserId: null, userId: null, userMemoryOfAgentId: null,
      appId: app.id, appUserMemory: false, visibility: 'ORGANIZATION',
    });
    expect(row.urn).toBe('acme:ref-docs');
    const link = await db.agentMemoryItem.findMany({ where: { memoryId: k.id } });
    expect(link).toHaveLength(1);
    expect(link[0]).toMatchObject({ agentId: agent.id, role: 'read' });
  });
});
