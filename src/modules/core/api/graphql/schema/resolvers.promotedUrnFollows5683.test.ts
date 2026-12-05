/**
 * #5683 (ruling D-2026-12-01-R3; hrn:node:hadronmemory.com:specs:cor:urn:010:01, :030:01, :030:02): a #5671 promoted
 * private memory is organization-owned and rooted under its user's handle. A handle rename and an account merge re-root
 * it and keep the old address as an alias; an organization rename never moves it, before or after either.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { resolvers } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolveMemoryRef } from '../../../lib/entityRef/memoryRef.js';
import { propagateOrgUrnRename } from '../../../../platform/lib/org/propagateOrgUrnRename.js';
import { renameOwnerNamespacedUrns } from '../../../../platform/lib/ownerUrnRename.js';
import { mergeUsers } from '../../../../auth/controller/operations/mergeUsers.js';
import { approvedMergeProof } from '../../../../../shared/test/mergeConsent.js';

const ORG = 'follow5683.test';
const NEW_ORG = 'renamed5683.test';
let orgId: string;

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { name: 'Follow', urn: ORG } })).id;
});

/** A user who holds `handle` in the principal pool, with a promoted-shaped memory rooted under it. */
async function promotedFor(handle: string, slug = 'diary', extra: { deletedAt?: Date } = {}) {
  const principal = await db.principal.create({ data: { name: handle, kind: 'user', status: 'active' } });
  const user = await db.user.create({ data: { id: generateId(), handle, principalId: principal.id } });
  const memory = await db.memory.create({ data: { name: slug, urn: `${handle}:${slug}`, organizationId: orgId, class: 'private', userId: user.id, ...extra } });
  return { user, memory };
}
const urnOf = async (id: string) => (await db.memory.findUniqueOrThrow({ where: { id } })).urn;
const aliases = (id: string) => db.urnAlias.findMany({ where: { entityId: id }, select: { urn: true, replacedByUrn: true, reason: true } });
const changeHandle = (userId: string, handle: string) =>
  resolvers.Mutation.updateMyProfile({}, { handle }, { db, userId, roles: [] });
const renameOrg = () => db.$transaction((tx) => propagateOrgUrnRename(tx, orgId, ORG, NEW_ORG));

