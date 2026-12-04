/**
 * #781 — Edge.source / Edge.target endpoint gate.
 *
 * `edge`/`edges` authorize a read on the denormalized `Edge.memoryId`, and
 * `Node.incomingEdges` reaches edges whose memoryId the caller never authorized.
 * The endpoint resolvers used to load the endpoint node by FK with NO re-check,
 * so a cross-memory edge (source in memory A, target in memory B) let a caller
 * who can read only one side resolve the far node — a cross-tenant leak. The
 * resolvers now return null for an endpoint whose memory the caller can't read,
 * routed through the shared getAccessibleMemoryIds gate.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbNode } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const E = resolvers.Edge as any;

let orgA: { id: string; urn: string };
let orgB: { id: string; urn: string };
let member: { id: string }; // member of orgA only
let admin: { id: string };  // platform ADMIN
let memA: { id: string };   // orgA knowledge memory — member can read
let memB: { id: string };   // orgB knowledge memory — member CANNOT read
let nodeA: { id: string; loc: string };
let nodeB: { id: string; loc: string };

const ctx = (userId?: string, roles: Context['roles'] = ['READER']): Context =>
  ({ db, userId, roles });

beforeEach(async () => {
  await cleanDb(db);
  orgA = await db.organization.create({ data: { id: generateId(), name: 'egA', urn: `egA-${Date.now()}` } });
  orgB = await db.organization.create({ data: { id: generateId(), name: 'egB', urn: `egB-${Date.now()}` } });
  member = await db.user.create({ data: { id: generateId(), githubId: 90101, githubUsername: 'eg-member' } });
  admin = await db.user.create({ data: { id: generateId(), githubId: 90102, githubUsername: 'eg-admin', roles: ['ADMIN'] } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgA.id, userId: member.id, role: 'READER' } });

  memA = await db.memory.create({
    data: { id: generateId(), organizationId: orgA.id, urn: `${orgA.urn}:a`, name: 'a', class: 'knowledge', visibility: 'ORGANIZATION' },
  });
  memB = await db.memory.create({
    data: { id: generateId(), organizationId: orgB.id, urn: `${orgB.urn}:b`, name: 'b', class: 'knowledge', visibility: 'ORGANIZATION' },
  });
  nodeA = await createDbNode(db, { loc: 'na', memoryId: memA.id });
  nodeB = await createDbNode(db, { loc: 'nb', memoryId: memB.id });
});

// A cross-memory edge row: source in memA, target in memB (edge.memoryId = memA,
// the source side). Both the not-preloaded (lazy-load) and preloaded shapes.
const crossEdge = () => ({
  id: generateId(),
  memoryId: memA.id,
  sourceId: nodeA.id,
  targetId: nodeB.id,
  name: 'rel',
});

describe('Edge.source / Edge.target cross-memory gate (#781)', () => {
  it('returns the readable endpoint and NULLs the unreadable one (lazy load)', async () => {
    const e = crossEdge();
    // member can read memA (source) but not memB (target).
    expect((await E.source(e, {}, ctx(member.id)))?.id).toBe(nodeA.id);
    expect(await E.target(e, {}, ctx(member.id))).toBeNull();
  });

  it('gates a PRELOADED endpoint too (not just the lazy path)', async () => {
    const full = { ...crossEdge(), source: { ...nodeA, memoryId: memA.id }, target: { ...nodeB, memoryId: memB.id } };
    expect((await E.source(full, {}, ctx(member.id)))?.id).toBe(nodeA.id);
    expect(await E.target(full, {}, ctx(member.id))).toBeNull();
  });

  it('gates the SOURCE side of an incoming cross-memory edge (source in the unreadable memory)', async () => {
    // Edge from memB → memA (e.g. reached via nodeA's incomingEdges). edge.memoryId
    // is the source side (memB), which the member never authorized.
    const incoming = { id: generateId(), memoryId: memB.id, sourceId: nodeB.id, targetId: nodeA.id, name: 'rel' };
    expect(await E.source(incoming, {}, ctx(member.id))).toBeNull(); // memB source hidden
    expect((await E.target(incoming, {}, ctx(member.id)))?.id).toBe(nodeA.id); // memA target visible
  });

  it('returns BOTH endpoints for a same-memory edge (the common case is unaffected)', async () => {
    const nodeA2 = await createDbNode(db, { loc: 'na2', memoryId: memA.id });
    const sameMem = { id: generateId(), memoryId: memA.id, sourceId: nodeA.id, targetId: nodeA2.id, name: 'rel' };
    expect((await E.source(sameMem, {}, ctx(member.id)))?.id).toBe(nodeA.id);
    expect((await E.target(sameMem, {}, ctx(member.id)))?.id).toBe(nodeA2.id);
  });

  it('a platform admin resolves both endpoints across memories', async () => {
    const e = crossEdge();
    expect((await E.source(e, {}, ctx(admin.id, ['ADMIN'])))?.id).toBe(nodeA.id);
    expect((await E.target(e, {}, ctx(admin.id, ['ADMIN'])))?.id).toBe(nodeB.id);
  });

  it('resolves endpoints of a same-memory SYSTEM edge via the fast path (#781 review P2)', async () => {
    // getAccessibleMemoryIds omits app/system-class org memories (reachable via
    // appNodes' broader auth), so a per-endpoint node-content check would null
    // them. The same-memory fast path (edge + both endpoints share one memory)
    // returns them without a per-endpoint check — no over-restriction.
    const sysMem = await db.memory.create({
      data: { id: generateId(), organizationId: orgA.id, urn: `${orgA.urn}:sys`, name: 'sys', class: 'system', visibility: null },
    });
    const s1 = await createDbNode(db, { loc: 's1', memoryId: sysMem.id });
    const s2 = await createDbNode(db, { loc: 's2', memoryId: sysMem.id });
    const e = { id: generateId(), memoryId: sysMem.id, sourceId: s1.id, targetId: s2.id, name: 'rel' };
    expect((await E.source(e, {}, ctx(member.id)))?.id).toBe(s1.id);
    expect((await E.target(e, {}, ctx(member.id)))?.id).toBe(s2.id);
  });

  it('does NOT apply the fast path when Edge.memoryId is STALE vs the endpoints (#781 review P1)', async () => {
    // A cross-memory node move can leave an A→B edge's memoryId at A while both
    // endpoints now live in B. Edge/edges still authorize it as memory A, so a
    // caller who can read only A must NOT get the B nodes via the same-memory
    // shortcut. Both endpoints are in memB (unreadable) but edge.memoryId = memA.
    const b1 = await createDbNode(db, { loc: 'b1', memoryId: memB.id });
    const b2 = await createDbNode(db, { loc: 'b2', memoryId: memB.id });
    const staleEdge = { id: generateId(), memoryId: memA.id, sourceId: b1.id, targetId: b2.id, name: 'rel' };
    expect(await E.source(staleEdge, {}, ctx(member.id))).toBeNull(); // memB, gated
    expect(await E.target(staleEdge, {}, ctx(member.id))).toBeNull();
  });

  it('a caller who can read NEITHER memory gets null for both', async () => {
    const stranger = await db.user.create({ data: { id: generateId(), githubId: 90103, githubUsername: 'eg-stranger' } });
    const e = crossEdge();
    expect(await E.source(e, {}, ctx(stranger.id))).toBeNull();
    expect(await E.target(e, {}, ctx(stranger.id))).toBeNull();
  });
});

/**
 * #755 — the WRITE half of the same story. `createNode`/`updateNode` resolve
 * inline `edges: [{ targetId }]` through `resolveNodeRef` with no gate on the
 * resolved target's memory, while the standalone `createEdge` requires write on
 * the source and read on the target ("Without this any CONTRIBUTOR could write
 * an edge into a memory they can't touch").
 *
 * Left open, that plants an edge pointing at a node the caller can't read;
 * paired with endpoint hydration it was a cross-tenant read primitive. The
 * #781 gate above blocks the read-back, but the write must be refused too —
 * defense in depth, and the edge row itself is a disclosure (it names a
 * foreign node id) plus a write-integrity violation.
 */
