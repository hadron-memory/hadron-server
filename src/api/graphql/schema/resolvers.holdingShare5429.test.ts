/**
 * #5429 — a `memory_shares` row on a knowledge (and a group) per-user holding grants its
 * grantee NOTHING (#5409 SEC10 P3; Rodolfo's delta re-check, issuecomment-7223777868).
 *
 * The share read arms all select `class: 'personal'` only, and `createMemoryShare` refuses
 * any other class at create time (`InvalidMemoryClassForShareError`), so a share row on a
 * holding is unreachable through the API — the two sets are disjoint through BOTH those
 * guards. With `class: 'personal'` dropped from the node-access `sharedWithMe` arm alone,
 * every existing suite still passed, so the disjointness rested on the create-time check.
 * This pin rests it on the read arms themselves.
 *
 * Seeded per the issue: the `memory_shares` rows go in through raw SQL (the create-time
 * refusal blocks the API route — and the Prisma client route is equally "behind" it only by
 * convention, so the pin uses the database itself), one on a knowledge holding and one on a
 * group holding — the two classes a per-user holding can carry
 * (`USER_HOLDING_CLASSES`, src/lib/auth/userHolding.ts: knowledge is the shipped no-App
 * startChat shape; a group row with the marker is created by no shipped path and fails
 * closed for everybody, which is exactly why it must stay share-proof). Both are org-owned
 * with the grantee a live org member, so ONLY the class selection keeps the row out of each
 * arm — the org-membership mirror inside `granteeShareAccess` would pass, and the
 * `sharedWithMe` arms' `organizationId: { in: memberOrgIds }` disjunct matches.
 *
 * Red proof (one mutant per arm; re-run to re-verify):
 *   - `getAccessibleMemoryIds`'s `sharedWithMe` arm (resolvers.helpers.ts, `class: 'personal'`
 *     in the `memory.findMany` after the `#778` comment) — drop the clause: the full-set and
 *     scoped node-gate assertions go red. `Query.memory` itself stays null under this mutant
 *     (the record gate early-returns creator-only at `isUserHolding`), which is why the pin
 *     asserts the gate directly.
 *   - the `memories(filter: { sharedWithMe: true })` slice (resolvers.query.memory.ts,
 *     `class: 'personal'` in the early-return `page(...)`) — drop the clause: the list
 *     assertion goes red.
 *   - `granteeShareAccess` (resolvers.helpers.ts, `if (memory.class !== 'personal') return
 *     false;`) — drop the line: the direct-call assertions go red. Its only shipped callers
 *     (`canReadMemoryRecord`, `requireMemoryWriteAccess`) branch on personal/private before
 *     calling it, so no resolver path can observe the early return on a holding row; the
 *     guard is pinned at unit level, matching where it lives.
 *
 * A control personal share to the same grantee proves the emptiness is the class filter, not
 * a broken fixture, and the creator's own record read proves both holding rows are live.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../integrations/db/client.js';
import { cleanDb } from '../../../test/helpers.js';
import { generateId } from '../../../lib/id.js';
import { resolvers, type Context } from './resolvers.js';
import { getAccessibleMemoryIds, granteeShareAccess } from './resolvers.helpers.js';

vi.mock('../../../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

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

/** Seed a share row past `createMemoryShare`'s class refusal, straight into the table. */
const sqlSeedShare = (memoryId: string, role: 'reader' | 'writer') =>
  db.$executeRawUnsafe(
    `INSERT INTO memory_shares (memory_id, grantee_id, grantor_id, role) VALUES ($1, $2, $3, $4::"MemoryShareRole")`,
    memoryId, grantee, owner, role,
  );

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
  for (const u of [owner, grantee]) await db.orgMember.create({ data: { organizationId: org.id, userId: u, role: 'READER' } });
  agentId = (await db.agent.create({ data: { name: 'Tutor', urn: `${org.urn}:tutor`, organizationId: org.id } })).id;
  knowledgeHolding = await holding('knowledge', 'owner-holding-knowledge');
  groupHolding = await holding('group', 'owner-holding-group');
  controlPersonal = (await db.memory.create({ data: {
    id: generateId(), urn: `${org.urn}:control-personal-${generateId().slice(-8)}`, name: 'control personal',
    class: 'personal', visibility: null, userId: owner, ownerUserId: owner,
  }, select: { id: true } })).id;
  await sqlSeedShare(knowledgeHolding, 'reader');
  await sqlSeedShare(groupHolding, 'writer');
  // The control share is a legal row: created through the client, like any other.
  await db.memoryShare.create({ data: { memoryId: controlPersonal, granteeId: grantee, grantorId: owner, role: 'reader' } });
});

const gate = async (c: Context): Promise<string[]> => [...(await getAccessibleMemoryIds(c))];
const listed = async (userId: string) =>
  (await Q.memories(null, { filter: { sharedWithMe: true } }, ctx(userId))).items.map((m: { id: string }) => m.id).sort();

describe('#5429: a share row on a knowledge/group holding grants no read', () => {
  it('memory(ref:) is null for the grantee on both holdings', async () => {
    await expect(Q.memory(null, { ref: knowledgeHolding }, ctx(grantee))).resolves.toBeNull();
    await expect(Q.memory(null, { ref: groupHolding }, ctx(grantee))).resolves.toBeNull();
  });

  it('the node gate holds neither: the full set and the scoped point read', async () => {
    const ids = await gate(ctx(grantee));
    expect(ids.includes(knowledgeHolding)).toBe(false);
    expect(ids.includes(groupHolding)).toBe(false);
    await expect(getAccessibleMemoryIds(ctx(grantee), knowledgeHolding)).resolves.toEqual([]);
    await expect(getAccessibleMemoryIds(ctx(grantee), groupHolding)).resolves.toEqual([]);
  });

  it('memories(filter: { sharedWithMe: true }) lists neither', async () => {
    expect(await listed(grantee)).toEqual([controlPersonal]);
  });

  it('granteeShareAccess itself refuses both holding rows (its shipped callers branch on personal/private first)', async () => {
    const knowledge = await db.memory.findUniqueOrThrow({
      where: { id: knowledgeHolding },
      select: { id: true, class: true, organizationId: true, userMemoryOfAgentId: true },
    });
    const group = await db.memory.findUniqueOrThrow({
      where: { id: groupHolding },
      select: { id: true, class: true, organizationId: true, userMemoryOfAgentId: true },
    });
    await expect(granteeShareAccess(db, grantee, knowledge)).resolves.toBe(false);
    // A writer-role share on the group holding must not write-admit either.
    await expect(granteeShareAccess(db, grantee, group, { requireWrite: true })).resolves.toBe(false);
  });

  it('control: the same grantee is admitted on a personal share — the emptiness is the class filter', async () => {
    expect((await Q.memory(null, { ref: controlPersonal }, ctx(grantee)))?.id).toBe(controlPersonal);
    expect((await gate(ctx(grantee))).includes(controlPersonal)).toBe(true);
    expect(await listed(grantee)).toContain(controlPersonal);
  });

  it('the creator still opens both holding records — the nulls above are the gate, not a dead row', async () => {
    expect((await Q.memory(null, { ref: knowledgeHolding }, ctx(owner)))?.id).toBe(knowledgeHolding);
    expect((await Q.memory(null, { ref: groupHolding }, ctx(owner)))?.id).toBe(groupHolding);
  });
});
