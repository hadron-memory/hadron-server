/**
 * #5667 (gate issuecomment-7310255889; FIT 7309866231): the account-merge re-root derives every target address from
 * the source's slug, so it is a deriving path under hrn:node:hadronmemory.com:specs:cor:urn:030:01 rule 2's R9 paragraph
 * (Holger, D-2026-11-30-R9 arm A: "Every path that derives a name skips old forwarding addresses and uses foo-2"). A
 * URN an alias row still forwards in the target's namespace counts as taken, in the three live loops (memory, Agent,
 * App) and in the three dead-row probes, through #5657's `aliasedAmong`. An alias whose entity row is gone forwards
 * nowhere and holds nothing, as at the creation doors. What must still hold (hrn:node:hadronmemory.com:specs:cor:api:010:02):
 * a live collision re-mints, a tombstone neither merged account owns is minted past (hadron-internal#75), and the
 * merge is one transaction.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { mergeUsers } from '../../../../../shared/test/mergeConsent.js';
import { recordUrnRename } from '../../../../core/lib/urnAlias.js';
import { resolveMemoryRef } from '../../../../core/lib/entityRef/memoryRef.js';
import { resolveAgentRef } from '../../../../platform/lib/entityRef/agentRef.js';
import { resolveAppRef } from '../../../../platform/lib/entityRef/appRef.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));
/** Fail the alias write for one chosen old URN with a code the merge does not absorb, to prove it is one transaction. */
const failAliasFor = vi.hoisted(() => ({ urn: null as string | null }));
vi.mock('../../../../core/lib/urnAlias.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../../core/lib/urnAlias.js')>();
  return {
    ...real,
    recordUrnRename: async (dbArg: Parameters<typeof real.recordUrnRename>[0], params: Parameters<typeof real.recordUrnRename>[1]) => {
      if (failAliasFor.urn && params.oldUrn === failAliasFor.urn) {
        throw new Prisma.PrismaClientKnownRequestError('alias write failed (test)', { code: 'P2003', clientVersion: 'test' });
      }
      return real.recordUrnRename(dbArg, params);
    },
  };
});

const S = 'alias-src', T = 'alias-tgt';
let source: { id: string };
let target: { id: string };
const ctxFor = (userId: string): Context => ({ db, userId, roles: ['READER'] });
const merge = () => mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });

const root = (owner: { id: string }) => (owner === source ? S : T);
async function memory(owner: { id: string }, slug: string, dead = false) {
  return db.memory.create({ data: {
    id: generateId(), ownerUserId: owner.id, name: slug, urn: `${root(owner)}:${slug}`, class: 'knowledge',
    ...(dead ? { deletedAt: new Date() } : {}),
  } });
}
async function agent(owner: { id: string }, name: string, dead = false) {
  const a = await resolvers.Mutation.createAgent({}, { name }, ctxFor(owner.id));
  if (dead) await db.agent.update({ where: { id: a.id }, data: { deletedAt: new Date() } });
  return a;
}
async function app(owner: { id: string }, slug: string, state: { deleted?: boolean; uninstalled?: boolean } = {}) {
  return db.app.create({ data: {
    id: generateId(), ownerUserId: owner.id, name: slug, urn: `${root(owner)}:${slug}`,
    ...(state.deleted ? { deletedAt: new Date() } : {}), ...(state.uninstalled ? { uninstalledAt: new Date() } : {}),
  } });
}

/** The target renames its `foo` to `bar`: the row moves, and the alias `<target>:foo` forwards to it. */
async function renameTargetFooToBar(entityType: 'MEMORY' | 'AGENT' | 'APP', id: string) {
  const data = { urn: `${T}:bar` };
  if (entityType === 'MEMORY') await db.memory.update({ where: { id }, data });
  else if (entityType === 'AGENT') await db.agent.update({ where: { id }, data });
  else await db.app.update({ where: { id }, data });
  await recordUrnRename(db, { entityType, entityId: id, oldUrn: `${T}:foo`, newUrn: `${T}:bar` });
}

beforeEach(async () => {
  failAliasFor.urn = null;
  await cleanDb(db);
  source = await db.user.create({ data: { id: generateId(), handle: S, roles: ['READER'] } });
  target = await db.user.create({ data: { id: generateId(), handle: T, roles: ['READER'] } });
});

describe('#5667 live loops: a forwarded target address is skipped (R9)', () => {
  it('MEMORY: the re-rooted memory takes <target>:foo-<author>, and <target>:foo still resolves to the renamed memory', async () => {
    const renamed = await memory(target, 'foo');
    await renameTargetFooToBar('MEMORY', renamed.id);
    const moved = await memory(source, 'foo');
    await merge();
    expect((await db.memory.findUniqueOrThrow({ where: { id: moved.id } })).urn).toBe(`${T}:foo-${S}`);
    expect(await resolveMemoryRef(db, `hrn:memory:${T}:foo`)).toEqual({ id: renamed.id });
  });

  it('AGENT: the re-rooted Agent takes <target>:foo-<author>, and <target>:foo still resolves to the renamed Agent', async () => {
    const renamed = await agent(target, 'Foo');
    await renameTargetFooToBar('AGENT', renamed.id);
    const moved = await agent(source, 'Foo');
    await merge();
    expect((await db.agent.findUniqueOrThrow({ where: { id: moved.id } })).urn).toBe(`${T}:foo-${S}`);
    expect(await resolveAgentRef(db, `hrn:agent:${T}:foo`)).toEqual({ id: renamed.id });
  });

  it('APP: the re-rooted App takes <target>:foo-<author>, and <target>:foo still resolves to the renamed App', async () => {
    const renamed = await app(target, 'foo');
    await renameTargetFooToBar('APP', renamed.id);
    const moved = await app(source, 'foo');
    await merge();
    expect((await db.app.findUniqueOrThrow({ where: { id: moved.id } })).urn).toBe(`${T}:foo-${S}`);
    expect(await resolveAppRef(db, `hrn:app:${T}:foo`)).toEqual({ id: renamed.id });
  });
});

