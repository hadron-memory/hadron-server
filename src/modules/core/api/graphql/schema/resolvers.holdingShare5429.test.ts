/**
 * #5429 — shares are personal-only: a share row on a non-personal memory grants
 * nothing. Knowledge and group per-user holdings exercise that rule here. Node
 * access fails closed for these holdings; the record gate admits their creator.
 * Both holdings are org-owned and the grantee is a live member of that org.
 *
 * Guard mutants:
 * - getAccessibleMemoryIds: remove the sharedWithMe `class: personal` filter;
 *   the node gate test fails. Query.memory still uses the creator-only record gate.
 * - memories(sharedWithMe): remove the `class: personal` filter; its list test fails.
 * - granteeShareAccess: remove `if (memory.class !== 'personal') return false`;
 *   the direct-call test fails.
 * The update/delete refusal also depends on org-role management gates, which
 * do not consult shares; it is not a mutant pin for the share class guard.
 *
 * A personal share controls for a broken fixture, and creator reads establish
 * that both holdings exist. Shares are seeded directly because the API refuses
 * non-personal classes.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Prisma } from '../../../../../generated/prisma/index.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { MemoryNotFoundError } from '../../../lib/asset/gate.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { getAccessibleMemoryIds, granteeShareAccess } from './resolvers.helpers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const Q = resolvers.Query as any;

let org: { id: string; urn: string };
let owner: string, grantee: string;
let agentId: string;
/** The shipped no-App knowledge holding shape: org-owned, marker set, creator-gated. */
let knowledgeHolding: string;
/** A group row carrying the marker — no shipped path creates one; it must fail share-proof too. */
let groupHolding: string;
/** A free-standing personal memory whose share DOES admit the grantee (the control). */
let controlPersonal: string;

const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] });
const user = async (h: string) => (await db.user.create({ data: { id: generateId(), handle: `${h}-${generateId().slice(-6)}` } })).id;

/** Bypass the class refusal: the composite PK needs no id and created_at defaults in the DB. */
const sqlSeedShare = (memoryId: string, role: 'reader' | 'writer') =>
  db.$executeRaw`INSERT INTO memory_shares (memory_id, grantee_id, grantor_id, role)
    VALUES (${memoryId}, ${grantee}, ${owner}, ${role}::"MemoryShareRole")`;

async function holding(klass: 'knowledge' | 'group', name: string): Promise<string> {
  return (await db.memory.create({ data: {
    id: generateId(), urn: `${org.urn}:${name}-${generateId().slice(-8)}`, name, class: klass,
    organizationId: org.id, userMemoryOfAgentId: agentId, createdBy: owner,
  }, select: { id: true } })).id;
}

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'p5429', urn: `p5429-${generateId().slice(-8)}.example` } });
  owner = await user('owner');
  grantee = await user('grantee');
  // The grantee is a live member of the holding's org: only the class selection (not the
  // org-membership mirror, not the sharedWithMe org disjunct) can keep these rows from them.
  await db.orgMember.create({ data: { organizationId: org.id, userId: owner, role: 'OWNER' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: grantee, role: 'READER' } });
  agentId = (await db.agent.create({ data: { name: 'Tutor', urn: `${org.urn}:tutor`, organizationId: org.id } })).id;
  knowledgeHolding = await holding('knowledge', 'owner-holding-knowledge');
  groupHolding = await holding('group', 'owner-holding-group');
  controlPersonal = (await db.memory.create({ data: {
    id: generateId(), urn: `${org.urn}:control-personal-${generateId().slice(-8)}`, name: 'control personal',
    class: 'personal', visibility: null, userId: owner, ownerUserId: owner,
  }, select: { id: true } })).id;
  await sqlSeedShare(knowledgeHolding, 'writer');
  await sqlSeedShare(groupHolding, 'writer');
  // The control share is a legal row: created through the client, like any other.
  await db.memoryShare.create({ data: { memoryId: controlPersonal, granteeId: grantee, grantorId: owner, role: 'reader' } });
});