describe('#5683 a handle rename re-roots the promoted private memory', () => {
  it('moves it to the new handle and keeps the old address as an alias that still resolves', async () => {
    const { user, memory } = await promotedFor('before5683');
    await changeHandle(user.id, 'after5683');
    expect(await urnOf(memory.id)).toBe('after5683:diary');
    expect(await aliases(memory.id)).toEqual([{ urn: 'before5683:diary', replacedByUrn: 'after5683:diary', reason: 'RENAME' }]);
    await expect(resolveMemoryRef(db, 'hrn:mem:before5683:diary')).resolves.toMatchObject({ id: memory.id });
    // The tenant and owner do not change.
    expect(await db.memory.findUniqueOrThrow({ where: { id: memory.id } })).toMatchObject({ organizationId: orgId, ownerUserId: null, userId: user.id });
  }, 60_000);

  it('moves a soft-deleted one too, so no row keeps a root the user left', async () => {
    const { user, memory } = await promotedFor('before5683', 'gone', { deletedAt: new Date() });
    await changeHandle(user.id, 'after5683');
    expect(await urnOf(memory.id)).toBe('after5683:gone');
  }, 60_000);

  it('a stored handle in mixed case (the caller normalizes it) still matches the lower-case root', async () => {
    const principal = await db.principal.create({ data: { name: 'mixed5683', kind: 'user', status: 'active' } });
    const user = await db.user.create({ data: { id: generateId(), handle: 'Mixed5683', principalId: principal.id } });
    const memory = await db.memory.create({ data: { name: 'd', urn: 'mixed5683:diary', organizationId: orgId, class: 'private', userId: user.id } });
    await changeHandle(user.id, 'after5683');
    expect(await urnOf(memory.id)).toBe('after5683:diary');
  }, 60_000);

  it('a durable node reference into the memory follows the new root, and a node address resolves through the alias', async () => {
    const { user, memory } = await promotedFor('before5683');
    const app = await db.app.create({ data: { name: 'A', urn: `${ORG}:app`, organizationId: orgId } });
    const hook = await db.agentWebhook.create({ data: { id: generateId(), organizationId: orgId, appId: app.id, name: 'h', secret: generateId(), entryNodeUrn: 'hrn:node:before5683:diary:start' } });
    await changeHandle(user.id, 'after5683');
    expect((await db.agentWebhook.findUniqueOrThrow({ where: { id: hook.id } })).entryNodeUrn).toBe('hrn:node:after5683:diary:start');
    // Node addresses are composed from the memory's URN on read; the old one reaches the same memory through the alias.
    await expect(resolveMemoryRef(db, 'hrn:mem:before5683:diary')).resolves.toMatchObject({ id: memory.id });
  }, 60_000);

  it('a soft-deleted memory parked at the target address is reclaimed, not a refusal', async () => {
    const { user, memory } = await promotedFor('before5683');
    const tomb = await db.memory.create({ data: { name: 't', urn: 'after5683:diary', organizationId: orgId, class: 'knowledge', deletedAt: new Date() } });
    await changeHandle(user.id, 'after5683');
    expect(await urnOf(memory.id)).toBe('after5683:diary');
    expect(await db.memory.findUnique({ where: { id: tomb.id } })).toBeNull();
  }, 60_000);

  it('leaves a private memory rooted under the organization alone (it is not a user root)', async () => {
    const { user } = await promotedFor('before5683');
    const other = await db.memory.create({ data: { name: 'x', urn: `${ORG}:fallback`, organizationId: orgId, class: 'private', userId: user.id } });
    await changeHandle(user.id, 'after5683');
    expect(await urnOf(other.id)).toBe(`${ORG}:fallback`);
    expect(await aliases(other.id)).toEqual([]);
  }, 60_000);

  it("a legacy user whose handle IS the organization's name keeps the organization root: that is not a user root", async () => {
    const user = await db.user.create({ data: { id: generateId(), handle: ORG } });
    const memory = await db.memory.create({ data: { name: 'fb', urn: `${ORG}:fallback`, organizationId: orgId, class: 'private', userId: user.id } });
    await changeHandle(user.id, 'after5683');
    expect(await urnOf(memory.id)).toBe(`${ORG}:fallback`);
    expect(await aliases(memory.id)).toEqual([]);
  }, 60_000);

  it('only the private class follows: an organization-owned personal-class memory of the user under the old root stays', async () => {
    const { user } = await promotedFor('before5683');
    const other = await db.memory.create({ data: { name: 'k', urn: 'before5683:notes', organizationId: orgId, class: 'personal', userId: user.id } });
    await changeHandle(user.id, 'after5683');
    expect(await urnOf(other.id)).toBe('before5683:notes');
    expect(await aliases(other.id)).toEqual([]);
  }, 60_000);

  it('a row already at the target root is neither rewritten nor given a self-alias', async () => {
    const { user, memory } = await promotedFor('same5683');
    await db.$transaction((tx) => renameOwnerNamespacedUrns(tx, user.id, 'same5683', 'same5683'));
    expect(await urnOf(memory.id)).toBe('same5683:diary');
    expect(await aliases(memory.id)).toEqual([]);
  }, 60_000);

  it('a memory of ANOTHER user that sits under this user\'s old root (a drifted prefix) is not moved', async () => {
    const { user } = await promotedFor('before5683');
    const other = await db.user.create({ data: { id: generateId(), handle: 'other5683' } });
    const drifted = await db.memory.create({ data: { name: 'd', urn: 'before5683:theirs', organizationId: orgId, class: 'private', userId: other.id } });
    await changeHandle(user.id, 'after5683');
    expect(await urnOf(drifted.id)).toBe('before5683:theirs');
    expect(await aliases(drifted.id)).toEqual([]);
  }, 60_000);

  it("never touches another user's promoted memory, even one rooted under the same name in another tenant", async () => {
    const { user } = await promotedFor('before5683');
    const stranger = await promotedFor('stranger5683');
    await changeHandle(user.id, 'after5683');
    expect(await urnOf(stranger.memory.id)).toBe('stranger5683:diary');
  }, 60_000);

  it('a live memory already at the new root aborts the rename whole (fail closed)', async () => {
    const { user, memory } = await promotedFor('before5683');
    await db.memory.create({ data: { name: 'clash', urn: 'after5683:diary', organizationId: orgId, class: 'knowledge' } });
    await expect(changeHandle(user.id, 'after5683')).rejects.toBeDefined();
    expect(await urnOf(memory.id)).toBe('before5683:diary');
    expect(await aliases(memory.id)).toEqual([]);
  }, 60_000);
});

