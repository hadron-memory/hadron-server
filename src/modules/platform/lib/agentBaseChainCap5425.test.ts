/**
 * #5425 (cor:dmo:050:14) — the Agent base-chain cap is 10, counting the Agent itself.
 *
 * Pinned: the resolver and the database trigger accept a chain of 10 and refuse an 11th
 * (never truncate); the up, batched-up and down walks, the effective-memory chain and the
 * skeleton retrofit order all reach the root of a 10-chain; and the new migration carries a
 * byte-identical copy of the invariants file. The numbers are literals on purpose: a changed
 * constant must show here.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { AGENT_BASE_CHAIN_CAP, AGENT_BASE_WALK_BOUND, agentBaseChain, agentBaseChains, agentBaseHeightBelow } from './agentBase.js';
import { descendantMemoriesInheriting, systemMemoryChain } from './effectiveSystemMemory.js';
import { retrofitAgentSkeletons } from './agentSkeleton.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

let n: number;
let org: { id: string; urn: string };
let admin: string;
const ctx = (): Context => ({ db, userId: admin, roles: ['READER'] });

/**
 * `len` Agents with system memories, index 0 the bottom (extends index 1, ...), the last the root.
 * Slugs ascend with the index, so the root's URN is alphabetically LAST and the bottom's first: the
 * opposite of the base-first order the retrofit must give. An ordering that ties on depth and falls
 * back to the URN would put the bottom first, and the test would show it.
 */
async function chain(len: number, prefix = 'c'): Promise<Array<{ id: string; urn: string; mem: string }>> {
  const out: Array<{ id: string; urn: string; mem: string }> = [];
  for (let i = len - 1; i >= 0; i--) {
    const slug = `${prefix}${String(i).padStart(2, '0')}`;
    const mem = await db.memory.create({ data: { class: 'system', organizationId: org.id, name: slug, urn: `${org.urn}:${slug}-system` } });
    const a = await db.agent.create({
      data: { organizationId: org.id, name: slug, urn: `${org.urn}:${slug}`, visibility: 'ORGANIZATION', systemMemoryId: mem.id, extendsAgentId: out[0]?.id ?? null },
    });
    out.unshift({ id: a.id, urn: a.urn, mem: mem.id });
  }
  return out;
}

beforeEach(async () => {
  await cleanDb(db);
  n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Cap', urn: `cap-${n}.example` }, select: { id: true, urn: true } });
  const u = await db.user.create({ data: { id: generateId(), name: 'admin', handle: `admin-${n}`, roles: ['READER'] } });
  admin = u.id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'ADMIN' } });
});

describe('the cap is 10', () => {
  it('is 10, and the walk bound is 14: above the cap, so an 11th Agent is refused and never truncated', () => {
    expect(AGENT_BASE_CHAIN_CAP).toBe(10);
    expect(AGENT_BASE_WALK_BOUND).toBe(14);
  });

  it('the resolver refuses a base that would make an 11th Agent, with the existing code', async () => {
    const [bottom] = await chain(10, 'k');
    const eleventh = await db.agent.create({ data: { organizationId: org.id, name: 'x', urn: `${org.urn}:x`, visibility: 'ORGANIZATION' } });
    const err = await resolvers.Mutation.setAgentBase({}, { ref: eleventh.id, baseRef: bottom.id }, ctx()).then(() => null, (e: { extensions?: { code?: string }; message: string }) => e);
    expect(err?.extensions?.code).toBe('AGENT_BASE_CHAIN_TOO_LONG');
    expect(err?.message).toContain('at most 10');
    expect((await db.agent.findUniqueOrThrow({ where: { id: eleventh.id } })).extendsAgentId).toBeNull();
  });

  it('the resolver builds a 10-chain link by link', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) {
      ids.push((await db.agent.create({ data: { organizationId: org.id, name: `r${i}`, urn: `${org.urn}:r${i}`, visibility: 'ORGANIZATION' } })).id);
    }
    for (let i = 0; i < 9; i++) await resolvers.Mutation.setAgentBase({}, { ref: ids[i], baseRef: ids[i + 1] }, ctx());
    expect((await agentBaseChain(db, ids[0])).length).toBe(9);
  });

  it('accepts re-basing an Agent when the joined chain is exactly 10, refuses it at 11', async () => {
    const x = await chain(6, 'p'); // x[0] extends ... x[5], 6 Agents
    const y = await chain(4, 'q'); // 4 Agents: 6 + 4 = 10
    await resolvers.Mutation.setAgentBase({}, { ref: x[5].id, baseRef: y[0].id }, ctx());
    expect((await agentBaseChain(db, x[0].id)).length).toBe(9);
    const z = await db.agent.create({ data: { organizationId: org.id, name: 'z', urn: `${org.urn}:z`, visibility: 'ORGANIZATION' } });
    await expect(resolvers.Mutation.setAgentBase({}, { ref: z.id, baseRef: x[0].id }, ctx())).rejects.toMatchObject({ extensions: { code: 'AGENT_BASE_CHAIN_TOO_LONG' } });
  });

  it('refuses re-basing a middle Agent when a descendant chain would reach 11, though its own would not', async () => {
    const x = await chain(6, 'x'); // x[0] extends ... x[5]
    const y = await chain(5, 'y');
    await expect(
      resolvers.Mutation.setAgentBase({}, { ref: x[5].id, baseRef: y[0].id }, ctx()),
    ).rejects.toMatchObject({ extensions: { code: 'AGENT_BASE_CHAIN_TOO_LONG' } });
    await db.agent.update({ where: { id: x[0].id }, data: { deletedAt: new Date() } }); // a retired descendant no longer counts
    await resolvers.Mutation.setAgentBase({}, { ref: x[5].id, baseRef: y[0].id }, ctx());
  });
});

