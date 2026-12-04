/**
 * #473 — the uniform base read surface: per entity, a find-one taking
 * `ref` (PK or fully-qualified URN), a paginated find-many returning the
 * { items, total } envelope, and the cor:api:100:01 orgRef scope (member →
 * scope, non-member → empty page, no disclosure, no admin bypass).
 *
 * Migrated legacy suites cover the semantics the new queries inherited
 * (myMemories→memories, myApps→apps, searchUsers→users, …); this file
 * covers what is NEW: the Edge and Agent surfaces, user(ref), the
 * aiServiceConfig find-one, node(ref) full-URN dispatch, the PUBLIC
 * marketplace slice of memories(), and the envelope/limit contract.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const Q = resolvers.Query as any;

let orgA: { id: string; urn: string };
let orgB: { id: string; urn: string };
let member: { id: string };   // member of orgA only
let stranger: { id: string }; // member of NO org
let admin: { id: string };    // platform ADMIN, member of nothing
let memA: { id: string; urn: string };
let nodeA1: { id: string; loc: string };
let nodeA2: { id: string; loc: string };
let edgeA: { id: string; loc: string };
let agentA: { id: string; urn: string };

const ctx = (userId?: string, roles: Context['roles'] = ['READER']): Context =>
  ({ db, userId, roles });

beforeEach(async () => {
  await cleanDb(db);
  // Spec 048 dropped `isVisible` — every org is listable, so the admin
  // `organizations` browse returns them all.
  orgA = await db.organization.create({
    data: { id: generateId(), name: 'uni-a', urn: `uni-a-${Date.now()}` },
  });
  orgB = await db.organization.create({
    data: { id: generateId(), name: 'uni-b', urn: `uni-b-${Date.now()}` },
  });
  member = await db.user.create({
    data: { id: generateId(), githubId: 47101, githubUsername: 'uni-member', handle: 'uni-member' },
  });
  stranger = await db.user.create({
    data: { id: generateId(), githubId: 47102, githubUsername: 'uni-stranger', handle: 'uni-stranger' },
  });
  admin = await db.user.create({
    data: { id: generateId(), githubId: 47103, githubUsername: 'uni-admin', roles: ['ADMIN'] },
  });
  await db.orgMember.create({
    data: { id: generateId(), organizationId: orgA.id, userId: member.id, role: 'READER' },
  });
  memA = await db.memory.create({
    data: {
      id: generateId(), organizationId: orgA.id, urn: `${orgA.urn}:mem-a`,
      name: 'mem-a', class: 'knowledge', visibility: 'ORGANIZATION',
    },
  });
  nodeA1 = await db.node.create({
    data: { id: generateId(), memoryId: memA.id, loc: 'uni:start', name: 'start' },
  });
  nodeA2 = await db.node.create({
    data: { id: generateId(), memoryId: memA.id, loc: 'uni:next', name: 'next' },
  });
  edgeA = await db.edge.create({
    data: {
      id: generateId(), memoryId: memA.id, sourceId: nodeA1.id, targetId: nodeA2.id,
      loc: 'uni:start:next', name: 'next',
    },
  });
  agentA = await db.agent.create({
    data: {
      id: generateId(), organizationId: orgA.id, urn: `${orgA.urn}:uni-agent`,
      name: 'Uni Agent', visibility: 'ORGANIZATION',
    },
  });
});

// ---------------------------------------------------------------------------
// Edge
// ---------------------------------------------------------------------------

describe('Query.edge(ref) — the uniform single-edge read', () => {
  it('resolves by PK and by canonical hrn:edge URN', async () => {
    expect((await Q.edge(null, { ref: edgeA.id }, ctx(member.id)))?.id).toBe(edgeA.id);
    const urn = `hrn:edge:${memA.urn.replace(':', '::')}::${edgeA.loc}`;
    expect((await Q.edge(null, { ref: urn }, ctx(member.id)))?.id).toBe(edgeA.id);
  });

  it('returns null for a non-member (denied ≡ not-found) and for a missing edge', async () => {
    expect(await Q.edge(null, { ref: edgeA.id }, ctx(stranger.id))).toBeNull();
    expect(await Q.edge(null, { ref: generateId() }, ctx(member.id))).toBeNull();
  });
});

describe('Query.edges — the uniform paginated edge list', () => {
  it('returns the member-readable edges in the { items, total } envelope', async () => {
    const page = await Q.edges(null, {}, ctx(member.id));
    expect(page.total).toBe(1);
    expect(page.items.map((e: { id: string }) => e.id)).toEqual([edgeA.id]);
  });

  it('a stranger gets an empty page', async () => {
    expect(await Q.edges(null, {}, ctx(stranger.id))).toEqual({ items: [], total: 0 });
  });

  it('filters by memoryId (ID or URN), sourceNodeId, targetNodeId', async () => {
    expect((await Q.edges(null, { filter: { memoryRef: memA.urn } }, ctx(member.id))).total).toBe(1);
    expect(
      (await Q.edges(null, { filter: { sourceRef: nodeA1.id } }, ctx(member.id))).total,
    ).toBe(1);
    expect(
      (await Q.edges(null, { filter: { targetRef: nodeA1.id } }, ctx(member.id))).total,
    ).toBe(0);
  });

  it('orgRef: member → scoped, non-member → empty page (no disclosure)', async () => {
    expect((await Q.edges(null, { orgRef: orgA.id }, ctx(member.id))).total).toBe(1);
    expect(await Q.edges(null, { orgRef: orgB.id }, ctx(member.id))).toEqual({ items: [], total: 0 });
    expect(await Q.edges(null, { orgRef: 'no-such-org' }, ctx(member.id))).toEqual({ items: [], total: 0 });
  });

  it('excludes soft-deleted edges unless filter.includeDeleted', async () => {
    await db.edge.update({ where: { id: edgeA.id }, data: { deletedAt: new Date() } });
    expect((await Q.edges(null, {}, ctx(member.id))).total).toBe(0);
    expect(
      (await Q.edges(null, { filter: { includeDeleted: true } }, ctx(member.id))).total,
    ).toBe(1);
  });

  it('limit: 0 is the count-only page', async () => {
    expect(await Q.edges(null, { limit: 0 }, ctx(member.id))).toEqual({ items: [], total: 1 });
  });
});

// ---------------------------------------------------------------------------
// Agent
// ---------------------------------------------------------------------------

describe('Query.agent(ref) — the uniform single-agent read', () => {
  it('resolves by PK and by URN for an org member and a platform admin', async () => {
    expect((await Q.agent(null, { ref: agentA.id }, ctx(member.id)))?.id).toBe(agentA.id);
    expect((await Q.agent(null, { ref: `urn:agent:${agentA.urn}` }, ctx(member.id)))?.id).toBe(agentA.id);
    expect((await Q.agent(null, { ref: agentA.id }, ctx(admin.id, ['ADMIN'])))?.id).toBe(agentA.id);
  });

  it('null for a non-member and for a missing agent alike (#1944: no existence oracle)', async () => {
    expect(await Q.agent(null, { ref: agentA.id }, ctx(stranger.id))).toBeNull();
    expect(await Q.agent(null, { ref: generateId() }, ctx(member.id))).toBeNull();
  });

  it('a REVOKED (soft-deleted) membership no longer authorizes agent(ref) / app(ref) (PR-475 review, Codex P1)', async () => {
    const app = await db.app.create({
      data: { id: generateId(), organizationId: orgA.id, urn: `${orgA.urn}:uni-app`, name: 'Uni App' },
    });
    // Sanity: while the membership is live, both reads succeed.
    expect((await Q.agent(null, { ref: agentA.id }, ctx(member.id)))?.id).toBe(agentA.id);
    expect((await Q.app(null, { ref: app.id }, ctx(member.id)))?.id).toBe(app.id);
    // Revoke (soft-delete) the membership — requireOrgRole must now deny.
    await db.orgMember.updateMany({
      where: { organizationId: orgA.id, userId: member.id },
      data: { deletedAt: new Date() },
    });
    expect(await Q.agent(null, { ref: agentA.id }, ctx(member.id))).toBeNull(); // #1944: as absent
    await expect(Q.app(null, { ref: app.id }, ctx(member.id))).rejects.toThrow('Forbidden');
  });

  it('a REVOKED membership no longer grants memory WRITE access (requireMemoryWriteAccess sweep)', async () => {
    // Promote to CONTRIBUTOR, verify write works, revoke, verify denied.
    await db.orgMember.updateMany({
      where: { organizationId: orgA.id, userId: member.id },
      data: { role: 'CONTRIBUTOR' },
    });
    const M = resolvers.Mutation as any;
    const written = await M.createNode(
      null,
      { input: { memoryRef: memA.id, loc: 'uni:write-check', name: 'w' } },
      ctx(member.id),
    );
    expect(written?.loc).toBe('uni:write-check');
    await db.orgMember.updateMany({
      where: { organizationId: orgA.id, userId: member.id },
      data: { deletedAt: new Date() },
    });
    await expect(
      M.createNode(
        null,
        { input: { memoryRef: memA.id, loc: 'uni:write-check-2', name: 'w2' } },
        ctx(member.id),
      ),
    ).rejects.toThrow(/MEMORY_NOT_FOUND/);
  });
});

describe('Query.agents — the uniform paginated agent list', () => {
  it('member sees their orgs agents; stranger an empty page; admin everything', async () => {
    await db.agent.create({
      data: { id: generateId(), organizationId: orgB.id, urn: `${orgB.urn}:b-agent`, name: 'B Agent' },
    });
    expect((await Q.agents(null, {}, ctx(member.id))).total).toBe(1);
    expect(await Q.agents(null, {}, ctx(stranger.id))).toEqual({ items: [], total: 0 });
    expect((await Q.agents(null, {}, ctx(admin.id, ['ADMIN']))).total).toBe(2);
  });

  it('orgRef: member → scoped; non-member → empty; NO admin bypass', async () => {
    expect((await Q.agents(null, { orgRef: orgA.urn }, ctx(member.id))).total).toBe(1);
    expect(await Q.agents(null, { orgRef: orgB.id }, ctx(member.id))).toEqual({ items: [], total: 0 });
    // The admin is not a member of orgA — scoping is a membership concept.
    expect(await Q.agents(null, { orgRef: orgA.id }, ctx(admin.id, ['ADMIN']))).toEqual({ items: [], total: 0 });
  });

  it('filter narrows by visibility', async () => {
    await db.agent.create({
      data: {
        id: generateId(), organizationId: orgA.id, urn: `${orgA.urn}:pub-agent`,
        name: 'Pub Agent', visibility: 'PUBLIC',
      },
    });
    const page = await Q.agents(null, { filter: { visibility: 'PUBLIC' } }, ctx(member.id));
    expect(page.total).toBe(1);
    expect(page.items[0].visibility).toBe('PUBLIC');
  });
});

// ---------------------------------------------------------------------------
// User
// ---------------------------------------------------------------------------

describe('Query.user(ref) — the uniform single-user read', () => {
  it('resolves self, a co-member, and any user for a platform admin (PK or handle URN)', async () => {
    expect((await Q.user(null, { ref: member.id }, ctx(member.id)))?.id).toBe(member.id);
    const coMember = await db.user.create({
      data: { id: generateId(), githubId: 47104, githubUsername: 'uni-co', handle: 'uni-co' },
    });
    await db.orgMember.create({
      data: { id: generateId(), organizationId: orgA.id, userId: coMember.id, role: 'READER' },
    });
    expect((await Q.user(null, { ref: 'hrn:user:uni-co' }, ctx(member.id)))?.id).toBe(coMember.id);
    expect((await Q.user(null, { ref: stranger.id }, ctx(admin.id, ['ADMIN'])))?.id).toBe(stranger.id);
  });

  it('a stranger gets null — denied and missing are indistinguishable (#384)', async () => {
    expect(await Q.user(null, { ref: member.id }, ctx(stranger.id))).toBeNull();
    expect(await Q.user(null, { ref: 'hrn:user:no-such-handle' }, ctx(member.id))).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Memory — the PUBLIC marketplace slice + envelope/limit contract
// ---------------------------------------------------------------------------

describe('Query.memories — scope slices and the envelope contract', () => {
  it('filter.visibility: PUBLIC is the marketplace slice (the old publicMemories)', async () => {
    const pub = await db.memory.create({
      data: {
        id: generateId(), organizationId: orgB.id, urn: `${orgB.urn}:pub`,
        name: 'pub', class: 'knowledge', visibility: 'PUBLIC',
      },
    });
    // The stranger is in no org: default union is empty, PUBLIC slice is not.
    expect((await Q.memories(null, {}, ctx(stranger.id))).total).toBe(0);
    const marketplace = await Q.memories(null, { filter: { visibility: 'PUBLIC' } }, ctx(stranger.id));
    expect(marketplace.items.map((m: { id: string }) => m.id)).toEqual([pub.id]);
  });

  it('paginates deterministically with an exact total; limit: 0 = count only', async () => {
    for (const n of ['aa', 'bb', 'cc']) {
      await db.memory.create({
        data: {
          id: generateId(), organizationId: orgA.id, urn: `${orgA.urn}:${n}`,
          name: n, class: 'knowledge',
        },
      });
    }
    const page1 = await Q.memories(null, { limit: 2, offset: 0 }, ctx(member.id));
    const page2 = await Q.memories(null, { limit: 2, offset: 2 }, ctx(member.id));
    expect(page1.total).toBe(4); // mem-a + aa + bb + cc
    expect(page1.items).toHaveLength(2);
    expect(page2.items).toHaveLength(2);
    const names = [...page1.items, ...page2.items].map((m: { name: string }) => m.name);
    expect(names).toEqual(['aa', 'bb', 'cc', 'mem-a']); // name-asc, no dup/drop
    expect(await Q.memories(null, { limit: 0 }, ctx(member.id))).toMatchObject({ items: [], total: 4 });
  });
});

// ---------------------------------------------------------------------------
// Node — ref dispatch forms not covered by the migrated #335/#391 suites
// ---------------------------------------------------------------------------

describe('Query.node(ref) — URN dispatch', () => {
  it('resolves an explicit canonical hrn:node URN and a bare full URN', async () => {
    const canonical = `hrn:node:${memA.urn.replace(':', '::')}::${nodeA1.loc}`;
    expect((await Q.node(null, { ref: canonical }, ctx(member.id)))?.id).toBe(nodeA1.id);
    const bare = `${memA.urn.replace(':', '::')}::${nodeA1.loc}`;
    expect((await Q.node(null, { ref: bare }, ctx(member.id)))?.id).toBe(nodeA1.id);
  });

  it('URN-resolved reads still respect the access gate (denied ≡ null)', async () => {
    const canonical = `hrn:node:${memA.urn.replace(':', '::')}::${nodeA1.loc}`;
    expect(await Q.node(null, { ref: canonical }, ctx(stranger.id))).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// AiServiceConfig — find-one + the unfiltered admin list
// ---------------------------------------------------------------------------

describe('Query.aiServiceConfig(ref) + unfiltered aiServiceConfigs', () => {
  let orgAdmin: { id: string };
  let cfg: { id: string };

  beforeEach(async () => {
    orgAdmin = await db.user.create({
      data: { id: generateId(), githubId: 47105, githubUsername: 'uni-org-admin' },
    });
    await db.orgMember.create({
      data: { id: generateId(), organizationId: orgA.id, userId: orgAdmin.id, role: 'ADMIN' },
    });
    cfg = await db.aiServiceConfig.create({
      data: {
        id: generateId(), organizationId: orgA.id, name: 'default',
        provider: 'anthropic', model: 'claude-sonnet-5',
      },
    });
  });

  it('org ADMIN of the owning org reads the masked config; missing id is null', async () => {
    const out = await Q.aiServiceConfig(null, { ref: cfg.id }, ctx(orgAdmin.id));
    expect(out?.id).toBe(cfg.id);
    expect(out?.ownerType).toBe('ORGANIZATION');
    expect(JSON.stringify(out)).not.toContain('apiKeyEncrypted');
    expect(await Q.aiServiceConfig(null, { ref: generateId() }, ctx(orgAdmin.id))).toBeNull();
  });

  it('a plain member is denied (org-ADMIN bar, mirroring the list gate)', async () => {
    await expect(Q.aiServiceConfig(null, { ref: cfg.id }, ctx(member.id))).rejects.toThrow('Forbidden');
  });

  it('unfiltered aiServiceConfigs is the platform-admin cross-owner view only', async () => {
    const page = await Q.aiServiceConfigs(null, {}, ctx(admin.id, ['ADMIN']));
    expect(page.total).toBe(1);
    expect(page.items[0].id).toBe(cfg.id);
    await expect(Q.aiServiceConfigs(null, {}, ctx(orgAdmin.id))).rejects.toThrow('Forbidden');
  });
});

// ---------------------------------------------------------------------------
// Organizations / Users — envelope + admin reach (the merged my* semantics)
// ---------------------------------------------------------------------------

describe('Query.organizations / Query.users — merged list semantics', () => {
  it('organizations: member → memberships; admin → all; envelope shape', async () => {
    const mine = await Q.organizations(null, {}, ctx(member.id));
    expect(mine.total).toBe(1);
    expect(mine.items[0].id).toBe(orgA.id);
    expect((await Q.organizations(null, {}, ctx(admin.id, ['ADMIN']))).total).toBe(2);
    expect(await Q.organizations(null, { limit: 0 }, ctx(member.id))).toMatchObject({ total: 1 });
  });

  it('organizations: an admin browse returns every org (spec 048 — isVisible dropped)', async () => {
    const other1 = await db.organization.create({
      data: { id: generateId(), name: 'uni-other1', urn: `uni-other1-${Date.now()}` },
    });
    const other2 = await db.organization.create({
      data: { id: generateId(), name: 'uni-other2', urn: `uni-other2-${Date.now()}` },
    });
    const adminCtx = ctx(admin.id, ['ADMIN']);
    const res = await Q.organizations(null, {}, adminCtx);
    const idsSeen = res.items.map((o: { id: string }) => o.id);
    // orgA + orgB (beforeEach) + the two just created — no org is hidden now.
    expect(idsSeen).toEqual(expect.arrayContaining([orgA.id, orgB.id, other1.id, other2.id]));
    expect(res.total).toBeGreaterThanOrEqual(4);
  });

  it('organization(ref): a non-member admin resolves any org; a non-admin non-member cannot (spec 048)', async () => {
    const other = await db.organization.create({
      data: { id: generateId(), name: 'uni-ref-other', urn: `uni-ref-other-${Date.now()}` },
    });
    const adminCtx = ctx(admin.id, ['ADMIN']);
    // Non-member admin resolves any org — every org is listable now.
    expect((await Q.organization(null, { ref: other.id }, adminCtx))?.id).toBe(other.id);
    // A non-admin non-member is still Forbidden (membership is the read gate).
    await expect(Q.organization(null, { ref: other.id }, ctx(member.id))).rejects.toThrow(/forbidden/i);
    // ...but a member resolves their own org.
    await db.orgMember.create({
      data: { id: generateId(), organizationId: other.id, userId: member.id, role: 'OWNER' },
    });
    expect((await Q.organization(null, { ref: other.id }, ctx(member.id)))?.id).toBe(other.id);
  });

  it('users: admin full list is paginated with an exact total', async () => {
    const page = await Q.users(null, { limit: 2 }, ctx(admin.id, ['ADMIN']));
    expect(page.total).toBe(3); // member, stranger, admin
    expect(page.items).toHaveLength(2);
  });

  it('organizations filter.memberOnly: admin gets only their member orgs', async () => {
    // A platform ADMIN who IS a member of exactly one org — memberOnly
    // restricts even the admin's unscoped reach to their own memberships
    // (the old myOrganizations semantics, cor:api:120:03).
    await db.orgMember.create({
      data: { id: generateId(), organizationId: orgA.id, userId: admin.id, role: 'READER' },
    });
    const adminCtx = ctx(admin.id, ['ADMIN']);
    expect((await Q.organizations(null, {}, adminCtx)).total).toBe(2); // default: unscoped
    const mine = await Q.organizations(null, { filter: { memberOnly: true } }, adminCtx);
    expect(mine.total).toBe(1);
    expect(mine.items[0].id).toBe(orgA.id);
  });

  it('organizations filter.memberOnly: no-op for a member (default scope IS memberships)', async () => {
    const dflt = await Q.organizations(null, {}, ctx(member.id));
    const scoped = await Q.organizations(null, { filter: { memberOnly: true } }, ctx(member.id));
    expect(scoped.total).toBe(dflt.total);
    expect(scoped.items.map((o: { id: string }) => o.id)).toEqual(
      dflt.items.map((o: { id: string }) => o.id),
    );
    // memberOnly: false / omitted-field filter behaves like no filter.
    expect((await Q.organizations(null, { filter: {} }, ctx(member.id))).total).toBe(dflt.total);
  });

  it('organizations filter.memberOnly: revoked membership excluded', async () => {
    await db.orgMember.create({
      data: {
        id: generateId(), organizationId: orgB.id, userId: admin.id,
        role: 'READER', deletedAt: new Date(),
      },
    });
    await db.orgMember.create({
      data: { id: generateId(), organizationId: orgA.id, userId: admin.id, role: 'READER' },
    });
    const mine = await Q.organizations(
      null, { filter: { memberOnly: true } }, ctx(admin.id, ['ADMIN']),
    );
    expect(mine.total).toBe(1);
    expect(mine.items[0].id).toBe(orgA.id);
  });
});

// ---------------------------------------------------------------------------
// #481 — Node.urn / Edge.urn field resolvers
// ---------------------------------------------------------------------------

describe('Node.urn / Edge.urn (#481)', () => {
  const T = resolvers as any;

  it('composes the canonical node URN from a legacy-stored memory urn', async () => {
    // memA.urn is stored legacy (`<org>:mem-a`); composition canonicalizes.
    const urn = await T.Node.urn({ loc: nodeA1.loc, memoryId: memA.id }, {}, ctx(member.id));
    expect(urn).toBe(`hrn:node:${orgA.urn}:mem-a:${nodeA1.loc}`);
  });

  it('uses a preloaded memory relation without a DB round trip, but not a partial select missing urn', async () => {
    const c = ctx(member.id);
    const preloaded = await T.Node.urn(
      { loc: nodeA1.loc, memoryId: 'would-404-if-fetched', memory: { urn: memA.urn } },
      {},
      c,
    );
    expect(preloaded).toBe(`hrn:node:${orgA.urn}:mem-a:${nodeA1.loc}`);
    // A partial select without urn must fall through to the loader, not
    // compose "undefined" (findings:node-memory-partial-select-truncates).
    const partial = await T.Node.urn(
      { loc: nodeA1.loc, memoryId: memA.id, memory: { id: memA.id } },
      {},
      c,
    );
    expect(partial).toBe(`hrn:node:${orgA.urn}:mem-a:${nodeA1.loc}`);
  });

  it('memoizes the memory-urn lookup per request (shared cache with Edge.urn)', async () => {
    const c = ctx(member.id);
    await T.Node.urn({ loc: nodeA1.loc, memoryId: memA.id }, {}, c);
    await T.Node.urn({ loc: nodeA2.loc, memoryId: memA.id }, {}, c);
    await T.Edge.urn({ loc: edgeA.loc, memoryId: memA.id }, {}, c);
    expect(c.memoryUrnCache?.size).toBe(1); // one entry, three field resolutions
  });

  it('composes the canonical edge URN (source-side memory)', async () => {
    const urn = await T.Edge.urn({ loc: edgeA.loc, memoryId: memA.id }, {}, ctx(member.id));
    expect(urn).toBe(`hrn:edge:${orgA.urn}:mem-a:${edgeA.loc}`);
  });

  it('flows through the query surfaces: node(ref) and findNodes hits carry urn', async () => {
    const node = await Q.node(null, { ref: nodeA1.id }, ctx(member.id));
    expect(await T.Node.urn(node, {}, ctx(member.id))).toContain(`:${nodeA1.loc}`);
    const found = await Q.findNodes(null, { filter: { memoryRefs: [memA.id] } }, ctx(member.id));
    expect(found.hits.length).toBeGreaterThan(0);
    const viaList = await T.Node.urn(found.hits[0].node, {}, ctx(member.id));
    expect(viaList.startsWith('hrn:node:')).toBe(true);
  });

  it('never nulls the non-null field: missing memory row falls back loudly-shaped', async () => {
    const urn = await T.Node.urn({ loc: 'x', memoryId: generateId() }, {}, ctx(member.id));
    expect(urn).toBe('hrn:node:unknown:x');
  });
});

describe('Node.urn / Edge.urn — legacy role-marker memory URNs (#481 Codex review)', () => {
  it('composes a canonical, parseable URN for a legacy app-user memory', async () => {
    const T = resolvers as any;
    const mlMem = await db.memory.create({
      data: {
        id: generateId(),
        organizationId: orgA.id,
        urn: `${orgA.urn}:agent-x:app-user:42`, // legacy single-colon role-marker form
        name: 'uni-ml',
        class: 'knowledge',
      },
    });
    const n = await db.node.create({
      data: { id: generateId(), memoryId: mlMem.id, loc: 'ml:leaf', name: 'ml' },
    });
    const nodeUrn = await T.Node.urn({ loc: n.loc, memoryId: mlMem.id }, {}, ctx(member.id));
    // v2 emission is flat, single-colon throughout:
    // hrn:node:<org>:agent-x:app-user:42:<loc>.
    expect(nodeUrn).toBe(`hrn:node:${orgA.urn}:agent-x:app-user:42:ml:leaf`);
    const src = await db.node.create({
      data: { id: generateId(), memoryId: mlMem.id, loc: 'ml:src', name: 's' },
    });
    const e = await db.edge.create({
      data: { id: generateId(), memoryId: mlMem.id, sourceId: src.id, targetId: n.id, loc: 'ml:src:next' },
    });
    const edgeUrn = await T.Edge.urn({ loc: e.loc, memoryId: mlMem.id }, {}, ctx(member.id));
    expect(edgeUrn).toBe(`hrn:edge:${orgA.urn}:agent-x:app-user:42:ml:src:next`);
  });
});

/**
 * #837 — `googleId` / `appleId` on `User`, behind the same #384 gate as
 * name/email. `mergeUsers` adopts a source provider id only where the target's
 * column is null, and the merge is irreversible with no dry-run — so an
 * operator must be able to read these before merging. `identityProvider` can
 * NOT stand in: it records which provider CREATED the row, and the linking
 * branch in resolveGoogleUser sets googleId while keeping the old value.
 */
