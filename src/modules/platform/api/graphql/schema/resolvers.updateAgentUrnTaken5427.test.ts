/**
 * #5427 (Ask 1) — `updateAgent(urn:)` onto a slug another Agent row holds answers a typed refusal, never an internal
 * error. Cause, proven on a test database: `agents.urn` is a global unique that a SOFT-DELETED row still occupies, so the
 * rename's `tx.agent.update` failed with Prisma P2002 and surfaced as INTERNAL_SERVER_ERROR. The alias row is not what
 * refuses: it is written in the same transaction and rolled back with it.
 *
 * Fix chosen: the typed refusal (AGENT_URN_TAKEN, the code `createAgent` uses), not freeing the slug. Freeing it would hard
 * delete a tombstone (a permanent removal that needs the install-memory and casting guards and the hard-delete trace of
 * hrn:node:hadronmemory.com:specs:cor:dmo:010:04), and removing tombstones is #5839's own gated work. The refusal says the
 * slug is taken and nothing else: the same text for a live holder, a deleted one and a memory holding the system address,
 * so it names no deleted entity. The rename and its alias commit together or not at all
 * (hrn:node:hadronmemory.com:specs:cor:urn:030:01), the system memory's address included.
 */
import { ApolloServer } from '@apollo/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolveAgentRef } from '../../../lib/entityRef/agentRef.js';
import { formatGraphQLError } from '../../../../../composition/api/graphql/formatError.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

// A seam inside the rename's own transaction: run once, at the moment the Agent's alias is recorded (after the target
// check, before any write that can collide), so a competing row can be committed on another connection deterministically.
const seam = vi.hoisted(() => ({ atAgentAlias: null as null | (() => Promise<void>) }));
vi.mock('../../../../core/lib/urnAlias.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../core/lib/urnAlias.js')>();
  return {
    ...actual,
    recordUrnRename: vi.fn(async (...args: Parameters<typeof actual.recordUrnRename>) => {
      if (args[1].entityType === 'AGENT' && seam.atAgentAlias) {
        const run = seam.atAgentAlias;
        seam.atAgentAlias = null;
        await run();
      }
      return actual.recordUrnRename(...args);
    }),
  };
});

const graphql = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
const M = resolvers.Mutation as unknown as Record<string, (...a: unknown[]) => Promise<any>>;

let org: { id: string; urn: string };
let ctx: Context;
let keeper: { id: string; urn: string };

const create = (name: string) => M.createAgent({}, { name, orgRef: org.urn }, ctx);
const rename = (ref: string, urn: string) => M.updateAgent({}, { ref, urn }, ctx);
const refusal = async (p: Promise<unknown>) => p.then(() => null, (e: any) => e);
const snapshot = async () => ({
  agents: await db.agent.findMany({ orderBy: { urn: 'asc' }, select: { urn: true, deletedAt: true } }),
  memories: await db.memory.findMany({ orderBy: { urn: 'asc' }, select: { urn: true, deletedAt: true } }),
  aliases: await db.urnAlias.count(),
});

