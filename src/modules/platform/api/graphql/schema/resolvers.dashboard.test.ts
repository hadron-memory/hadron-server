/**
 * #772 / #788 — per-user dashboard widgets.
 *
 * Pins: setDashboardWidgets replaces the whole selection (position = array
 * order, span/rowSpan clamped, config round-tripped); placements carrying a
 * caller-owned id are updated IN PLACE so instance ids survive saves, while
 * foreign/unknown/repeated ids create instead of capturing; rows omitted from
 * the input are deleted; dashboardWidgets reads it back; the selection is
 * strictly user-scoped (a non-user caller has none, a stranger can't see it);
 * dashboardWidgetData returns one data payload per activated TYPE, with the
 * memory-stats / agent-stats counts matching the caller's OWNED slice.
 *
 * #1231: that last clause used to read "matching the caller's memories()
 * total", which was the defect written down as an expectation — the tile is
 * about what the caller OWNS, and an unfiltered total is what they can READ.
 * The claim lived in three places (the provider's comment, this docblock, and
 * a test name) and all three agreed with each other and not with the product.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;

let user: { id: string };
let other: { id: string };
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] });

/** The full placement shape the portal always sends (span/rowSpan are non-null). */
const w = (over: Record<string, unknown> = {}) => ({
  type: 'MEMORY_STATS',
  span: 4,
  rowSpan: 1,
  ...over,
});

beforeEach(async () => {
  await cleanDb(db);
  user = await db.user.create({ data: { id: generateId(), handle: `dw-user-${generateId().slice(-8)}` } });
  other = await db.user.create({ data: { id: generateId(), handle: `dw-other-${generateId().slice(-8)}` } });
});