describe('createNode/updateNode inline edge targets — cross-memory gate (#755)', () => {
  let contributor: { id: string }; // CONTRIBUTOR in orgA: can write memA, cannot read memB

  const asContributor = (): Context => ({ db, userId: contributor.id, roles: ['CONTRIBUTOR'] });

  beforeEach(async () => {
    contributor = await db.user.create({
      data: { id: generateId(), githubId: 90103, githubUsername: 'eg-contrib', roles: ['CONTRIBUTOR'] },
    });
    await db.orgMember.create({
      data: { id: generateId(), organizationId: orgA.id, userId: contributor.id, role: 'CONTRIBUTOR' },
    });
  });

  it('createNode refuses an inline edge into a memory the caller cannot read', async () => {
    await expect(
      resolvers.Mutation.createNode(
        {},
        { input: { memoryRef: memA.id, loc: 'exfil', name: 'exfil', edges: [{ targetRef: nodeB.id, name: 'rel' }] } as never },
        asContributor(),
      ),
    ).rejects.toThrow(/Edge target not found/);
    // Nothing was written — neither the node nor a dangling edge.
    expect(await db.node.count({ where: { loc: 'exfil', memoryId: memA.id } })).toBe(0);
    expect(await db.edge.count({ where: { targetId: nodeB.id } })).toBe(0);
  });

  it('updateNode refuses the same inline edge', async () => {
    const own = await createDbNode(db, { loc: 'mine', memoryId: memA.id });
    await expect(
      resolvers.Mutation.updateNode(
        {},
        { input: { ref: own.id, edges: [{ targetRef: nodeB.id, name: 'rel' }] } as never },
        asContributor(),
      ),
    ).rejects.toThrow(/Edge target not found/);
    expect(await db.edge.count({ where: { sourceId: own.id } })).toBe(0);
  });

  it('the denial is indistinguishable from a genuine miss (no existence oracle)', async () => {
    const attempt = (targetId: string) =>
      resolvers.Mutation.createNode(
        {},
        { input: { memoryRef: memA.id, loc: `probe-${targetId.slice(0, 6)}`, name: 'p', edges: [{ targetRef: targetId, name: 'rel' }] } as never },
        asContributor(),
      ).then(() => null, (e: Error) => e.message.replace(targetId, '<REF>'));

    const bogusId = generateId();
    expect(await attempt(nodeB.id)).toBe(await attempt(bogusId));
    expect(await attempt(nodeB.id)).toMatch(/Edge target not found/);
  });

  it('a same-memory inline edge still works (the common case is unaffected)', async () => {
    const created = await resolvers.Mutation.createNode(
      {},
      { input: { memoryRef: memA.id, loc: 'ok', name: 'ok', edges: [{ targetRef: nodeA.id, name: 'rel' }] } as never },
      asContributor(),
    );
    expect(await db.edge.count({ where: { sourceId: created.id, targetId: nodeA.id } })).toBe(1);
  });

  it('a caller who CAN read both memories may still link across them', async () => {
    // Platform admin reads memB, so the cross-memory edge is legitimate.
    const created = await resolvers.Mutation.createNode(
      {},
      { input: { memoryRef: memA.id, loc: 'cross-ok', name: 'cross', edges: [{ targetRef: nodeB.id, name: 'rel' }] } as never },
      ctx(admin.id, ['ADMIN']),
    );
    expect(await db.edge.count({ where: { sourceId: created.id, targetId: nodeB.id } })).toBe(1);
  });
});