describe('User.googleId / User.appleId — provider ids for merge triage (#837)', () => {
  const U = resolvers.User as any;
  let linked: { id: string };

  beforeEach(async () => {
    // A GITHUB-created row that later LINKED Google — the exact shape that
    // makes inferring the credential from identityProvider unsound.
    linked = await db.user.create({
      data: {
        id: generateId(), githubId: 47110, githubUsername: 'uni-linked', handle: 'uni-linked',
        identityProvider: 'GITHUB', googleId: 'google-sub-123', appleId: null,
      },
    });
    await db.orgMember.create({
      data: { id: generateId(), organizationId: orgA.id, userId: linked.id, role: 'READER' },
    });
  });

  it('a platform ADMIN reads both — the merge-triage path', async () => {
    const row = await db.user.findUniqueOrThrow({ where: { id: linked.id } });
    expect(await U.googleId(row, {}, ctx(admin.id, ['ADMIN']))).toBe('google-sub-123');
    // A null appleId is the answer that matters: it means an Apple identity
    // WOULD be adopted from the source by mergeUsers.
    expect(await U.appleId(row, {}, ctx(admin.id, ['ADMIN']))).toBeNull();
  });

  it('a platform ADMIN reads a non-null appleId when present', async () => {
    await db.user.update({ where: { id: linked.id }, data: { appleId: 'apple-sub-456' } });
    const row = await db.user.findUniqueOrThrow({ where: { id: linked.id } });
    expect(await U.appleId(row, {}, ctx(admin.id, ['ADMIN']))).toBe('apple-sub-456');
  });

  it('the user themselves reads their own', async () => {
    const row = await db.user.findUniqueOrThrow({ where: { id: linked.id } });
    expect(await U.googleId(row, {}, ctx(linked.id))).toBe('google-sub-123');
  });

  it('a co-member of one of their orgs reads it (same audience as name/email)', async () => {
    const row = await db.user.findUniqueOrThrow({ where: { id: linked.id } });
    expect(await U.googleId(row, {}, ctx(member.id))).toBe('google-sub-123');
  });

  it('a STRANGER gets null — not correlatable across services', async () => {
    const row = await db.user.findUniqueOrThrow({ where: { id: linked.id } });
    expect(await U.googleId(row, {}, ctx(stranger.id))).toBeNull();
    expect(await U.appleId(row, {}, ctx(stranger.id))).toBeNull();
  });

  it('an ANONYMOUS caller gets null', async () => {
    const row = await db.user.findUniqueOrThrow({ where: { id: linked.id } });
    expect(await U.googleId(row, {}, ctx())).toBeNull();
  });

  it('identityProvider does not imply the credential (the unsound workaround)', async () => {
    const row = await db.user.findUniqueOrThrow({ where: { id: linked.id } });
    expect(row.identityProvider).toBe('GITHUB');
    // ...yet a googleId is present. Inferring "no Google credential" from the
    // enum would be wrong exactly on the linked accounts triage is about.
    expect(await U.googleId(row, {}, ctx(admin.id, ['ADMIN']))).toBe('google-sub-123');
  });
});