describe('setDashboardWidgets + dashboardWidgets', () => {
  it('persists the selection with array-order positions and reads it back', async () => {
    const saved = await M.setDashboardWidgets(
      null,
      { widgets: [w({ span: 6, rowSpan: 2 })] },
      ctx(user.id),
    );
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ type: 'MEMORY_STATS', span: 6, rowSpan: 2, position: 0 });

    const read = await Q.dashboardWidgets(null, {}, ctx(user.id));
    expect(read.map((r: any) => ({ type: r.type, span: r.span, rowSpan: r.rowSpan, position: r.position }))).toEqual([
      { type: 'MEMORY_STATS', span: 6, rowSpan: 2, position: 0 },
    ]);
  });

  it('replaces the whole selection — rows omitted from the input are deleted', async () => {
    const saved = await M.setDashboardWidgets(
      null,
      { widgets: [w(), w({ type: 'AGENT_STATS' })] },
      ctx(user.id),
    );
    expect(saved).toHaveLength(2);

    // Save again keeping only the first placement → the second is gone.
    const kept = await M.setDashboardWidgets(
      null,
      { widgets: [w({ id: saved[0].id })] },
      ctx(user.id),
    );
    expect(kept.map((r: any) => r.id)).toEqual([saved[0].id]);
    expect(await db.dashboardWidget.count({ where: { userId: user.id } })).toBe(1);

    // Empty selection → nothing remains.
    expect(await M.setDashboardWidgets(null, { widgets: [] }, ctx(user.id))).toEqual([]);
    expect(await Q.dashboardWidgets(null, {}, ctx(user.id))).toEqual([]);
  });

  it('upsert-by-id preserves instance ids across saves (reorder + resize in place)', async () => {
    const saved = await M.setDashboardWidgets(
      null,
      { widgets: [w({ span: 4 }), w({ type: 'AGENT_STATS', span: 4 })] },
      ctx(user.id),
    );
    const [a, b] = saved;

    // Reorder and resize, sending the ids back → same rows, updated placement.
    const again = await M.setDashboardWidgets(
      null,
      {
        widgets: [
          w({ id: b.id, type: 'AGENT_STATS', span: 8, rowSpan: 3 }),
          w({ id: a.id, span: 6 }),
        ],
      },
      ctx(user.id),
    );
    expect(again.map((r: any) => r.id)).toEqual([b.id, a.id]);
    expect(again[0]).toMatchObject({ type: 'AGENT_STATS', span: 8, rowSpan: 3, position: 0 });
    expect(again[1]).toMatchObject({ type: 'MEMORY_STATS', span: 6, position: 1 });
  });

  it("a foreign id (another user's row) creates instead of capturing", async () => {
    const theirs = await M.setDashboardWidgets(null, { widgets: [w()] }, ctx(other.id));

    const mine = await M.setDashboardWidgets(
      null,
      { widgets: [w({ id: theirs[0].id, span: 12 })] },
      ctx(user.id),
    );
    // A fresh row was minted for the caller; the other user's row is untouched.
    expect(mine[0].id).not.toBe(theirs[0].id);
    const theirRow = await db.dashboardWidget.findUnique({ where: { id: theirs[0].id } });
    expect(theirRow).toMatchObject({ userId: other.id, span: 4 });
  });

  it('an unknown id creates a new row', async () => {
    const ghost = generateId();
    const saved = await M.setDashboardWidgets(null, { widgets: [w({ id: ghost })] }, ctx(user.id));
    expect(saved).toHaveLength(1);
    expect(saved[0].id).not.toBe(ghost);
  });

  it('a repeated id in one payload updates once and creates the repeat', async () => {
    const [row] = await M.setDashboardWidgets(null, { widgets: [w()] }, ctx(user.id));
    const saved = await M.setDashboardWidgets(
      null,
      { widgets: [w({ id: row.id, span: 6 }), w({ id: row.id, span: 9 })] },
      ctx(user.id),
    );
    expect(saved).toHaveLength(2);
    expect(saved[0]).toMatchObject({ id: row.id, span: 6, position: 0 });
    expect(saved[1].id).not.toBe(row.id);
    expect(saved[1]).toMatchObject({ span: 9, position: 1 });
  });

  it('serializes concurrent replace-all writes for the same user (no duplicate union)', async () => {
    // Both start from an empty layout — the exact race the per-user advisory
    // lock closes (each deleteMany hits zero rows, so without the lock both
    // sets of creates would commit → a union with duplicate positions).
    await Promise.all([
      M.setDashboardWidgets(null, { widgets: [w({ span: 3 })] }, ctx(user.id)),
      M.setDashboardWidgets(null, { widgets: [w({ span: 9 })] }, ctx(user.id)),
    ]);
    const rows = await Q.dashboardWidgets(null, {}, ctx(user.id));
    // Last-writer-wins: exactly one widget survives, never a union of both.
    expect(rows).toHaveLength(1);
    expect([3, 9]).toContain(rows[0].span);
  });

  it('clamps out-of-range span to 1-12 and rowSpan to 1-4', async () => {
    const saved = await M.setDashboardWidgets(
      null,
      {
        widgets: [
          w({ span: 99, rowSpan: 99 }),
          w({ span: 0, rowSpan: 0 }),
          w({ span: 7.9, rowSpan: 2.9 }),
        ],
      },
      ctx(user.id),
    );
    expect(saved.map((r: any) => [r.span, r.rowSpan])).toEqual([
      [12, 4],
      [1, 1],
      [7, 2],
    ]);
    expect(saved.map((r: any) => r.position)).toEqual([0, 1, 2]);
  });

  it('rejects an unknown widget type', async () => {
    await expect(
      M.setDashboardWidgets(null, { widgets: [w({ type: 'BOGUS' })] }, ctx(user.id)),
    ).rejects.toThrow(/Unknown widget type/);
  });
});

describe('per-instance config', () => {
  it('round-trips config, and clearing it persists (the input is the full state)', async () => {
    const config = { orgId: 'org-1', items: 5 };
    const [row] = await M.setDashboardWidgets(null, { widgets: [w({ config })] }, ctx(user.id));
    expect(row.config).toEqual(config);

    const read = await Q.dashboardWidgets(null, {}, ctx(user.id));
    expect(read[0].config).toEqual(config);

    // Saving the same placement without config clears it.
    const cleared = await M.setDashboardWidgets(
      null,
      { widgets: [w({ id: row.id })] },
      ctx(user.id),
    );
    expect(cleared[0].id).toBe(row.id);
    expect(cleared[0].config).toBeNull();
  });

  it('rejects an oversized config', async () => {
    const big = { blob: 'x'.repeat(5000) };
    await expect(
      M.setDashboardWidgets(null, { widgets: [w({ config: big })] }, ctx(user.id)),
    ).rejects.toThrow(/config is too large/);
  });
});

describe('user scoping', () => {
  it("a non-user (App-key) caller has no widgets and cannot set them", async () => {
    expect(await Q.dashboardWidgets(null, {}, ctx(undefined))).toEqual([]);
    expect(await Q.dashboardWidgetData(null, {}, ctx(undefined))).toEqual([]);
    await expect(
      M.setDashboardWidgets(null, { widgets: [w()] }, ctx(undefined)),
    ).rejects.toThrow(/Authentication required/);
  });

  it("one user's selection is invisible to another", async () => {
    await M.setDashboardWidgets(null, { widgets: [w()] }, ctx(user.id));
    expect(await Q.dashboardWidgets(null, {}, ctx(other.id))).toEqual([]);
  });
});

