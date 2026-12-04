/**
 * Engine + access coverage for global search. Drives the real adapters against
 * a live test DB with hand-built principals (the unit-of-engine), plus a couple
 * of cases through the GraphQL resolver to pin the principal wiring
 * (getAccessibleMemoryIds + getMemberOrgIds) end-to-end.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { globalSearch } from './index.js';
import type { GlobalSearchHit, SearchEntityType, SearchPrincipal } from './types.js';

interface Fx {
  orgA: string;
  orgB: string;
  viewer: string;
  admin: string;
  memoryA: string;
  memoryB: string;
  memoryEnc: string;
  memoryC: string;
  nodeA: string;
  nodeC: string;
  agentA: string;
  agentB: string;
  agentDraft: string;
  appA: string;
  aiConfigA: string;
  aiConfigB: string;
  userNeedle: string;
}
let fx: Fx;

function viewerP(): SearchPrincipal {
  return {
    viewerUserId: fx.viewer,
    isPlatformAdmin: false,
    accessibleMemoryIds: [fx.memoryA, fx.memoryEnc, fx.memoryC],
    orgIds: [fx.orgA],
    viewerOrgIds: [fx.orgA],
  };
}
function adminP(): SearchPrincipal {
  return { viewerUserId: fx.admin, isPlatformAdmin: true, accessibleMemoryIds: null, orgIds: null, viewerOrgIds: [] };
}
function anonP(): SearchPrincipal {
  return { viewerUserId: null, isPlatformAdmin: false, accessibleMemoryIds: [], orgIds: [], viewerOrgIds: [] };
}

const byType = (hits: GlobalSearchHit[], t: SearchEntityType) => hits.filter((h) => h.entityType === t);
const ids = (hits: GlobalSearchHit[]) => new Set(hits.map((h) => h.id));

beforeEach(async () => {
  await cleanDb(db);

  const orgA = await db.organization.create({ data: { id: generateId(), name: 'Org A', urn: 'org-a' } });
  const orgB = await db.organization.create({ data: { id: generateId(), name: 'Org B', urn: 'org-b' } });
  const viewer = await db.user.create({ data: { githubId: 7001, githubUsername: 'gs-viewer', roles: [] } });
  const admin = await db.user.create({ data: { githubId: 7002, githubUsername: 'gs-admin', roles: ['ADMIN'] } });
  await db.orgMember.create({ data: { organizationId: orgA.id, userId: viewer.id, role: 'CONTRIBUTOR' } });

  const memoryA = await db.memory.create({
    data: { id: generateId(), organizationId: orgA.id, urn: 'org-a:alpha', name: 'Alpha Memory', description: 'the first memory', class: 'knowledge' },
  });
  const memoryB = await db.memory.create({
    data: { id: generateId(), organizationId: orgB.id, urn: 'org-b:beta', name: 'Beta Memory', description: 'the second memory', class: 'knowledge' },
  });
  const memoryEnc = await db.memory.create({
    data: { id: generateId(), organizationId: orgA.id, urn: 'org-a:vault', name: 'Vault Memory', class: 'knowledge', isEncrypted: true },
  });

  // Second accessible memory sharing nodeA's loc tail — exercises node-URN
  // precision (a full node-URN query must NOT false-match the same loc here).
  const memoryC = await db.memory.create({
    data: { id: generateId(), organizationId: orgA.id, urn: 'org-a:other', name: 'Other Memory', class: 'knowledge' },
  });

  const nodeA = await db.node.create({
    data: { id: generateId(), memoryId: memoryA.id, loc: 'guide:intro', name: 'Intro Guide', description: 'getting started', content: 'topsecret keyword body', tags: [] },
  });
  const nodeC = await db.node.create({
    data: { id: generateId(), memoryId: memoryC.id, loc: 'guide:intro', name: 'Other Intro', tags: [] },
  });
  await db.node.create({
    data: { id: generateId(), memoryId: memoryEnc.id, loc: 'sealed', name: 'Sealed Node', content: 'topsecret keyword body', tags: [] },
  });

  const agentA = await db.agent.create({
    data: { id: generateId(), organizationId: orgA.id, urn: 'org-a:juno', name: 'Juno Agent', description: 'an assistant agent', visibility: 'ORGANIZATION' },
  });
  const agentB = await db.agent.create({
    data: { id: generateId(), organizationId: orgB.id, urn: 'org-b:atlas', name: 'Atlas Agent', description: 'another agent', visibility: 'ORGANIZATION' },
  });
  // PERSONAL (creator-only draft) agent owned by viewer.
  const agentDraft = await db.agent.create({
    data: { id: generateId(), organizationId: orgA.id, urn: 'org-a:draft', name: 'Draft Agent', visibility: 'PERSONAL', createdBy: viewer.id },
  });

  const appA = await db.app.create({ data: { id: generateId(), organizationId: orgA.id, urn: 'org-a:portal', name: 'Portal App' } });
  // Uninstalled history row — must be excluded.
  await db.app.create({
    data: { id: generateId(), organizationId: orgA.id, urn: 'org-a:portal', name: 'Portal Legacy', uninstalledAt: new Date() },
  });

  const aiConfigA = await db.aiServiceConfig.create({
    data: { id: generateId(), name: 'default', organizationId: orgA.id, provider: 'anthropic', model: 'claude-x' },
  });
  const aiConfigB = await db.aiServiceConfig.create({
    data: { id: generateId(), name: 'frontier', organizationId: orgB.id, provider: 'anthropic', model: 'claude-x' },
  });

  const userNeedle = await db.user.create({
    data: { githubId: 7003, githubUsername: 'gh-needle', handle: 'needle', name: 'Search Needle' },
  });

  fx = {
    orgA: orgA.id, orgB: orgB.id, viewer: viewer.id, admin: admin.id,
    memoryA: memoryA.id, memoryB: memoryB.id, memoryEnc: memoryEnc.id, memoryC: memoryC.id,
    nodeA: nodeA.id, nodeC: nodeC.id,
    agentA: agentA.id, agentB: agentB.id, agentDraft: agentDraft.id, appA: appA.id,
    aiConfigA: aiConfigA.id, aiConfigB: aiConfigB.id, userNeedle: userNeedle.id,
  };
});

describe('globalSearch — smart-sniff', () => {
  it('free-text matches by name', async () => {
    const { hits } = await globalSearch(db, { query: 'Alpha' }, viewerP());
    expect(ids(byType(hits, 'memory'))).toContain(fx.memoryA);
    expect(byType(hits, 'memory')[0].matchedField).toBe('name');
  });

  it('PK-shaped input does an exact id lookup (and respects access)', async () => {
    const accessible = await globalSearch(db, { query: fx.memoryA }, viewerP());
    expect(byType(accessible.hits, 'memory').map((h) => h.id)).toEqual([fx.memoryA]);
    expect(byType(accessible.hits, 'memory')[0].matchedField).toBe('pk');

    const denied = await globalSearch(db, { query: fx.memoryB }, viewerP());
    expect(byType(denied.hits, 'memory')).toHaveLength(0);

    const asAdmin = await globalSearch(db, { query: fx.memoryB }, adminP());
    expect(ids(byType(asAdmin.hits, 'memory'))).toContain(fx.memoryB);
  });

  it('URN-shaped input matches URNs, separator-agnostically', async () => {
    const legacy = await globalSearch(db, { query: 'org-a:alpha' }, viewerP());
    expect(ids(byType(legacy.hits, 'memory'))).toContain(fx.memoryA);
    expect(byType(legacy.hits, 'memory')[0].matchedField).toBe('urn');

    const canonical = await globalSearch(db, { query: 'org-a::alpha' }, viewerP());
    expect(ids(byType(canonical.hits, 'memory'))).toContain(fx.memoryA);
  });

  it('node-URN search is anchored on the full URN, not just the loc', async () => {
    // nodeA (org-a:alpha) and nodeC (org-a:other) share loc "guide:intro".
    // A full node-URN query must hit only the one in the named memory.
    const { hits } = await globalSearch(db, { query: 'org-a:alpha:guide:intro' }, viewerP());
    expect(ids(byType(hits, 'node'))).toEqual(new Set([fx.nodeA]));
  });

  it('matches substrings across the memory/loc boundary (#1586)', async () => {
    // The memory atom is part of the match: nodeC has the same loc in "other".
    // Also exercise partial atoms, schemes, case and normalized separators.
    for (const query of [
      'alpha:guide:intro', 'ALPHA::GUIDE:INTRO',
      'hrn:node:alpha:guide:intro', 'urn:node:alpha::guide::intro',
      'pha:gui', 'alpha:', ':guide', 'org-a:alpha',
    ]) {
      const result = await globalSearch(db, { query, entityTypes: ['node'] }, viewerP());
      const expected = query === ':guide' ? [fx.nodeA, fx.nodeC] : [fx.nodeA];
      expect(ids(result.hits), query).toEqual(new Set(expected));
      expect(result.hits.every((hit) => hit.matchedField === 'urn')).toBe(true);
    }
    // A partial URN remains scoped even if an inaccessible memory matches it.
    await db.memory.update({ where: { id: fx.memoryB }, data: { urn: 'org-b:alpha' } });
    const hidden = await db.node.create({ data: {
      id: generateId(), memoryId: fx.memoryB, loc: 'guide:intro', name: 'Hidden', tags: [],
    } });
    const params = { query: 'alpha:guide:intro', entityTypes: ['node'] as SearchEntityType[] };
    expect(ids((await globalSearch(db, params, viewerP())).hits)).toEqual(new Set([fx.nodeA]));
    expect(ids((await globalSearch(db, params, anonP())).hits)).toEqual(new Set());
    expect(ids((await globalSearch(db, params, { ...viewerP(), orgScopeId: fx.orgB })).hits)).toEqual(new Set());
    expect(ids((await globalSearch(db, params, { ...adminP(), orgScopeId: fx.orgA })).hits)).toEqual(new Set([fx.nodeA]));
    expect(ids((await globalSearch(db, params, adminP())).hits)).toEqual(new Set([fx.nodeA, hidden.id]));
    // Explicit fields still override sniffing.
    expect((await globalSearch(db, { ...params, fields: ['name'] }, viewerP())).hits).toEqual([]);
  });

  it('normalizes stored memory separators for partial node URNs (#1586)', async () => {
    await db.memory.update({ where: { id: fx.memoryA }, data: { urn: 'org-a::alpha' } });
    for (const query of ['alpha:guide:intro', 'org-a:alpha:gui', 'org-a::alpha::guide::intro']) {
      expect(ids((await globalSearch(db, { query, entityTypes: ['node'] }, viewerP())).hits), query)
        .toEqual(new Set([fx.nodeA]));
    }
  });

  it('does not starve a name match with memory-only URN candidates (#1586 cap)', async () => {
    const memory = await db.memory.create({ data: {
      organizationId: fx.orgA, urn: 'org-a:capneedle-kb', name: 'Cap fixture', class: 'knowledge',
    } });
    await db.node.createMany({ data: Array.from({ length: 250 }, (_, i) => ({
      id: generateId(), memoryId: memory.id, loc: `plain:${i}`, name: `Plain ${i}`,
    })) });
    await db.node.updateMany({ where: { memoryId: memory.id, loc: 'plain:0' }, data: { name: 'Capneedle context' } });
    const target = await db.node.create({ data: {
      id: generateId(), memoryId: fx.memoryA, loc: 'cap-target', name: 'Capneedle',
    } });
    const principal = { ...viewerP(), accessibleMemoryIds: [...viewerP().accessibleMemoryIds!, memory.id] };
    const params = { query: 'capneedle', entityTypes: ['node'] as SearchEntityType[], limit: 200 };
    const result = await globalSearch(db, params, principal);
    expect(ids(result.hits)).toContain(target.id);
    expect(result.hits[0].id).toBe(target.id);
    expect(result.hits[0].matchedField).toBe('name');
    expect(result.total).toBeLessThanOrEqual(200);
    expect(ids(result.hits).size).toBe(result.hits.length);
    // Plain words still match memory URNs when urn is explicitly requested.
    // Restricting that branch to colon queries would violate the match set.
    const onlyUrn = await globalSearch(db, { ...params, fields: ['urn'] }, principal);
    expect(onlyUrn.hits).toHaveLength(200);
    expect(onlyUrn.hits.every(hit => hit.memoryId === memory.id)).toBe(true);
    const onlyName = await globalSearch(db, { ...params, fields: ['name'] }, principal);
    expect(ids(onlyName.hits)).toContain(target.id);
    expect(onlyName.hits).toHaveLength(2);
  });

  it('keeps memory-only candidates scoped and excludes comments (#1586 fallbackscope)', async () => {
    await db.memory.update({ where: { id: fx.memoryB }, data: { urn: 'org-b:capsecret' } });
    const hidden = await db.node.create({ data: {
      memoryId: fx.memoryB, loc: 'plain', name: 'Plain',
    } });
    const params = { query: 'capsecret', entityTypes: ['node'] as SearchEntityType[] };
    for (const p of [viewerP(), anonP(), { ...adminP(), orgScopeId: fx.orgA }]) {
      expect((await globalSearch(db, { ...params, fields: ['urn'] }, p)).hits).toEqual([]);
    }
    expect(ids((await globalSearch(db, { ...params, fields: ['urn'] }, adminP())).hits)).toEqual(new Set([hidden.id]));
    await resolvers.Mutation.createComment({}, { targetRef: fx.nodeA, body: 'A comment' }, {
      db, userId: fx.viewer, roles: [],
    } as Context);
    const visible = await globalSearch(db, { query: 'org-a:alpha', fields: ['urn'], entityTypes: ['node'] }, viewerP());
    expect(ids(visible.hits)).toEqual(new Set([fx.nodeA]));
  });

  it.each(['memory-tail', 'loc-head'])('keeps %s boundary precision before the cap (#1586 boundarycap)', async arm => {
    // Insert the real target AFTER 250 contains-only decoys: final scoring
    // cannot rescue it if a loosened SQL predicate fills the candidate cap.
    await db.node.delete({ where: { id: fx.nodeA } });
    const decoyMemory = arm === 'memory-tail'
      ? await db.memory.create({ data: { organizationId: fx.orgA, urn: 'org-a:alpha-suffix', name: 'Decoy', class: 'knowledge' } })
      : { id: fx.memoryA };
    await db.node.createMany({ data: Array.from({ length: 250 }, (_, i) => ({
      id: generateId(), memoryId: decoyMemory.id,
      loc: arm === 'memory-tail' ? `guide:${i}` : `wrong:guide:${i}`, name: `Decoy ${i}`,
    })) });
    const target = await db.node.create({ data: { memoryId: fx.memoryA, loc: 'guide:intro', name: 'Target' } });
    const principal = { ...viewerP(), accessibleMemoryIds: [...viewerP().accessibleMemoryIds!, decoyMemory.id] };
    const result = await globalSearch(db, { query: 'alpha:guide', entityTypes: ['node'] }, principal);
    expect(ids(result.hits)).toEqual(new Set([target.id]));
  });

  it.each(['alpha:', ':guide'])('reserves direct loc matches before one-sided %s matches (#1586 onesidedcap)', async query => {
    await db.node.delete({ where: { id: fx.nodeA } });
    await db.node.createMany({ data: Array.from({ length: 250 }, (_, i) => ({
      id: generateId(), memoryId: fx.memoryA,
      loc: query === 'alpha:' ? `plain:${i}` : `guide:${i}`, name: `Decoy ${i}`,
    })) });
    const target = await db.node.create({ data: {
      memoryId: fx.memoryC, loc: query === 'alpha:' ? 'alpha:target' : 'x:guide:target', name: 'AAA target',
    } });
    const result = await globalSearch(db, { query, entityTypes: ['node'], limit: 200 }, viewerP());
    expect(ids(result.hits)).toContain(target.id);
    expect(result.total).toBeLessThanOrEqual(200);
    // The broad arm still contributes valid matches after reserving direct matches.
    expect(result.hits.some(hit => hit.memoryId === fx.memoryA)).toBe(true);
  });

  it('keeps colon-only URN matches within the same access scope (#1586 colon)', async () => {
    const expected = await db.node.findMany({ where: { memoryId: { in: viewerP().accessibleMemoryIds! }, deletedAt: null, nodeType: { not: 'comment' } }, select: { id: true } });
    for (const query of [':', '::']) {
      const result = await globalSearch(db, { query, entityTypes: ['node'] }, viewerP());
      expect(ids(result.hits)).toEqual(new Set(expected.map(row => row.id)));
    }
  });

  it('bare-loc search finds its node even amid many same-tail locs (#301)', async () => {
    // Regression: the loc predicate once fell back to the query's LAST atom
    // ("01"), which matches a huge fraction of a spec corpus. With take: 100
    // and no ORDER BY, that flooded the candidate set and crowded the real
    // exact match out before scoring, so the search returned nothing.
    for (let i = 0; i < 200; i++) {
      await db.node.create({
        data: { id: generateId(), memoryId: fx.memoryA, loc: `cor:api:${100 + i}:01`, name: `decoy ${i}`, tags: [] },
      });
    }
    const target = await db.node.create({
      data: { id: generateId(), memoryId: fx.memoryA, loc: 'cor:brd:010:01', name: 'BRD 10', tags: [] },
    });
    const { hits } = await globalSearch(db, { query: 'cor:brd:010:01' }, viewerP());
    const nodeHits = byType(hits, 'node');
    expect(ids(nodeHits)).toContain(target.id);
    expect(nodeHits[0].matchedField).toBe('urn');
  });

  it('partial-loc search finds its node even amid many same-tail locs (#301)', async () => {
    // A partial loc like `brd:010:01` (a substring of the stored loc, with the
    // leading atom dropped) must still hit. locSuffix mis-strips it to `01`;
    // that fallback is matched with startsWith, so it can't re-flood the cap the
    // way a `contains '01'` substring would.
    await Promise.all(
      Array.from({ length: 200 }, (_, i) =>
        db.node.create({
          data: { id: generateId(), memoryId: fx.memoryA, loc: `cor:api:${100 + i}:01`, name: `decoy ${i}`, tags: [] },
        }),
      ),
    );
    const target = await db.node.create({
      data: { id: generateId(), memoryId: fx.memoryA, loc: 'cor:brd:010:01', name: 'BRD 10', tags: [] },
    });
    for (const query of ['brd:010:01', '010:01', 'cor:brd']) {
      const { hits } = await globalSearch(db, { query }, viewerP());
      expect(ids(byType(hits, 'node'))).toContain(target.id);
    }
  });

  it('full node-URN query finds its node across canonical, legacy, and mixed separators', async () => {
    // memoryA.urn is "org-a:alpha"; the node loc is the colon-path below. The
    // loc-suffix recovery must strip the org + memory atoms regardless of which
    // separator style the caller pastes (mixed `::`/`:` included).
    const target = await db.node.create({
      data: { id: generateId(), memoryId: fx.memoryA, loc: 'cor:brd:010:02', name: 'BRD 10.2', tags: [] },
    });
    for (const query of [
      'org-a::alpha::cor:brd:010:02', // canonical hierarchy, colon loc leaf
      'org-a:alpha:cor:brd:010:02', // legacy single-colon throughout
      'org-a::alpha:cor:brd:010:02', // mixed: canonical prefix, colon loc
    ]) {
      const { hits } = await globalSearch(db, { query }, viewerP());
      expect(ids(byType(hits, 'node'))).toContain(target.id);
    }
  });
});

describe('globalSearch — user URN (#325)', () => {
  it('matches a user by hrn:user:<handle> on the urn field', async () => {
    const { hits } = await globalSearch(db, { query: 'hrn:user:needle' }, viewerP());
    const userHits = byType(hits, 'user');
    expect(ids(userHits)).toContain(fx.userNeedle);
    const hit = userHits.find((h) => h.id === fx.userNeedle)!;
    expect(hit.matchedField).toBe('urn');
    expect(hit.urn).toBe('hrn:user:needle');
  });

  it('populates the urn on a name-matched user hit too', async () => {
    const { hits } = await globalSearch(db, { query: 'Needle' }, viewerP());
    const hit = byType(hits, 'user').find((h) => h.id === fx.userNeedle)!;
    expect(hit.urn).toBe('hrn:user:needle');
  });
});

describe('globalSearch — access scope', () => {
  it('org-rooted entities are scoped to the caller orgs', async () => {
    // viewer (orgA member): the org-visible Juno + their own PERSONAL draft.
    const v = await globalSearch(db, { query: 'Agent' }, viewerP());
    expect(ids(byType(v.hits, 'agent'))).toEqual(new Set([fx.agentA, fx.agentDraft]));

    // admin: all orgs' non-PERSONAL agents; the other user's draft stays hidden.
    const a = await globalSearch(db, { query: 'Agent' }, adminP());
    expect(ids(byType(a.hits, 'agent'))).toEqual(new Set([fx.agentA, fx.agentB]));
  });

  it('excludes uninstalled apps', async () => {
    const { hits } = await globalSearch(db, { query: 'Portal' }, viewerP());
    expect(ids(byType(hits, 'app'))).toEqual(new Set([fx.appA]));
  });

  it("excludes other users' PERSONAL draft agents — even from admins", async () => {
    // Owner (viewer) sees their own PERSONAL draft.
    expect(ids(byType((await globalSearch(db, { query: 'Draft' }, viewerP())).hits, 'agent'))).toContain(fx.agentDraft);
    // Admin must NOT see it (mirrors Organization.agents — carve-out by viewer, not role).
    expect(byType((await globalSearch(db, { query: 'Draft' }, adminP())).hits, 'agent')).toHaveLength(0);
  });

  it('AiServiceConfig is scoped to owner org', async () => {
    expect(byType((await globalSearch(db, { query: 'frontier' }, viewerP())).hits, 'aiServiceConfig')).toHaveLength(0);
    // #3917: the id read is org-ADMIN-only, so a CONTRIBUTOR member no longer finds it; an org ADMIN does.
    expect(byType((await globalSearch(db, { query: 'default' }, viewerP())).hits, 'aiServiceConfig')).toHaveLength(0);
    const orgAdminUser = await db.user.create({ data: { githubId: 7004, githubUsername: 'gs-orgadmin', roles: [] } });
    await db.orgMember.create({ data: { organizationId: fx.orgA, userId: orgAdminUser.id, role: 'ADMIN' } });
    const orgAdminP: SearchPrincipal = { ...viewerP(), viewerUserId: orgAdminUser.id };
    expect(ids(byType((await globalSearch(db, { query: 'default' }, orgAdminP)).hits, 'aiServiceConfig'))).toContain(fx.aiConfigA);
    expect(ids(byType((await globalSearch(db, { query: 'frontier' }, adminP())).hits, 'aiServiceConfig'))).toContain(fx.aiConfigB);
  });

  it('users are searchable by an authenticated viewer only', async () => {
    expect(ids(byType((await globalSearch(db, { query: 'Needle' }, viewerP())).hits, 'user'))).toContain(fx.userNeedle);
    expect(byType((await globalSearch(db, { query: 'Needle' }, anonP())).hits, 'user')).toHaveLength(0);
  });

  it('an admin finds a personal memory and its nodes when userId makes them the strict owner (#1217)', async () => {
    const memory = await db.memory.create({
      data: {
        id: generateId(),
        class: 'personal',
        name: 'Divergent Strict Memory',
        urn: `gs-viewer:divergent-${generateId()}`,
        ownerUserId: fx.viewer,
        userId: fx.admin,
      },
    });
    const node = await db.node.create({
      data: {
        id: generateId(),
        memoryId: memory.id,
        loc: 'strict-owner-node',
        name: 'Divergent Strict Node',
        tags: [],
      },
    });

    const memoryHits = await globalSearch(
      db,
      { query: 'Divergent Strict Memory', entityTypes: ['memory'] },
      adminP(),
    );
    const nodeHits = await globalSearch(
      db,
      { query: 'Divergent Strict Node', entityTypes: ['node'] },
      adminP(),
    );

    expect(ids(byType(memoryHits.hits, 'memory'))).toContain(memory.id);
    expect(ids(byType(nodeHits.hits, 'node'))).toContain(node.id);
  });
});

describe('globalSearch — fields + entityTypes', () => {
  it('entityTypes restricts the kinds searched', async () => {
    const { hits } = await globalSearch(db, { query: 'Juno', entityTypes: ['memory'] }, viewerP());
    expect(byType(hits, 'agent')).toHaveLength(0);
  });

  it('explicit fields override the sniff', async () => {
    const byDesc = await globalSearch(db, { query: 'first', fields: ['description'] }, viewerP());
    expect(ids(byType(byDesc.hits, 'memory'))).toContain(fx.memoryA);

    const byName = await globalSearch(db, { query: 'first', fields: ['name'] }, viewerP());
    expect(byType(byName.hits, 'memory')).toHaveLength(0);
  });

  it('content search hits plaintext nodes, skips encrypted with a degraded note', async () => {
    const { hits, degraded } = await globalSearch(db, { query: 'topsecret', fields: ['content'] }, viewerP());
    const nodeHits = byType(hits, 'node');
    expect(ids(nodeHits)).toEqual(new Set([fx.nodeA]));
    expect(nodeHits[0].matchedField).toBe('content');
    expect(degraded.join(' ')).toMatch(/encrypted/i);
  });
});

describe('globalSearch — pagination (issue #465)', () => {
  // Admin sees every memory; 'Memory' matches all four memory names and no
  // other entity, giving a clean, fully-ranked set to page over.
  const allP = (): SearchPrincipal => ({
    viewerUserId: fx.admin, isPlatformAdmin: true, accessibleMemoryIds: null, orgIds: null, viewerOrgIds: [],
  });

  it('returns a bounded total and slices the ranked list by offset/limit', async () => {
    const full = await globalSearch(db, { query: 'Memory', entityTypes: ['memory'] }, allP());
    expect(full.total).toBe(4);
    expect(full.hits).toHaveLength(4);

    const page1 = await globalSearch(db, { query: 'Memory', entityTypes: ['memory'], limit: 2, offset: 0 }, allP());
    const page2 = await globalSearch(db, { query: 'Memory', entityTypes: ['memory'], limit: 2, offset: 2 }, allP());
    expect([page1.total, page2.total]).toEqual([4, 4]);
    expect(page1.hits).toHaveLength(2);
    expect(page2.hits).toHaveLength(2);
    // Stable ordering: the two pages are disjoint and together cover the set.
    const combined = new Set([...page1.hits, ...page2.hits].map((h) => h.id));
    expect(combined).toEqual(new Set(full.hits.map((h) => h.id)));
  });

  it('offset past the end yields an empty page but the real total', async () => {
    const r = await globalSearch(db, { query: 'Memory', entityTypes: ['memory'], offset: 999 }, allP());
    expect(r.hits).toHaveLength(0);
    expect(r.total).toBe(4);
  });

  it('pages stably when hits share score+name+type (unique-id tiebreak)', async () => {
    // Two memories with the SAME name → equal score, name, and entityType. Only
    // the final id tiebreak makes the order total, so offset paging can't drop
    // or duplicate a row across separate requests.
    const m1 = await db.memory.create({
      data: { id: generateId(), organizationId: fx.orgA, urn: `org-a:dup1-${generateId()}`, name: 'Duplicate Name', class: 'knowledge' },
    });
    const m2 = await db.memory.create({
      data: { id: generateId(), organizationId: fx.orgA, urn: `org-a:dup2-${generateId()}`, name: 'Duplicate Name', class: 'knowledge' },
    });
    const args = { query: 'Duplicate Name', entityTypes: ['memory'] as SearchEntityType[] };
    const p1 = await globalSearch(db, { ...args, limit: 1, offset: 0 }, allP());
    const p2 = await globalSearch(db, { ...args, limit: 1, offset: 1 }, allP());
    // Disjoint pages that together cover both — no dup, no skip.
    expect(new Set([...p1.hits, ...p2.hits].map((h) => h.id))).toEqual(new Set([m1.id, m2.id]));
    // Deterministic across repeated calls (id order is stable).
    const p1again = await globalSearch(db, { ...args, limit: 1, offset: 0 }, allP());
    expect(p1again.hits[0].id).toBe(p1.hits[0].id);
  });
});

describe('globalSearch — org scope (issue #463)', () => {
  it('orgScopeId confines memory hits to that org', async () => {
    const scoped: SearchPrincipal = {
      viewerUserId: fx.admin, isPlatformAdmin: true, accessibleMemoryIds: null, orgIds: [fx.orgA], viewerOrgIds: [], orgScopeId: fx.orgA,
    };
    const memIds = ids(byType((await globalSearch(db, { query: 'Memory', entityTypes: ['memory'] }, scoped)).hits, 'memory'));
    expect(memIds).toContain(fx.memoryA);
    expect(memIds).not.toContain(fx.memoryB); // orgB memory excluded
  });

  it('orgScopeId can only narrow — it never widens beyond the accessible set', async () => {
    // Viewer can read only orgA memories; scoping to orgB (AND-ed) yields nothing.
    const scoped: SearchPrincipal = { ...viewerP(), orgIds: [fx.orgB], orgScopeId: fx.orgB };
    expect(byType((await globalSearch(db, { query: 'Memory', entityTypes: ['memory'] }, scoped)).hits, 'memory')).toHaveLength(0);
  });
});

describe('globalSearch — an admin finds every matching org (spec 048)', () => {
  it('surfaces all matching orgs to an admin (isVisible dropped — no hidden orgs)', async () => {
    const one = await db.organization.create({
      data: { id: generateId(), name: 'Zephyr One', urn: `zephyr-one-${generateId()}` },
    });
    const two = await db.organization.create({
      data: { id: generateId(), name: 'Zephyr Two', urn: `zephyr-two-${generateId()}` },
    });
    // Every org is listable now, so a platform admin's search returns them all.
    const asAdmin = ids(byType((await globalSearch(db, { query: 'Zephyr' }, adminP())).hits, 'organization'));
    expect(asAdmin).toContain(one.id);
    expect(asAdmin).toContain(two.id);
  });
});

describe('globalSearch — GraphQL resolver wiring', () => {
  const ctxFor = (userId: string, admin = false): Context => ({ db, userId, roles: admin ? ['ADMIN'] : [] });

  it('finds a partial node URN through the portal resolver without widening scope (#1586 resolver)', async () => {
    const params = { query: 'alpha:guide:intro', entityTypes: ['node'] as SearchEntityType[] };
    const found = await resolvers.Query.globalSearch({}, params, ctxFor(fx.viewer));
    expect(ids(found.hits)).toEqual(new Set([fx.nodeA]));
    expect(found.total).toBe(1);
    const scopedOut = await resolvers.Query.globalSearch({}, { ...params, orgRef: fx.orgB }, ctxFor(fx.viewer));
    expect(scopedOut.hits).toEqual([]);
    expect(scopedOut.total).toBe(0);
  });

  it('scopes via the real ctx gates', async () => {
    const r = await resolvers.Query.globalSearch({}, { query: 'Alpha' }, ctxFor(fx.viewer));
    expect(r.hits.some((h) => h.id === fx.memoryA)).toBe(true);

    const denied = await resolvers.Query.globalSearch({}, { query: 'Beta' }, ctxFor(fx.viewer));
    expect(denied.hits.some((h) => h.entityType === 'memory')).toBe(false);

    const asAdmin = await resolvers.Query.globalSearch({}, { query: 'Beta' }, ctxFor(fx.admin, true));
    expect(asAdmin.hits.some((h) => h.id === fx.memoryB)).toBe(true);
  });

  it('orgId narrows a member to that org (accepts id or URN)', async () => {
    const byId = await resolvers.Query.globalSearch({}, { query: 'Alpha', orgRef: fx.orgA }, ctxFor(fx.viewer));
    expect(byId.hits.some((h) => h.id === fx.memoryA)).toBe(true);

    const byUrn = await resolvers.Query.globalSearch({}, { query: 'Alpha', orgRef: 'org-a' }, ctxFor(fx.viewer));
    expect(byUrn.hits.some((h) => h.id === fx.memoryA)).toBe(true);
  });

  it('orgId the caller is not a member of returns an empty page (no disclosure)', async () => {
    const r = await resolvers.Query.globalSearch({}, { query: 'Beta', orgRef: fx.orgB }, ctxFor(fx.viewer));
    expect(r.hits).toHaveLength(0);
    expect(r.total).toBe(0);
  });

  it('is membership-gated even for a platform admin (no admin bypass)', async () => {
    // fx.admin is a member of no org → scoping to orgB is empty despite the
    // platform role (uniform member-only).
    const denied = await resolvers.Query.globalSearch({}, { query: 'Beta', orgRef: fx.orgB }, ctxFor(fx.admin, true));
    expect(denied.hits).toHaveLength(0);
    expect(denied.total).toBe(0);

    // Once that admin joins orgB, the same scope resolves.
    await db.orgMember.create({ data: { organizationId: fx.orgB, userId: fx.admin, role: 'READER' } });
    const scoped = await resolvers.Query.globalSearch({}, { query: 'Beta', orgRef: fx.orgB }, ctxFor(fx.admin, true));
    expect(scoped.hits.some((h) => h.id === fx.memoryB)).toBe(true);
  });
});