describe('#5667 dead-row probes: a forwarded target address is skipped (R9)', () => {
  it('MEMORY: a soft-deleted source memory is re-rooted to <target>:foo-<author>; the alias still forwards', async () => {
    const renamed = await memory(target, 'foo');
    await renameTargetFooToBar('MEMORY', renamed.id);
    const dead = await memory(source, 'foo', true);
    await merge();
    expect((await db.memory.findUniqueOrThrow({ where: { id: dead.id } })).urn).toBe(`${T}:foo-${S}`);
    expect(await resolveMemoryRef(db, `hrn:memory:${T}:foo`)).toEqual({ id: renamed.id });
  });

  it('AGENT: a soft-deleted source Agent is re-rooted to <target>:foo-<author>; the alias still forwards', async () => {
    const renamed = await agent(target, 'Foo');
    await renameTargetFooToBar('AGENT', renamed.id);
    const dead = await agent(source, 'Foo', true);
    await merge();
    expect((await db.agent.findUniqueOrThrow({ where: { id: dead.id } })).urn).toBe(`${T}:foo-${S}`);
    expect(await resolveAgentRef(db, `hrn:agent:${T}:foo`)).toEqual({ id: renamed.id });
  });

  it('APP: an uninstalled source App is re-rooted to <target>:foo-<author>; the alias still forwards', async () => {
    const renamed = await app(target, 'foo');
    await renameTargetFooToBar('APP', renamed.id);
    const dead = await app(source, 'foo', { uninstalled: true });
    await merge();
    expect((await db.app.findUniqueOrThrow({ where: { id: dead.id } })).urn).toBe(`${T}:foo-${S}`);
    expect(await resolveAppRef(db, `hrn:app:${T}:foo`)).toEqual({ id: renamed.id });
  });
});

describe('#5667 aliasedAmong\'s rule: an alias holds only while its entity row is there', () => {
  it('an alias whose memory was hard-deleted holds nothing: the re-rooted memory takes <target>:foo', async () => {
    const gone = await memory(target, 'foo');
    await renameTargetFooToBar('MEMORY', gone.id);
    await db.memory.delete({ where: { id: gone.id } });
    expect(await db.urnAlias.count({ where: { urn: `${T}:foo`, entityType: 'MEMORY' } })).toBe(1);
    const moved = await memory(source, 'foo');
    await merge();
    expect((await db.memory.findUniqueOrThrow({ where: { id: moved.id } })).urn).toBe(`${T}:foo`);
  });

  it('an alias of another entity type does not hold the address: a MEMORY alias leaves <target>:foo free for an App', async () => {
    const renamed = await memory(target, 'foo');
    await renameTargetFooToBar('MEMORY', renamed.id);
    const moved = await app(source, 'foo');
    await merge();
    expect((await db.app.findUniqueOrThrow({ where: { id: moved.id } })).urn).toBe(`${T}:foo`);
  });
});

describe('#5667 what must still hold (cor:api:010:02, hadron-internal#75)', () => {
  it('a live collision still re-mints: the target keeps <target>:foo, the source row takes <target>:foo-<author>', async () => {
    const live = await memory(target, 'foo');
    const moved = await memory(source, 'foo');
    await merge();
    expect((await db.memory.findUniqueOrThrow({ where: { id: live.id } })).urn).toBe(`${T}:foo`);
    expect((await db.memory.findUniqueOrThrow({ where: { id: moved.id } })).urn).toBe(`${T}:foo-${S}`);
  });

  it('a tombstone neither merged account owns is still minted past and survives', async () => {
    const third = await db.user.create({ data: { id: generateId(), handle: 'alias-third', roles: ['READER'] } });
    const tomb = await db.memory.create({ data: {
      id: generateId(), ownerUserId: third.id, userId: third.id, class: 'personal', name: 'foo', urn: `${T}:foo`, deletedAt: new Date(),
    } });
    const moved = await memory(source, 'foo');
    await merge();
    expect(await db.memory.count({ where: { id: tomb.id } })).toBe(1);
    expect((await db.memory.findUniqueOrThrow({ where: { id: moved.id } })).urn).toBe(`${T}:foo-${S}`);
  });

  it('the merge is one transaction: a failure after the memory re-root leaves the memory, and the source, untouched', async () => {
    const renamed = await memory(target, 'foo');
    await renameTargetFooToBar('MEMORY', renamed.id);
    const moved = await memory(source, 'foo');
    await app(source, 'later');
    failAliasFor.urn = `${S}:later`;
    await expect(merge()).rejects.toThrow();
    expect(await db.memory.findUniqueOrThrow({ where: { id: moved.id } })).toMatchObject({ urn: `${S}:foo`, ownerUserId: source.id });
    expect((await db.user.findUniqueOrThrow({ where: { id: source.id } })).deletedAt).toBeNull();
  });
});
