/**
 * #6153 (Q4, Holger 2026-12-04): the three `auth` doors that change an owner's root name run the rename cascade through
 * a hook, in their own transaction. These pins hold the doors themselves:
 *   - with no handler registered the door refuses and its transaction rolls back (a rename that left stored URNs under
 *     the old root with no alias is the defect hrn:node:hadronmemory.com:specs:cor:urn:030:01 exists to prevent);
 *   - a handler that throws rolls the door's own writes back with it;
 *   - the composition registers the handlers, and with them a rename moves and aliases as before.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { approvedMergeProof } from '../../modules/auth/test/mergeConsent.js';
import { orgMutations } from '../../modules/auth/api/graphql/schema/resolvers.mutation.org.js';
import { mergeUsers } from '../../modules/auth/controller/operations/mergeUsers.js';
import {
  clearOwnerRootHandlers,
  OwnerRootHookUnregisteredError,
  ownerRootHandlerNames,
  registerOwnerRootRenamedHandler,
  registerUsersMergedHandler,
} from '../../modules/auth/lib/hooks/ownerRoot.js';
import { registerOwnerRootHooks } from '../hooks.js';

const M = orgMutations as unknown as Record<string, (p: unknown, a: never, c: never) => Promise<unknown>>;
const ctxFor = (userId: string, roles: string[] = ['READER']) => ({ db, userId, roles }) as never;

async function userWithMemory(handle: string) {
  const user = await db.user.create({ data: { handle, email: `${handle}@hook6153.test` } });
  const memory = await db.memory.create({
    data: { urn: `${handle}:notes`, name: 'notes', class: 'knowledge', ownerUserId: user.id },
  });
  return { user, memory };
}

async function orgWithMemory(urn: string) {
  const admin = await db.user.create({ data: { handle: `admin-${urn.replace(/\W/g, '-')}` } });
  const org = await db.organization.create({ data: { name: urn, urn } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'OWNER' } });
  const memory = await db.memory.create({
    data: { urn: `${urn}:notes`, name: 'notes', class: 'knowledge', organizationId: org.id },
  });
  return { admin, org, memory };
}

beforeEach(async () => {
  await cleanDb(db);
  clearOwnerRootHandlers();
});

describe('with no handler registered, the door refuses and writes nothing', () => {
  it('updateMyProfile: the handle stays', async () => {
    const { user, memory } = await userWithMemory('before6153');
    await expect(M.updateMyProfile({}, { handle: 'after6153' } as never, ctxFor(user.id)))
      .rejects.toBeInstanceOf(OwnerRootHookUnregisteredError);
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).handle).toBe('before6153');
    expect((await db.memory.findUniqueOrThrow({ where: { id: memory.id } })).urn).toBe('before6153:notes');
    expect(await db.principal.count({ where: { name: 'after6153' } })).toBe(0);
  });

  it('updateOrganization: the URN stays', async () => {
    const { admin, org, memory } = await orgWithMemory('before6153.test');
    await expect(M.updateOrganization({}, { ref: org.id, urn: 'after6153.test' } as never, ctxFor(admin.id)))
      .rejects.toBeInstanceOf(OwnerRootHookUnregisteredError);
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).urn).toBe('before6153.test');
    expect((await db.memory.findUniqueOrThrow({ where: { id: memory.id } })).urn).toBe('before6153.test:notes');
    expect(await db.urnAlias.count()).toBe(0);
  });

  it('mergeUsers: both accounts stay', async () => {
    const { user: source, memory } = await userWithMemory('source6153');
    const { user: target } = await userWithMemory('target6153');
    const actor = await db.user.create({ data: { roles: ['ADMIN'] } });
    const consentProof = await approvedMergeProof(db, source.id, target.id, actor.id);
    await expect(mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id, actorUserId: actor.id, consentProof }))
      .rejects.toBeInstanceOf(OwnerRootHookUnregisteredError);
    expect((await db.user.findUniqueOrThrow({ where: { id: source.id } })).handle).toBe('source6153');
    expect((await db.memory.findUniqueOrThrow({ where: { id: memory.id } })).ownerUserId).toBe(source.id);
  });
});

describe('a handler that throws rolls the door back with it', () => {
  it('updateMyProfile: the handle and the principal stay', async () => {
    const { user } = await userWithMemory('before6153');
    const boom = new Error('the cascade refused');
    registerOwnerRootRenamedHandler('refuses', async () => { throw boom; });
    await expect(M.updateMyProfile({}, { handle: 'after6153' } as never, ctxFor(user.id))).rejects.toBe(boom);
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).handle).toBe('before6153');
    expect(await db.principal.count({ where: { name: 'after6153' } })).toBe(0);
  });

  it('a handler write is rolled back with a later failure in the door transaction', async () => {
    const { admin, org } = await orgWithMemory('before6153.test');
    registerOwnerRootRenamedHandler('writes', async (tx) => {
      await tx.urnAlias.create({ data: { urn: 'written-by-handler', entityType: 'ORGANIZATION', entityId: org.id, reason: 'RENAME' } });
    });
    registerOwnerRootRenamedHandler('then refuses', async () => { throw new Error('later handler refused'); });
    await expect(M.updateOrganization({}, { ref: org.id, urn: 'after6153.test' } as never, ctxFor(admin.id))).rejects.toThrow('later handler refused');
    expect(await db.urnAlias.count()).toBe(0);
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).urn).toBe('before6153.test');
  });

  it('the handler gets the fact the door decided', async () => {
    const { admin, org } = await orgWithMemory('before6153.test');
    const { user } = await userWithMemory('before6153');
    const facts: unknown[] = [];
    registerOwnerRootRenamedHandler('records', async (_tx, fact) => { facts.push(fact); });
    await M.updateOrganization({}, { ref: org.id, urn: 'after6153.test' } as never, ctxFor(admin.id));
    await M.updateMyProfile({}, { handle: 'after6153' } as never, ctxFor(user.id));
    expect(facts).toEqual([
      { owner: { kind: 'organization', id: org.id }, oldRoot: 'before6153.test', newRoot: 'after6153.test', actor: admin.id },
      { owner: { kind: 'user', id: user.id }, oldRoot: 'before6153', newRoot: 'after6153' },
    ]);
  });

  it('a profile edit that does not change the handle runs no hook', async () => {
    const { user } = await userWithMemory('before6153');
    await M.updateMyProfile({}, { name: 'Only the name' } as never, ctxFor(user.id));
    await M.updateMyProfile({}, { handle: 'before6153' } as never, ctxFor(user.id));
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).name).toBe('Only the name');
  });
});

describe('the composition registers the handlers', () => {
  it('one handler per hook, named for the module that owns the cascade', () => {
    registerOwnerRootHooks();
    expect(ownerRootHandlerNames()).toEqual({ ownerRootRenamed: ['platform'], usersMerged: ['platform'] });
  });

  it('a handle change then moves and aliases the memory, as before', async () => {
    registerOwnerRootHooks();
    const { user, memory } = await userWithMemory('before6153');
    await M.updateMyProfile({}, { handle: 'after6153' } as never, ctxFor(user.id));
    expect((await db.memory.findUniqueOrThrow({ where: { id: memory.id } })).urn).toBe('after6153:notes');
    expect(await db.urnAlias.findMany({ select: { urn: true, entityType: true, entityId: true, replacedByUrn: true } }))
      .toEqual([{ urn: 'before6153:notes', entityType: 'MEMORY', entityId: memory.id, replacedByUrn: 'after6153:notes' }]);
  });

  it('an organization rename records the organization alias first, then its memories, with the actor', async () => {
    registerOwnerRootHooks();
    const { admin, org, memory } = await orgWithMemory('before6153.test');
    await M.updateOrganization({}, { ref: org.id, urn: 'after6153.test' } as never, ctxFor(admin.id));
    const aliases = await db.urnAlias.findMany({
      select: { urn: true, entityType: true, entityId: true, replacedByUrn: true, reason: true, createdBy: true },
      orderBy: { entityType: 'asc' },
    });
    expect(aliases).toEqual([
      { urn: 'before6153.test', entityType: 'ORGANIZATION', entityId: org.id, replacedByUrn: 'after6153.test', reason: 'RENAME', createdBy: admin.id },
      { urn: 'before6153.test:notes', entityType: 'MEMORY', entityId: memory.id, replacedByUrn: 'after6153.test:notes', reason: 'ORG_RENAME_CASCADE', createdBy: admin.id },
    ]);
    expect((await db.memory.findUniqueOrThrow({ where: { id: memory.id } })).urn).toBe('after6153.test:notes');
  });

  it('a merge then re-roots the source memory onto the target', async () => {
    registerOwnerRootHooks();
    const { user: source, memory } = await userWithMemory('source6153');
    const target = await db.user.create({ data: { handle: 'target6153' } });
    const actor = await db.user.create({ data: { roles: ['ADMIN'] } });
    const consentProof = await approvedMergeProof(db, source.id, target.id, actor.id);
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id, actorUserId: actor.id, consentProof });
    const moved = await db.memory.findUniqueOrThrow({ where: { id: memory.id } });
    expect({ urn: moved.urn, ownerUserId: moved.ownerUserId }).toEqual({ urn: 'target6153:notes', ownerUserId: target.id });
  });
});
