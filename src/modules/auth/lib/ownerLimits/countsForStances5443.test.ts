/**
 * #5443 (follow-ups from the #5434 review): the stances of the counts-for rule (`countsFor.ts`) that #5434 left unstated, each pinned on
 * the database with both count paths and both forms of the rule (`countsForOwnerOf`, the row form; `countedFor`, the SQL form).
 *
 *  - item 2: an Agent's HARD delete sets `memories.user_memory_of_agent_id` to NULL (`ON DELETE SET NULL`), so the user's memory is no
 *    longer the per-Agent shape and its nodes count for its STORED owner again (the Agent's organization). The rule reads the row as it
 *    is; nothing remembers the Agent. A soft delete (`deleted_at`) leaves the column set, so it changes nothing.
 *  - item 5: the per-Agent shape needs `user_id`, and the `chk_personal_visibility_user` CHECK keeps `user_id` NULL on every class but
 *    personal and private, so a knowledge memory with an Agent set counts for its stored owner, never for a user.
 *  - item 9: the `memories` key is NOT moved by #5434: it counts free-standing memories (no App) for their STORED owner, so a per-Agent
 *    personal memory with no App counts for the Agent's organization, and one inside an App counts for nobody.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { expectNodeTotalsExact } from '../../../core/test/nodeTotals.js';
import { generateId } from '../../../../shared/lib/id.js';
import type { OwnerRef } from '../owner.js';
import { countsForOwnerOf } from './countsFor.js';
import { countOwnerNodesOnDemand, memoryCountsAgainstOwner, OWNER_LIMIT_KEYS } from './keys.js';
import { memoryOwnerInTx } from './nodes.js';

const counts = async (owner: OwnerRef) => {
  vi.stubEnv('OWNER_NODE_COUNT_SOURCE', '');
  try {
    const totals = await OWNER_LIMIT_KEYS.nodes.count(db, owner);
    expect(await countOwnerNodesOnDemand(db, owner), 'on-demand equals totals').toBe(totals);
    return totals;
  } finally {
    vi.unstubAllEnvs();
  }
};
const memoriesUsed = (owner: OwnerRef) => OWNER_LIMIT_KEYS.memories.count(db, owner);
const rowOf = (id: string) => db.memory.findUniqueOrThrow({
  where: { id }, select: { organizationId: true, ownerUserId: true, userId: true, userMemoryOfAgentId: true, class: true, appId: true, isInstallMemory: true },
});
const counted = async (id: string) => db.$transaction((tx) => memoryOwnerInTx(tx, id));

let u: string, orgId: string, agentId: string, pm: string;
const addNodes = (memoryId: string, n: number) =>
  Promise.all(Array.from({ length: n }, (_, i) => db.node.create({ data: { id: generateId(), memoryId, loc: `n${i}`, name: `n${i}`, content: 'x' } })));

beforeEach(async () => {
  await cleanDb(db);
  u = (await db.user.create({ data: { id: generateId(), handle: 'c5443-u', email: 'c5443-u@example.test' } })).id;
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'c5443', urn: 'c5443-org' } })).id;
  agentId = (await db.agent.create({ data: { id: generateId(), name: 'A', urn: 'c5443-org:a', organizationId: orgId } })).id;
  pm = (await db.memory.create({ data: {
    id: generateId(), name: 'pm', urn: 'c5443-org:pm', class: 'personal', userId: u, organizationId: orgId, userMemoryOfAgentId: agentId,
  } })).id;
  await addNodes(pm, 3);
});

describe('#5443 item 2: an Agent hard delete returns the user\'s memory to its stored owner\'s count', () => {
  it('before: the nodes count for the user; after the hard delete: for the organization, by both paths and both forms', async () => {
    expect(await counts({ userId: u })).toBe(3n);
    expect(await counts({ organizationId: orgId })).toBe(0n);
    expect(await counted(pm)).toEqual({ userId: u });

    await db.agent.delete({ where: { id: agentId } });

    const row = await rowOf(pm);
    expect(row.userMemoryOfAgentId).toBeNull(); // ON DELETE SET NULL
    expect(countsForOwnerOf(row)).toEqual({ organizationId: orgId });
    expect(await counted(pm)).toEqual({ organizationId: orgId });
    expect(await counts({ userId: u })).toBe(0n);
    expect(await counts({ organizationId: orgId })).toBe(3n);
    await expectNodeTotalsExact(db);
  });

  it('a soft delete of the Agent leaves the column set, so the nodes still count for the user', async () => {
    await db.agent.update({ where: { id: agentId }, data: { deletedAt: new Date() } });
    expect((await rowOf(pm)).userMemoryOfAgentId).toBe(agentId);
    expect(await counts({ userId: u })).toBe(3n);
    expect(await counts({ organizationId: orgId })).toBe(0n);
  });
});

describe('#5443 item 5: only personal and private memories can be the per-Agent shape', () => {
  it('a knowledge memory with an Agent set counts for its stored owner, by both paths and both forms', async () => {
    const k = (await db.memory.create({ data: {
      id: generateId(), name: 'k', urn: 'c5443-org:k', class: 'knowledge', organizationId: orgId, userMemoryOfAgentId: agentId,
    } })).id;
    await addNodes(k, 2);
    expect(countsForOwnerOf(await rowOf(k))).toEqual({ organizationId: orgId });
    expect(await counted(k)).toEqual({ organizationId: orgId });
    expect(await counts({ organizationId: orgId })).toBe(2n);
    expect(await counts({ userId: u })).toBe(3n); // pm only
  });

  it('a private memory made under an Agent is the per-Agent shape too: its nodes count for the user, by both paths and both forms', async () => {
    const pv = (await db.memory.create({ data: {
      id: generateId(), name: 'pv', urn: 'c5443-org:pv', class: 'private', userId: u, organizationId: orgId, userMemoryOfAgentId: agentId,
    } })).id;
    await addNodes(pv, 2);
    expect(countsForOwnerOf(await rowOf(pv))).toEqual({ userId: u });
    expect(await counted(pv)).toEqual({ userId: u });
    expect(await counts({ userId: u })).toBe(5n); // pm 3 + pv 2
    expect(await counts({ organizationId: orgId })).toBe(0n);
  });

  it('the database refuses user_id on a knowledge memory, which is what keeps it out of the per-Agent shape', async () => {
    await expect(db.memory.create({ data: {
      id: generateId(), name: 'k2', urn: 'c5443-org:k2', class: 'knowledge', organizationId: orgId, userId: u, userMemoryOfAgentId: agentId,
    } })).rejects.toThrow(/chk_personal_visibility_user/);
  });
});

describe('#5443 item 9: the memories key stays on the stored owner', () => {
  it('a per-Agent personal memory with no App counts for the Agent\'s organization, not the user; inside an App, for nobody', async () => {
    expect(memoryCountsAgainstOwner(await rowOf(pm))).toBe(true);
    expect(await memoriesUsed({ organizationId: orgId })).toBe(1n);
    expect(await memoriesUsed({ userId: u })).toBe(0n);

    const appId = (await db.app.create({ data: { id: generateId(), name: 'app', urn: 'c5443-org:app', organizationId: orgId } })).id;
    await db.memory.update({ where: { id: pm }, data: { appId } });
    expect(memoryCountsAgainstOwner(await rowOf(pm))).toBe(false);
    expect(await memoriesUsed({ organizationId: orgId })).toBe(0n);
    expect(await memoriesUsed({ userId: u })).toBe(0n);
    // the nodes still count for the user: the two keys follow different owners
    expect(await counts({ userId: u })).toBe(3n);
  });
});