describe('dashboardWidgetData — combined data', () => {
  it('memoryCount is the OWNED slice, not everything the caller can read (#1231)', async () => {
    // The specimen shape from #1231: a readable set strictly larger than the
    // owned set. Two org-owned memories the caller can read as a member, and
    // ONE they actually own. A fixture where the two sets coincide cannot tell
    // the fix from the defect — which is why the pre-#1231 version of this
    // test passed against an unfiltered count.
    const org = await db.organization.create({
      data: { id: generateId(), name: 'dw-org', urn: `dw-org-${generateId().slice(-8)}` },
    });
    await db.orgMember.create({
      data: { id: generateId(), organizationId: org.id, userId: user.id, role: 'READER' },
    });
    for (const n of ['dw-mem-a', 'dw-mem-b']) {
      await db.memory.create({
        data: {
          id: generateId(),
          organizationId: org.id,
          urn: `${org.urn}:${n}`,
          name: n,
          class: 'knowledge',
          visibility: 'ORGANIZATION',
        },
      });
    }
    await db.memory.create({
      data: {
        id: generateId(),
        ownerUserId: user.id,
        urn: `dw-owned-${generateId().slice(-8)}`,
        name: 'dw-mem-own',
        class: 'knowledge',
        visibility: 'ORGANIZATION',
      },
    });
    await M.setDashboardWidgets(null, { widgets: [w()] }, ctx(user.id));

    const data = await Q.dashboardWidgetData(null, {}, ctx(user.id));
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({ type: 'MEMORY_STATS', data: { memoryCount: 1 } });

    // Both halves, because either alone can hold while the tile is wrong. The
    // tile must equal the list it stands above...
    const owned = await Q.memories(null, { filter: { ownedByMe: true }, limit: 0 }, ctx(user.id));
    expect(data[0].data.memoryCount).toBe(owned.total);
    // ...and the unfiltered count must genuinely differ here, or the fixture
    // is not exercising the defect and the assertion above proves nothing.
    const readable = await Q.memories(null, { limit: 0 }, ctx(user.id));
    expect(readable.total).toBe(3);
  });

  it('agentCount is the OWNED slice, not every agent in the caller’s orgs (#1231)', async () => {
    // Same shape on the agent side: two the caller owns, one their member org
    // owns. The unfiltered `agents()` default view folds the org's in.
    const org = await db.organization.create({
      data: { id: generateId(), name: 'dw-ag-org', urn: `dw-ag-org-${generateId().slice(-8)}` },
    });
    await db.orgMember.create({
      data: { id: generateId(), organizationId: org.id, userId: user.id, role: 'READER' },
    });
    for (const n of ['dw-agent-a', 'dw-agent-b']) {
      await db.agent.create({
        data: {
          id: generateId(),
          ownerUserId: user.id,
          urn: `dw-agent-${generateId().slice(-8)}`,
          name: n,
        },
      });
    }
    await db.agent.create({
      data: {
        id: generateId(),
        organizationId: org.id,
        urn: `dw-org-agent-${generateId().slice(-8)}`,
        name: 'dw-agent-org',
      },
    });
    await M.setDashboardWidgets(null, { widgets: [w({ type: 'AGENT_STATS' })] }, ctx(user.id));

    const data = await Q.dashboardWidgetData(null, {}, ctx(user.id));
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({ type: 'AGENT_STATS', data: { agentCount: 2 } });

    const owned = await Q.agents(null, { filter: { ownedByMe: true }, limit: 0 }, ctx(user.id));
    expect(data[0].data.agentCount).toBe(owned.total);
    const readable = await Q.agents(null, { limit: 0 }, ctx(user.id));
    expect(readable.total).toBe(3);
  });

  it('a platform admin’s agentCount stays their OWN, not every agent on the platform (#1231)', async () => {
    // The worst instance of the defect, and the one a member-org fixture can
    // never show: `agents()` gives an unscoped ADMIN every live org-owned
    // agent, so the tile rendered a platform-wide count under a personal
    // heading. `filter.ownedByMe` is deliberately not an admin-bypass surface
    // (#782), so the tile reads the same for an admin as for anyone else.
    const foreign = await db.organization.create({
      data: { id: generateId(), name: 'dw-foreign', urn: `dw-foreign-${generateId().slice(-8)}` },
    });
    for (const n of ['dw-foreign-a', 'dw-foreign-b']) {
      await db.agent.create({
        data: {
          id: generateId(),
          organizationId: foreign.id,
          urn: `dw-foreign-agent-${generateId().slice(-8)}`,
          name: n,
        },
      });
    }
    await db.agent.create({
      data: {
        id: generateId(),
        ownerUserId: user.id,
        urn: `dw-admin-own-${generateId().slice(-8)}`,
        name: 'dw-agent-admin-own',
      },
    });
    const adminCtx: Context = { db, userId: user.id, roles: ['ADMIN'] };
    await M.setDashboardWidgets(null, { widgets: [w({ type: 'AGENT_STATS' })] }, adminCtx);

    const data = await Q.dashboardWidgetData(null, {}, adminCtx);
    expect(data[0]).toMatchObject({ type: 'AGENT_STATS', data: { agentCount: 1 } });
    // The positive control: unfiltered, this admin reaches the foreign org's
    // agents. Without it, `1` could just mean the fixture built nothing.
    const readable = await Q.agents(null, { limit: 0 }, adminCtx);
    expect(readable.total).toBe(3);
  });

  it('emits one entry per PLACEMENT, keyed by row id, in position order (#797)', async () => {
    // Was one-entry-per-TYPE before #797. Duplicate placements of a type are
    // now distinct entries, which is what makes duplicating a widget useful.
    const saved = await M.setDashboardWidgets(null, { widgets: [w(), w()] }, ctx(user.id));
    const data = await Q.dashboardWidgetData(null, {}, ctx(user.id));
    expect(data).toHaveLength(2);
    expect(data.map((d: { widgetId: string }) => d.widgetId)).toEqual([saved[0].id, saved[1].id]);
    expect(data.every((d: { type: string }) => d.type === 'MEMORY_STATS')).toBe(true);
  });

  it('is empty when the user has no widgets', async () => {
    expect(await Q.dashboardWidgetData(null, {}, ctx(user.id))).toEqual([]);
  });

  // NOT TESTED, deliberately: "a placement whose type has no provider is
  // skipped". The branch is unreachable from a test. Writing a DB-only enum
  // label doesn't work — the Prisma client validates enum values on READ and
  // throws before the resolver's provider lookup runs. Reaching it needs a
  // member in schema.prisma's enum with no entry in WIDGET_DATA_PROVIDERS,
  // i.e. a regenerated client, which a test can't do at runtime. The guard
  // stays because that state is real mid-development (enum member added before
  // its provider is written) and the mutation's allowlist can't catch it.
});