beforeEach(async () => {
  seam.atAgentAlias = null;
  await cleanDb(db);
  const n = generateId().slice(-6).toLowerCase();
  org = await db.organization.create({ data: { id: generateId(), name: 'o', urn: `taken5427-${n}.example` }, select: { id: true, urn: true } });
  const admin = await db.user.create({ data: { id: generateId(), name: 'a', handle: `adm-${n}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  ctx = { db, userId: admin.id, roles: ['READER'], organizationId: org.id } as unknown as Context;
  keeper = await create('Keeper');
});

describe('#5427 a rename onto a taken slug is a typed refusal', () => {
  it('a DELETED Agent holding the slug: AGENT_URN_TAKEN, nothing written', async () => {
    const doomed = await create('Doomed One');
    await M.deleteAgent({}, { ref: doomed.id }, ctx);
    const before = await snapshot();
    const err = await refusal(rename(keeper.id, 'doomed-one'));
    expect(err?.extensions?.code).toBe('AGENT_URN_TAKEN');
    expect(err.message).toBe(`URN "${org.urn}:doomed-one" is already taken`);
    expect(await snapshot()).toEqual(before); // the Agent, its system memory and the alias table are all untouched
    expect((await db.agent.findUniqueOrThrow({ where: { id: keeper.id } })).urn).toBe(keeper.urn);
  });

  it('a bare deleted Agent row (no system memory on the derived address) refuses on the Agent row alone', async () => {
    await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Bare', urn: `${org.urn}:bare`, visibility: 'ORGANIZATION', deletedAt: new Date() } });
    const before = await snapshot();
    const err = await refusal(rename(keeper.id, 'bare'));
    expect(err?.extensions?.code).toBe('AGENT_URN_TAKEN');
    expect(err.message).toBe(`URN "${org.urn}:bare" is already taken`);
    expect(await snapshot()).toEqual(before);
  });

  it('a LIVE Agent holding the slug is answered identically (no live-versus-deleted signal)', async () => {
    const live = await create('Live One');
    const deleted = await create('Gone One');
    await M.deleteAgent({}, { ref: deleted.id }, ctx);
    const a = await refusal(rename(keeper.id, 'live-one'));
    const b = await refusal(rename(keeper.id, 'gone-one'));
    expect(a?.extensions?.code).toBe('AGENT_URN_TAKEN');
    expect(b?.extensions?.code).toBe('AGENT_URN_TAKEN');
    expect(a.message.replace('live-one', 'x')).toBe(b.message.replace('gone-one', 'x'));
    expect(live.urn).toBe(`${org.urn}:live-one`);
  });

  it("a memory holding the derived system address (no Agent row at that slug) refuses before anything moves", async () => {
    await db.memory.create({ data: { class: 'knowledge', id: generateId(), organizationId: org.id, urn: `${org.urn}:orphan-system`, name: 'orphan' } });
    const before = await snapshot();
    const err = await refusal(rename(keeper.id, 'orphan'));
    expect(err?.extensions?.code).toBe('AGENT_URN_TAKEN');
    expect(await snapshot()).toEqual(before); // the Agent was NOT renamed ahead of a failed system-memory move
  });

  it('two concurrent renames onto one free slug: one wins, the other is typed (never an internal error)', async () => {
    const other = await create('Other');
    const results = await Promise.all([refusal(rename(keeper.id, 'contested')), refusal(rename(other.id, 'contested'))]);
    const failures = results.filter((r) => r !== null);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.extensions?.code).toBe('AGENT_URN_TAKEN');
    expect(await db.agent.count({ where: { urn: `${org.urn}:contested` } })).toBe(1);
  });

  it('the wire answer is the typed code, with no INTERNAL_SERVER_ERROR and no request id', async () => {
    const doomed = await create('Doomed One');
    await M.deleteAgent({}, { ref: doomed.id }, ctx);
    const res = await graphql.executeOperation(
      { query: 'mutation($r: ID!, $u: String) { updateAgent(ref: $r, urn: $u) { urn } }', variables: { r: keeper.id, u: 'doomed-one' } },
      { contextValue: ctx },
    );
    if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
    const e = res.body.singleResult.errors?.[0];
    expect(e?.extensions?.code).toBe('AGENT_URN_TAKEN');
    expect(e?.extensions?.requestId).toBeUndefined();
    expect(e?.message).toBe(`URN "${org.urn}:doomed-one" is already taken`);
  });
});

describe('#5427 a collision that lands between the check and the write rolls the whole rename back', () => {
  it('a memory takes the derived system address after the check: typed refusal, the Agent is NOT renamed', async () => {
    const keeperSystem = (await db.agent.findUniqueOrThrow({ where: { id: keeper.id } })).systemMemoryId!;
    const aliasesBefore = await db.urnAlias.count();
    seam.atAgentAlias = async () => {
      await db.memory.create({ data: { class: 'knowledge', id: generateId(), organizationId: org.id, urn: `${org.urn}:racer-system`, name: 'racer' } });
    };
    const err = await refusal(rename(keeper.id, 'racer'));
    expect(err?.extensions?.code).toBe('AGENT_URN_TAKEN');
    expect(err.message).toBe(`URN "${org.urn}:racer" is already taken`);
    expect((await db.agent.findUniqueOrThrow({ where: { id: keeper.id } })).urn).toBe(keeper.urn); // not half-renamed
    expect((await db.memory.findUniqueOrThrow({ where: { id: keeperSystem } })).urn).toBe(`${keeper.urn}-system`);
    expect(await db.urnAlias.count()).toBe(aliasesBefore); // no alias of either entity survives the rollback
  });

  it('an Agent takes the slug after the check: the unique violation is the same typed refusal, nothing written', async () => {
    const aliasesBefore = await db.urnAlias.count();
    seam.atAgentAlias = async () => {
      await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Racer', urn: `${org.urn}:racer2`, visibility: 'ORGANIZATION' } });
    };
    const err = await refusal(rename(keeper.id, 'racer2'));
    expect(err?.extensions?.code).toBe('AGENT_URN_TAKEN');
    expect((await db.agent.findUniqueOrThrow({ where: { id: keeper.id } })).urn).toBe(keeper.urn);
    expect(await db.urnAlias.count()).toBe(aliasesBefore);
  });
});

describe('#5427 controls: a rename to a free slug is unchanged', () => {
  it('moves the Agent and its system memory together, and the old URN still resolves', async () => {
    const renamed = await rename(keeper.id, 'renamed-keeper');
    expect(renamed.urn).toBe(`${org.urn}:renamed-keeper`);
    expect((await db.memory.findFirstOrThrow({ where: { id: renamed.systemMemoryId } })).urn).toBe(`${org.urn}:renamed-keeper-system`);
    expect(await resolveAgentRef(db, `hrn:agent:${keeper.urn}`)).toEqual({ id: keeper.id });
  });

  it("an author-chosen system address never moves with the Agent, so a memory on the new derived address is no collision", async () => {
    const custom = await db.memory.create({ data: { class: 'system', id: generateId(), organizationId: org.id, urn: `${org.urn}:custom-brain`, name: 'brain', visibility: null, acceptsUploads: false } as never });
    await db.agent.update({ where: { id: keeper.id }, data: { systemMemoryId: custom.id } });
    await db.memory.create({ data: { class: 'knowledge', id: generateId(), organizationId: org.id, urn: `${org.urn}:free-system`, name: 'squat' } });
    const renamed = await rename(keeper.id, 'free');
    expect(renamed.urn).toBe(`${org.urn}:free`);
    expect((await db.memory.findUniqueOrThrow({ where: { id: custom.id } })).urn).toBe(`${org.urn}:custom-brain`);
  });

  it('a rename to the Agent\'s own slug is not a collision with itself', async () => {
    const same = await rename(keeper.id, 'keeper');
    expect(same.urn).toBe(keeper.urn);
  });
});