const gate = async (c: Context): Promise<string[]> => [...(await getAccessibleMemoryIds(c))];
const listed = async (userId: string) =>
  (await Q.memories(null, { filter: { sharedWithMe: true } }, ctx(userId))).items.map((m: { id: string }) => m.id).sort();

describe('#5429: a share row on a knowledge/group holding grants no read', () => {
  it('the record gate creator-only early return hides both holdings from the grantee', async () => {
    await expect(Q.memory(null, { ref: knowledgeHolding }, ctx(grantee))).resolves.toBeNull();
    await expect(Q.memory(null, { ref: groupHolding }, ctx(grantee))).resolves.toBeNull();
  });

  it('the node gate holds neither: the full set and the scoped point read', async () => {
    const ids = await gate(ctx(grantee));
    expect(ids).not.toContain(knowledgeHolding);
    expect(ids).not.toContain(groupHolding);
    await expect(getAccessibleMemoryIds(ctx(grantee), knowledgeHolding)).resolves.toEqual([]);
    await expect(getAccessibleMemoryIds(ctx(grantee), groupHolding)).resolves.toEqual([]);
  });

  it('memories(filter: { sharedWithMe: true }) lists neither', async () => {
    expect(await listed(grantee)).toEqual([controlPersonal]);
  });

  it('granteeShareAccess itself refuses both holding rows (its shipped callers branch on personal/private first)', async () => {
    const select = { id: true, class: true, organizationId: true, userMemoryOfAgentId: true } satisfies Prisma.MemorySelect;
    const knowledge = await db.memory.findUniqueOrThrow({
      where: { id: knowledgeHolding },
      select,
    });
    const group = await db.memory.findUniqueOrThrow({
      where: { id: groupHolding },
      select,
    });
    for (const memory of [knowledge, group]) {
      await expect(granteeShareAccess(db, grantee, memory)).resolves.toBe(false);
      await expect(granteeShareAccess(db, grantee, memory, { requireWrite: true })).resolves.toBe(false);
    }
  });

  it('the writer share cannot update or delete the group holding', async () => {
    await expect(resolvers.Mutation.updateMemory(null, { ref: groupHolding, name: 'unauthorized' }, ctx(grantee))).rejects.toThrow(MemoryNotFoundError);
    await expect(resolvers.Mutation.deleteMemory(null, { ref: groupHolding }, ctx(grantee))).rejects.toThrow(MemoryNotFoundError);
    const memory = await db.memory.findUniqueOrThrow({ where: { id: groupHolding } });
    expect(memory.name).not.toBe('unauthorized');
    expect(memory.deletedAt).toBeNull();
    // The same calls and ref succeed for the creator with the required org role.
    await expect(resolvers.Mutation.updateMemory(null, { ref: groupHolding, name: 'authorized' }, ctx(owner))).resolves.toMatchObject({ name: 'authorized' });
    await expect(resolvers.Mutation.deleteMemory(null, { ref: groupHolding }, ctx(owner))).resolves.toBe(true);
  });

  it('control: the same grantee is admitted on a personal share — the emptiness is the class filter', async () => {
    expect((await Q.memory(null, { ref: controlPersonal }, ctx(grantee)))?.id).toBe(controlPersonal);
    expect(await gate(ctx(grantee))).toContain(controlPersonal);
    await expect(getAccessibleMemoryIds(ctx(grantee), controlPersonal)).resolves.toEqual([controlPersonal]);
    expect(await listed(grantee)).toContain(controlPersonal);
  });

  it('the creator still opens both holding records — the nulls above are the gate, not a dead row', async () => {
    expect((await Q.memory(null, { ref: knowledgeHolding }, ctx(owner)))?.id).toBe(knowledgeHolding);
    expect((await Q.memory(null, { ref: groupHolding }, ctx(owner)))?.id).toBe(groupHolding);
  });
});