describe('dashboardWidgetData — per-instance config (#797)', () => {
  /** Seed `count` read events for the user, `daysAgo` days back. */
  const seedReads = async (count: number, daysAgo: number, memoryId?: string) => {
    const at = new Date(Date.now() - daysAgo * 86_400_000);
    await db.usageEvent.createMany({
      data: Array.from({ length: count }, () => ({
        id: generateId(),
        type: 'read',
        userId: user.id,
        memoryId: memoryId ?? null,
        createdAt: at,
      })),
    });
  };

  it('gives two placements of one type DIFFERENT data from their own configs', async () => {
    await seedReads(2, 1); // inside both windows
    await seedReads(3, 20); // inside the 30-day window only

    const saved = await M.setDashboardWidgets(
      null,
      {
        widgets: [
          w({ type: 'USAGE_ACTIVITY', config: { windowDays: 7 } }),
          w({ type: 'USAGE_ACTIVITY', config: { windowDays: 30 } }),
        ],
      },
      ctx(user.id),
    );

    const data = await Q.dashboardWidgetData(null, {}, ctx(user.id));
    expect(data).toHaveLength(2);
    expect(data[0].widgetId).toBe(saved[0].id);
    expect(data[1].widgetId).toBe(saved[1].id);

    const totalReads = (d: { data: { buckets: { reads: number }[] } }) =>
      d.data.buckets.reduce((n, b) => n + b.reads, 0);
    expect(data[0].data.windowDays).toBe(7);
    expect(totalReads(data[0])).toBe(2);
    expect(data[1].data.windowDays).toBe(30);
    expect(totalReads(data[1])).toBe(5);
  });

  it('falls back to defaults when a placement has no config', async () => {
    await seedReads(1, 1);
    await M.setDashboardWidgets(null, { widgets: [w({ type: 'USAGE_ACTIVITY' })] }, ctx(user.id));
    const data = await Q.dashboardWidgetData(null, {}, ctx(user.id));
    expect(data[0].data.windowDays).toBe(7);
    expect(data[0].data.invalidConfig).toBeUndefined();
  });

  it('clamps an out-of-range windowDays and ignores a non-object config', async () => {
    await M.setDashboardWidgets(
      null,
      {
        widgets: [
          w({ type: 'USAGE_ACTIVITY', config: { windowDays: 9999 } }),
          w({ type: 'USAGE_ACTIVITY', config: { windowDays: 0 } }),
          w({ type: 'USAGE_ACTIVITY', config: 'not-an-object' }),
        ],
      },
      ctx(user.id),
    );
    const data = await Q.dashboardWidgetData(null, {}, ctx(user.id));
    expect(data.map((d: { data: { windowDays: number } }) => d.data.windowDays)).toEqual([
      90, 1, 7,
    ]);
  });

  it('whitelists config.bucket instead of passing an arbitrary string through', async () => {
    // config is raw JSON — nothing GraphQL-validates `bucket` on the way in, so
    // an unknown value must fall back to the default rather than reach the
    // aggregation (PR #799 review, Copilot).
    await M.setDashboardWidgets(
      null,
      {
        widgets: [
          w({ type: 'USAGE_ACTIVITY', config: { bucket: 'MONTH' } }),
          w({ type: 'USAGE_ACTIVITY', config: { bucket: 'DROP TABLE nodes' } }),
          w({ type: 'USAGE_ACTIVITY', config: { bucket: '__proto__' } }),
        ],
      },
      ctx(user.id),
    );
    const data = await Q.dashboardWidgetData(null, {}, ctx(user.id));
    // All three succeed — the bad ones silently use the DAY default, and none
    // reports invalidConfig (they never reached the query as a bad value).
    expect(data).toHaveLength(3);
    expect(
      data.every((d: { data: { invalidConfig?: boolean } }) => !d.data.invalidConfig),
    ).toBe(true);
  });

  it('degrades one misconfigured placement without failing the whole payload', async () => {
    await M.setDashboardWidgets(
      null,
      {
        widgets: [
          w({ type: 'USAGE_ACTIVITY', config: { timeZone: 'Mars/Olympus_Mons' } }),
          w({ type: 'MEMORY_STATS' }),
        ],
      },
      ctx(user.id),
    );
    const data = await Q.dashboardWidgetData(null, {}, ctx(user.id));
    expect(data).toHaveLength(2);
    expect(data[0].data).toMatchObject({ buckets: [], invalidConfig: true });
    // The sibling widget is unaffected — that's the point.
    expect(data[1].data).toHaveProperty('memoryCount');
  });

  it('returns empty buckets for a memoryRef the caller cannot read', async () => {
    const otherOrg = await db.organization.create({
      data: { id: generateId(), name: 'dw-other-org', urn: `dw-other-${generateId().slice(-8)}` },
    });
    const foreign = await db.memory.create({
      data: {
        id: generateId(),
        organizationId: otherOrg.id,
        urn: `${otherOrg.urn}:secret`,
        name: 'secret',
        class: 'knowledge',
      },
    });
    await seedReads(4, 1, foreign.id);

    await M.setDashboardWidgets(
      null,
      { widgets: [w({ type: 'USAGE_ACTIVITY', config: { memoryRef: foreign.id } })] },
      ctx(user.id),
    );
    const data = await Q.dashboardWidgetData(null, {}, ctx(user.id));
    // Not a fallback to the caller's own activity — that would mislabel one
    // user's data as the memory's. Empty, indistinguishable from nonexistent.
    expect(data[0].data.buckets).toEqual([]);
  });
});