describe('the database backstop', () => {
  it('accepts a direct write that makes a chain of 10 and refuses the one that makes 11', async () => {
    const c = await chain(10, 'd');
    const extra = await db.agent.create({ data: { organizationId: org.id, name: 'e', urn: `${org.urn}:e`, visibility: 'ORGANIZATION' } });
    await expect(db.agent.update({ where: { id: extra.id }, data: { extendsAgentId: c[0].id } })).rejects.toThrow(/more than 10/);
    await expect(db.agent.update({ where: { id: c[9].id }, data: { extendsAgentId: extra.id } })).rejects.toThrow(/more than 10/);
    await expect(
      db.agent.create({ data: { organizationId: org.id, name: 'i', urn: `${org.urn}:i`, extendsAgentId: c[0].id } }),
    ).rejects.toThrow(/more than 10/);
  });

  it('the new migration carries a byte-identical copy of the invariants file', () => {
    const source = readFileSync(new URL('../../../../prisma/agent-base-invariants.sql', import.meta.url), 'utf8');
    const migration = readFileSync(new URL('../../../../prisma/migrations/20261202140000_agent_base_chain_cap_10/migration.sql', import.meta.url), 'utf8');
    expect(migration.endsWith(`\n${source}`)).toBe(true);
  });

  it('the invariants file bounds its walks at the TypeScript constants, not at copies of the numbers', () => {
    const source = readFileSync(new URL('../../../../prisma/agent-base-invariants.sql', import.meta.url), 'utf8');
    expect([...source.matchAll(/depth < (\d+)/g)].map((m) => Number(m[1]))).toEqual([AGENT_BASE_WALK_BOUND, AGENT_BASE_WALK_BOUND]);
    expect(source).toContain(`below + 1 + above > ${AGENT_BASE_CHAIN_CAP}`);
    expect(source).toContain(`more than ${AGENT_BASE_CHAIN_CAP}'`);
  });

  it('agent_base_guard keeps its pinned search_path after the replace (#5096)', async () => {
    const rows = await db.$queryRaw<Array<{ proconfig: string[] | null }>>`
      SELECT proconfig FROM pg_proc WHERE proname = 'agent_base_guard' AND pronamespace = 'public'::regnamespace`;
    expect(rows).toHaveLength(1);
    expect(rows[0].proconfig ?? []).toContain('search_path=public, pg_temp');
  });
});

describe('every walk reaches the root of a 10-chain', () => {
  it('up, batched up, down, effective-memory chain', async () => {
    const c = await chain(10, 'w');
    const expected = c.slice(1).map((a) => a.id);
    expect(await agentBaseChain(db, c[0].id)).toEqual(expected);
    expect((await agentBaseChains(db, [c[0].id])).get(c[0].id)).toEqual(expected);
    expect(await agentBaseHeightBelow(db, c[9].id)).toBe(9);
    expect((await systemMemoryChain(db, c[0].mem)).map((l) => l.agentId)).toEqual(c.map((a) => a.id));
  });

  it('the skeleton retrofit orders a 10-chain base first, with no tie at the deepest', async () => {
    const c = await chain(10, 's');
    const rows = await retrofitAgentSkeletons(db, { dryRun: true });
    const order = rows.map((r) => r.agentUrn).filter((u) => c.some((a) => a.urn === u));
    expect(order).toEqual([...c].reverse().map((a) => a.urn));
  });
});

describe('descendantMemoriesInheriting bounds its walk at the cap (SEC10, #5979)', () => {
  // The function has no production caller yet; this pins its depth bound so a caller added later inherits a tested one.
  it('reaches all 9 descendants of the root of a 10-chain', async () => {
    const c = await chain(10, 'v');
    const row = await db.node.create({ data: { memoryId: c[9].mem, loc: 'notes:x', name: 'x', content: 'x' } });
    const got = await descendantMemoriesInheriting(db, { id: row.id, memoryId: c[9].mem, loc: 'notes:x', role: null });
    expect(got.sort()).toEqual(c.slice(0, 9).map((a) => a.mem).sort());
  });

  // A chain past the cap cannot exist through the guard, so the trigger is switched off to build one (the worker's own
  // test database; re-enabled in `finally`). The walk must stop at depth AGENT_BASE_CHAIN_CAP: with no bound it reaches 11.
  it('stops at depth 10 on a corrupt 12-chain: no bound would return 11, a bound of 9 would return 9', async () => {
    await db.$executeRawUnsafe('ALTER TABLE agents DISABLE TRIGGER agent_base_guard');
    try {
      const c = await chain(12, 'u');
      const row = await db.node.create({ data: { memoryId: c[11].mem, loc: 'notes:y', name: 'y', content: 'y' } });
      const got = await descendantMemoriesInheriting(db, { id: row.id, memoryId: c[11].mem, loc: 'notes:y', role: null });
      expect(got).toHaveLength(AGENT_BASE_CHAIN_CAP);
      expect(got.sort()).toEqual(c.slice(1, 11).map((a) => a.mem).sort());
    } finally {
      await db.$executeRawUnsafe('ALTER TABLE agents ENABLE TRIGGER agent_base_guard');
    }
  });
});