/**
 * PR #844 review (Codex P2) — the inline-edge gate must use the NODE-CONTENT
 * read set, not the MCP `canReadMemory` that `createEdge` calls. The latter's
 * personal-memory branch tests `memory.userId` only and never consults
 * MemoryShare, so a `writer` share-grantee writing an inline edge into the very
 * memory shared with them would be refused NODE_NOT_FOUND.
 *
 * `getAccessibleMemoryIds` (via isMemoryReadableCached) DOES honor the share —
 * and is the same predicate #781's Edge.target hydration uses, so write and
 * read stay symmetric: you may link precisely what you could read back.
 */
describe('inline edge targets honor a MemoryShare grantee (#844 review)', () => {
  // An ORG-owned personal memory belonging to `member` (chk_memory_owner_xor
  // requires exactly one of organizationId / ownerUserId, so a personal memory
  // is org-owned + `userId`-owned). granteeShareAccess additionally requires an
  // org-owned share's grantee to be a current member of that org.
  async function seedSharedPersonal(granteeId: string | null) {
    const shared = await db.memory.create({
      data: {
        id: generateId(), class: 'personal', name: `shared-${generateId()}`,
        urn: `${orgA.urn}:shared-${generateId()}`,
        organizationId: orgA.id, userId: member.id,
      },
    });
    const target = await createDbNode(db, { loc: `t-${generateId()}`, memoryId: shared.id });
    if (granteeId) {
      await db.memoryShare.create({
        data: { memoryId: shared.id, granteeId, grantorId: member.id, role: 'writer' },
      });
    }
    return { shared, target };
  }

  /** An orgA CONTRIBUTOR — can write memA, so only the TARGET gate is in play. */
  async function seedContributor(login: string, githubId: number) {
    const u = await db.user.create({
      data: { id: generateId(), githubId, githubUsername: login, roles: ['CONTRIBUTOR'] },
    });
    await db.orgMember.create({
      data: { id: generateId(), organizationId: orgA.id, userId: u.id, role: 'CONTRIBUTOR' },
    });
    return u;
  }

  it('a writer share-grantee may name a node in the shared memory as an edge target', async () => {
    const grantee = await seedContributor('eg-grantee', 90104);
    const { target } = await seedSharedPersonal(grantee.id);
    const created = await resolvers.Mutation.createNode(
      {},
      { input: { memoryRef: memA.id, loc: 'grantee-node', name: 'g', edges: [{ targetRef: target.id, name: 'rel' }] } as never },
      ctx(grantee.id, ['CONTRIBUTOR']),
    );
    expect(await db.edge.count({ where: { sourceId: created.id, targetId: target.id } })).toBe(1);
  });

  it('createEdge: a writer share-grantee may target a node in the shared memory (#849)', async () => {
    // The standalone mutation used the MCP canReadMemory for its target, which
    // ignores MemoryShare, so the grantee could read the node back through an
    // edge but could not create that edge. It now uses the same gate as above.
    const grantee = await seedContributor('eg-grantee-849', 90106);
    const { target } = await seedSharedPersonal(grantee.id);
    const edge = await resolvers.Mutation.createEdge(
      {}, { sourceRef: nodeA.id, targetRef: target.id, name: 'rel849' } as never, ctx(grantee.id, ['CONTRIBUTOR']),
    );
    expect(edge).toBeTruthy();
    expect(await db.edge.count({ where: { sourceId: nodeA.id, targetId: target.id, deletedAt: null } })).toBe(1);
  });

  it('createEdge: a NON-grantee is still refused, with the not-found wording (#849)', async () => {
    const stranger = await seedContributor('eg-stranger-849', 90107);
    const { target } = await seedSharedPersonal(null);
    await expect(
      resolvers.Mutation.createEdge(
        {}, { sourceRef: nodeA.id, targetRef: target.id, name: 'rel849' } as never, ctx(stranger.id, ['CONTRIBUTOR']),
      ),
    ).rejects.toThrow(/Target node not found/);
    expect(await db.edge.count({ where: { sourceId: nodeA.id, targetId: target.id } })).toBe(0);
  });

  it('a NON-grantee is still refused the same target', async () => {
    const stranger = await seedContributor('eg-stranger2', 90105);
    const { target } = await seedSharedPersonal(null);
    await expect(
      resolvers.Mutation.createNode(
        {},
        { input: { memoryRef: memA.id, loc: 'probe2', name: 'p', edges: [{ targetRef: target.id, name: 'rel' }] } as never },
        ctx(stranger.id, ['CONTRIBUTOR']),
      ),
    ).rejects.toThrow(/Edge target not found/);
  });
});