describe('dashboardWidgetData — usage-activity multi-memory config (#805)', () => {
  /** Read events attributed to the user but to NO memory (own-activity only). */
  const seedReadsForUser = async (count: number) => {
    await db.usageEvent.createMany({
      data: Array.from({ length: count }, () => ({
        id: generateId(),
        type: 'read',
        userId: user.id,
        createdAt: new Date(Date.now() - 86_400_000),
      })),
    });
  };

  /** A memory the `user` can read, plus `reads` read events attributed to it. */
  const readableMemory = async (name: string, reads: number) => {
    const org = await db.organization.create({
      data: { id: generateId(), name: `dw-${name}-org`, urn: `dw-${name}-${generateId().slice(-8)}` },
    });
    await db.orgMember.create({
      data: { id: generateId(), organizationId: org.id, userId: user.id, role: 'READER' },
    });
    const memory = await db.memory.create({
      data: {
        id: generateId(),
        organizationId: org.id,
        urn: `${org.urn}:${name}`,
        name,
        class: 'knowledge',
        visibility: 'ORGANIZATION',
      },
    });
    await db.usageEvent.createMany({
      data: Array.from({ length: reads }, () => ({
        id: generateId(),
        type: 'read',
        userId: user.id,
        memoryId: memory.id,
        createdAt: new Date(Date.now() - 86_400_000),
      })),
    });
    return memory;
  };

  const totalReads = (d: { data: { buckets: { reads: number }[] } }) =>
    d.data.buckets.reduce((n, b) => n + b.reads, 0);

  it('unions the memories named in config.memoryRefs', async () => {
    const m1 = await readableMemory('multi-a', 2);
    const m2 = await readableMemory('multi-b', 3);
    await readableMemory('multi-c', 9); // readable but NOT named — must not count

    await M.setDashboardWidgets(
      null,
      { widgets: [w({ type: 'USAGE_ACTIVITY', config: { memoryRefs: [m1.id, m2.id] } })] },
      ctx(user.id),
    );
    const data = await Q.dashboardWidgetData(null, {}, ctx(user.id));
    expect(totalReads(data[0])).toBe(5);
    expect(data[0].data.invalidConfig).toBeUndefined();
  });

  it('reads a legacy single memoryRef config as a one-element union (no data migration)', async () => {
    // Placements saved before #805 still carry the scalar key; they must keep
    // scoping exactly as before rather than silently widening to own activity.
    const m1 = await readableMemory('legacy', 4);
    await seedReadsForUser(6); // own activity the legacy scope must NOT pick up

    await M.setDashboardWidgets(
      null,
      { widgets: [w({ type: 'USAGE_ACTIVITY', config: { memoryRef: m1.id } })] },
      ctx(user.id),
    );
    const data = await Q.dashboardWidgetData(null, {}, ctx(user.id));
    expect(totalReads(data[0])).toBe(4);
  });

  it('prefers memoryRefs over a legacy memoryRef when a config carries both', async () => {
    const legacy = await readableMemory('both-legacy', 2);
    const current = await readableMemory('both-current', 7);

    await M.setDashboardWidgets(
      null,
      {
        widgets: [
          w({
            type: 'USAGE_ACTIVITY',
            config: { memoryRef: legacy.id, memoryRefs: [current.id] },
          }),
        ],
      },
      ctx(user.id),
    );
    const data = await Q.dashboardWidgetData(null, {}, ctx(user.id));
    expect(totalReads(data[0])).toBe(7);
  });

  it('truncates an over-long memoryRefs list instead of failing the widget', async () => {
    // The QUERY rejects >20 refs; config JSON is untrusted, so the provider
    // clamps — one bad placement must never take down the shared payload.
    const m1 = await readableMemory('clamped', 3);
    const filler = Array.from({ length: 25 }, () => generateId());

    await M.setDashboardWidgets(
      null,
      {
        widgets: [
          w({ type: 'USAGE_ACTIVITY', config: { memoryRefs: [m1.id, ...filler] } }),
          w({ type: 'MEMORY_STATS' }),
        ],
      },
      ctx(user.id),
    );
    const data = await Q.dashboardWidgetData(null, {}, ctx(user.id));
    expect(data).toHaveLength(2);
    // Truncated to the first 20 — m1 leads the list, so its events survive and
    // the widget renders rather than reporting invalidConfig.
    expect(data[0].data.invalidConfig).toBeUndefined();
    expect(totalReads(data[0])).toBe(3);
    expect(data[1].data).toHaveProperty('memoryCount');
  });

  it('drops non-string entries, and a list left empty stays an EMPTY union', async () => {
    await seedReadsForUser(5);
    await M.setDashboardWidgets(
      null,
      {
        widgets: [
          w({ type: 'USAGE_ACTIVITY', config: { memoryRefs: [42, null, ''] } }),
          // Not an array at all → no memory scope is named → own activity.
          w({ type: 'USAGE_ACTIVITY', config: { memoryRefs: 'not-a-list' } }),
        ],
      },
      ctx(user.id),
    );
    const data = await Q.dashboardWidgetData(null, {}, ctx(user.id));
    // A garbage list must not silently relabel the caller's own activity as
    // some memory's — it stays the union of nothing.
    expect(data[0].data.buckets).toEqual([]);
    expect(totalReads(data[1])).toBe(5);
  });
});