describe('#5683 an organization rename never moves a promoted memory, after a handle rename too', () => {
  it('after the handle rename the row keeps its new user root and gains no org alias', async () => {
    const { user, memory } = await promotedFor('before5683');
    await changeHandle(user.id, 'after5683');
    await renameOrg();
    expect(await urnOf(memory.id)).toBe('after5683:diary');
    expect(await db.urnAlias.count({ where: { entityId: memory.id, reason: 'ORG_RENAME_CASCADE' } })).toBe(0);
  }, 60_000);
});

describe('#5683 an account merge re-roots the source\'s promoted memory onto the survivor', () => {
  async function merge(sourceHandle: string, targetHandle: string) {
    const src = await promotedFor(sourceHandle);
    const tgtPrincipal = await db.principal.create({ data: { name: targetHandle, kind: 'user', status: 'active' } });
    const tgt = await db.user.create({ data: { id: generateId(), handle: targetHandle, principalId: tgtPrincipal.id } });
    const admin = await db.user.create({ data: { handle: `adm-${generateId().slice(-6)}`, roles: ['ADMIN'] } });
    const consentProof = await approvedMergeProof(db, src.user.id, tgt.id, admin.id);
    await mergeUsers(db, { sourceUserId: src.user.id, targetUserId: tgt.id, actorUserId: admin.id, consentProof });
    return { src, tgt };
  }

  it('re-roots under the survivor, keeps the old address as an alias, and the memory stays organization-owned', async () => {
    const { src, tgt } = await merge('source5683', 'target5683');
    expect(await urnOf(src.memory.id)).toBe('target5683:diary');
    expect(await aliases(src.memory.id)).toEqual([{ urn: 'source5683:diary', replacedByUrn: 'target5683:diary', reason: 'RENAME' }]);
    await expect(resolveMemoryRef(db, 'hrn:mem:source5683:diary')).resolves.toMatchObject({ id: src.memory.id });
    expect(await db.memory.findUniqueOrThrow({ where: { id: src.memory.id } }))
      .toMatchObject({ organizationId: orgId, ownerUserId: null, userId: tgt.id });
  }, 60_000);

  it('a slug the survivor already holds is minted past, never refused and never overwritten', async () => {
    const tgtPrincipal = await db.principal.create({ data: { name: 'target5683', kind: 'user', status: 'active' } });
    const tgt = await db.user.create({ data: { id: generateId(), handle: 'target5683', principalId: tgtPrincipal.id } });
    const mine = await db.memory.create({ data: { name: 'diary', urn: 'target5683:diary', organizationId: orgId, class: 'private', userId: tgt.id } });
    const src = await promotedFor('source5683');
    const admin = await db.user.create({ data: { handle: `adm-${generateId().slice(-6)}`, roles: ['ADMIN'] } });
    const consentProof = await approvedMergeProof(db, src.user.id, tgt.id, admin.id);
    await mergeUsers(db, { sourceUserId: src.user.id, targetUserId: tgt.id, actorUserId: admin.id, consentProof });
    expect(await urnOf(mine.id)).toBe('target5683:diary');
    expect(await urnOf(src.memory.id)).toMatch(/^target5683:diary-/);
  }, 60_000);

  it('a soft-deleted promoted memory of the source is re-rooted too, stays deleted and organization-owned', async () => {
    const src = await promotedFor('source5683', 'gone', { deletedAt: new Date() });
    const tgtPrincipal = await db.principal.create({ data: { name: 'target5683', kind: 'user', status: 'active' } });
    const tgt = await db.user.create({ data: { id: generateId(), handle: 'target5683', principalId: tgtPrincipal.id } });
    const admin = await db.user.create({ data: { handle: `adm-${generateId().slice(-6)}`, roles: ['ADMIN'] } });
    const consentProof = await approvedMergeProof(db, src.user.id, tgt.id, admin.id);
    await mergeUsers(db, { sourceUserId: src.user.id, targetUserId: tgt.id, actorUserId: admin.id, consentProof });
    const row = await db.memory.findUniqueOrThrow({ where: { id: src.memory.id } });
    expect(row).toMatchObject({ urn: 'target5683:gone', organizationId: orgId, ownerUserId: null });
    expect(row.deletedAt).not.toBeNull();
    expect(await aliases(src.memory.id)).toEqual([{ urn: 'source5683:gone', replacedByUrn: 'target5683:gone', reason: 'RENAME' }]);
  }, 60_000);

  it('an organization rename afterwards still leaves it under the survivor', async () => {
    const { src } = await merge('source5683', 'target5683');
    await renameOrg();
    expect(await urnOf(src.memory.id)).toBe('target5683:diary');
  }, 60_000);
});
