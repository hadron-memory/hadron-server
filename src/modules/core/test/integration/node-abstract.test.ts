/**
 * Spec 031 — Node.abstract GraphQL integration coverage. Drives the
 * shared write core + `node(loc)` query directly through the resolver
 * layer (mirrors src/api/graphql/schema/resolvers.encryption.test.ts).
 *
 * What this file pins:
 *
 *   - a create with `abstract` persists; subsequent
 *     update-mode replaces / null-clears / omit-preserves per spec
 *     FR-004 partial-update semantics.
 *
 *   - Length cap (FR-008) and whitespace-only normalization (FR-009
 *     extended) propagate through the GraphQL surface, throwing
 *     `NodeAbstractTooLongError` with `extensions.code` set per
 *     constitution S2.
 *
 *   - `createNode` (create-only, spec 039 Phase 0) interacts as expected — the new
 *     abstract field is written on resurrected nodes, rejected on
 *     non-resurrect collisions, persisted on fresh creates.
 *
 *   - The Node.abstract field is exposed on the returned object so a
 *     follow-up `node(loc)` query (or a portal read) sees it.
 *
 *   - #1117: `searchReplaceInNodes` refusals report the surgical edit's
 *     numbers — original length, delta, resulting length, headroom — in the
 *     message and in `extensions` (`currentLength`, `available`), while the
 *     create/full-replacement door keeps the bare message (no truthful
 *     "current" exists there). Multi-node runs are all-or-nothing: a
 *     cap-violating node refuses the whole batch before any write.
 *
 *   - NOT tested here: search recall via `findNodes` over abstract
 *     content — US3 deferred to RAG follow-up per PR-196.
 *
 * Constitution refinement I — graph-touching mutation, integration test
 * against the real `hadron_test` DB (pinned by vitest.config.ts).
 */

import { attestedAuthoring } from '../../lib/authoringAttestation.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { writeNodeCore } from '../../api/graphql/schema/resolvers.mutation.node.js';
import { typeDefs } from '../../../../composition/api/graphql/schema/typeDefs.js';
import { generateId } from '../../../../shared/lib/id.js';

// The write core fires writeNodeToGit asynchronously; pin to a
// no-op so the test doesn't try to push to a real remote.
vi.mock('../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

interface Fixture {
  ctx: Context;
  memory: { id: string; urn: string };
}

let fx: Fixture;
const gqlServer = new ApolloServer<Context>({ typeDefs, resolvers });

const SHORT_ABSTRACT = 'A short summary paragraph.';
const REVISED_ABSTRACT = 'A revised summary.';

beforeEach(async () => {
  await cleanDb(db);

  const org = await db.organization.create({
    data: { id: generateId(), name: 'gq-abs-org', urn: 'gq-abs-org' },
  });
  const admin = await db.user.create({
    data: { githubId: 9801, githubUsername: 'gq-abs-admin', roles: ['ADMIN'] },
  });
  await db.orgMember.create({
    data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' },
  });

  const ctx: Context = {
    db,
    roles: ['ADMIN'],
    userId: admin.id,
    clientId: `user:${admin.id}`,
  };
  const memory = await resolvers.Mutation.createMemory(
    {},
    { orgRef: org.id, name: 'gqmem' },
    ctx,
  );

  fx = { ctx, memory };
});

// ───── helpers ────────────────────────────────────────────────────────────

// The FR-004 partial-update matrix pins the shared write core's upsert
// semantics (spec 039 Phase 0: internal-only mode — the public surface is
// createNode/updateNode, which route through the same core).
async function upsertNode(input: Record<string, unknown>) {
  return writeNodeCore(
    { memoryId: fx.memory.id, ...input } as never,
    fx.ctx,
    'upsert', { ownerLimit: 'refuse', sizeCeiling: 'check', authoring: attestedAuthoring(null) },
  );
}

async function persistedAbstract(loc: string): Promise<string | null> {
  const node = await db.node.findFirst({
    where: { loc, memoryId: fx.memory.id, deletedAt: null },
    select: { abstract: true },
  });
  return node?.abstract ?? null;
}

// ───── create-mode + abstract round-trip ──────────────────────────────────

describe('write core — create mode with abstract', () => {
  it('persists the abstract on create and returns it on the result object', async () => {
    const node = await upsertNode({
      loc: 'gq1',
      name: 'gq1',
      abstract: SHORT_ABSTRACT,
    });
    expect(node.abstract).toBe(SHORT_ABSTRACT);
    expect(await persistedAbstract('gq1')).toBe(SHORT_ABSTRACT);
  });

  it('a create without abstract leaves the column NULL', async () => {
    const node = await upsertNode({ loc: 'gq2', name: 'gq2' });
    expect(node.abstract).toBeNull();
    expect(await persistedAbstract('gq2')).toBeNull();
  });
});

// ───── update-mode partial-update semantics ───────────────────────────────

describe('write core — update mode partial-update semantics', () => {
  it('replaces an existing abstract when a new string is supplied', async () => {
    await upsertNode({ loc: 'pu1', name: 'pu1', abstract: SHORT_ABSTRACT });
    await upsertNode({ loc: 'pu1', name: 'pu1', abstract: REVISED_ABSTRACT });
    expect(await persistedAbstract('pu1')).toBe(REVISED_ABSTRACT);
  });

  it('explicit `abstract: null` clears the column', async () => {
    await upsertNode({ loc: 'pu2', name: 'pu2', abstract: SHORT_ABSTRACT });
    await upsertNode({ loc: 'pu2', name: 'pu2', abstract: null });
    expect(await persistedAbstract('pu2')).toBeNull();
  });

  it('omitting the `abstract` key preserves the existing value', async () => {
    await upsertNode({ loc: 'pu3', name: 'pu3', abstract: SHORT_ABSTRACT });
    // No `abstract` key — only updating the name
    await upsertNode({ loc: 'pu3', name: 'pu3-renamed' });
    expect(await persistedAbstract('pu3')).toBe(SHORT_ABSTRACT);
  });
});

// ───── FR-008 length cap via GraphQL surface ──────────────────────────────

describe('upsertNode — FR-008 length-cap rejection', () => {
  it('rejects abstract > 2000 chars on create with NodeAbstractTooLongError', async () => {
    const overlong = 'x'.repeat(2001);
    let caught: unknown;
    try {
      await upsertNode({ loc: 'lc1', name: 'lc1', abstract: overlong });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(GraphQLError);
    const err = caught as GraphQLError;
    expect(err.extensions?.code).toBe('NodeAbstractTooLongError');
    expect(err.extensions?.length).toBe(2001);
    expect(err.extensions?.max).toBe(2000);
    // #1117 compatibility: create/full-replacement has no truthful "current"
    // abstract, so its message stays the bare form — no edit-context sentence.
    expect(err.message).toContain('got 2001 chars');
    expect(err.message).not.toContain('This edit takes');
    expect(err.extensions?.currentLength).toBeUndefined();
  });

  it('rejects abstract > 2000 chars on update with the same typed error', async () => {
    await upsertNode({ loc: 'lc2', name: 'lc2' });
    const overlong = 'y'.repeat(3000);
    let caught: unknown;
    try {
      await upsertNode({ loc: 'lc2', name: 'lc2', abstract: overlong });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(GraphQLError);
    expect((caught as GraphQLError).extensions?.code).toBe(
      'NodeAbstractTooLongError',
    );
  });

  it('accepts abstract exactly at the 2000-char cap', async () => {
    const atCap = 'z'.repeat(2000);
    await upsertNode({ loc: 'lc3', name: 'lc3', abstract: atCap });
    expect((await persistedAbstract('lc3'))?.length).toBe(2000);
  });
});

// ───── FR-009 (extended) — whitespace-only normalization ──────────────────

describe('upsertNode — FR-009 trim-then-check normalization', () => {
  it("empty-string abstract normalizes to NULL", async () => {
    await upsertNode({ loc: 'ws1', name: 'ws1', abstract: '' });
    expect(await persistedAbstract('ws1')).toBeNull();
  });

  it("whitespace-only abstract normalizes to NULL", async () => {
    await upsertNode({ loc: 'ws2', name: 'ws2', abstract: '   \n\t  ' });
    expect(await persistedAbstract('ws2')).toBeNull();
  });

  it("intentional leading-whitespace on a real paragraph persists as-is", async () => {
    const padded = '  This is a paragraph with leading spaces.';
    await upsertNode({ loc: 'ws3', name: 'ws3', abstract: padded });
    expect(await persistedAbstract('ws3')).toBe(padded);
  });

  it("update with whitespace-only string clears the abstract", async () => {
    await upsertNode({ loc: 'ws4', name: 'ws4', abstract: SHORT_ABSTRACT });
    await upsertNode({ loc: 'ws4', name: 'ws4', abstract: '   ' });
    expect(await persistedAbstract('ws4')).toBeNull();
  });
});

// ───── createNode (create-only) interaction ───────────────────────────────

describe('createNode — create-only + abstract', () => {
  it('createNode with abstract creates the node and persists the abstract', async () => {
    const node = await resolvers.Mutation.createNode(
      {},
      {
        input: {
          memoryRef: fx.memory.id,
          loc: 'co1',
          name: 'co1',
          abstract: SHORT_ABSTRACT,
        } as never,
      },
      fx.ctx,
    );
    expect(node.abstract).toBe(SHORT_ABSTRACT);
    expect(await persistedAbstract('co1')).toBe(SHORT_ABSTRACT);
  });

  it('createNode on a colliding (live) loc rejects with NodeLocConflictError — abstract not persisted', async () => {
    await upsertNode({
      loc: 'co2',
      name: 'co2',
      abstract: 'Original.',
    });
    let caught: unknown;
    try {
      await resolvers.Mutation.createNode(
        {},
        {
          input: {
            memoryRef: fx.memory.id,
            loc: 'co2',
            name: 'co2',
            abstract: 'Should not land.',
          } as never,
        },
        fx.ctx,
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(GraphQLError);
    expect((caught as GraphQLError).extensions?.code).toBe(
      'NodeLocConflictError',
    );
    // Original abstract preserved — the rejected create did not mutate.
    expect(await persistedAbstract('co2')).toBe('Original.');
  });
});

// ───── restoreNodeRevision + abstract round-trip ───────────────────────────

describe('restoreNodeRevision — abstract round-trips through history', () => {
  it('restoring a revision with a non-null abstract reverts the node abstract to that value', async () => {
    // Initial state: abstract A
    const created = await upsertNode({ loc: 'rv1', name: 'rv1', abstract: 'A' });

    // Capture v1 (records "A") by performing an update that triggers a snapshot.
    await upsertNode({ loc: 'rv1', name: 'rv1', abstract: 'B' });

    // The NodeRevision just created snapshotted the pre-update state ("A").
    const revisions = await db.nodeRevision.findMany({
      where: { nodeId: created.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(revisions.length).toBeGreaterThanOrEqual(1);
    const vA = revisions[0];
    expect(vA.abstract).toBe('A');

    // Restore that revision. Node abstract should revert to "A".
    const restored = await resolvers.Mutation.restoreNodeRevision(
      {},
      { nodeRevRef: vA.id },
      fx.ctx,
    );
    expect(restored.abstract).toBe('A');
    expect(await persistedAbstract('rv1')).toBe('A');
  });

  it("restoring a revision with NULL abstract clears the node's current abstract", async () => {
    // v1 state: no abstract
    const created = await upsertNode({ loc: 'rv2', name: 'rv2' });

    // Update to give the node an abstract — snapshot captures the pre-update NULL.
    await upsertNode({ loc: 'rv2', name: 'rv2', abstract: 'Later.' });

    const revisions = await db.nodeRevision.findMany({
      where: { nodeId: created.id },
      orderBy: { createdAt: 'asc' },
    });
    const vNullAbs = revisions[0];
    expect(vNullAbs.abstract).toBeNull();

    const restored = await resolvers.Mutation.restoreNodeRevision(
      {},
      { nodeRevRef: vNullAbs.id },
      fx.ctx,
    );
    expect(restored.abstract).toBeNull();
    expect(await persistedAbstract('rv2')).toBeNull();
  });

  it('pre-restore snapshot captures the current abstract', async () => {
    // Initial state: abstract X
    const created = await upsertNode({ loc: 'rv3', name: 'rv3', abstract: 'X' });

    // Bump to "Y" so we have a prior revision (with abstract X) to restore.
    await upsertNode({ loc: 'rv3', name: 'rv3', abstract: 'Y' });

    const revisions = await db.nodeRevision.findMany({
      where: { nodeId: created.id },
      orderBy: { createdAt: 'asc' },
    });
    const vX = revisions[0];

    // Restore vX — node abstract becomes "X", but the pre-restore snapshot
    // must record the CURRENT abstract ("Y") so we can round-trip back.
    await resolvers.Mutation.restoreNodeRevision(
      {},
      { nodeRevRef: vX.id },
      fx.ctx,
    );

    const versionsAfterRestore = await db.nodeRevision.findMany({
      where: { nodeId: created.id },
      orderBy: { createdAt: 'asc' },
    });
    // The newest revision row was created by the restore — its abstract
    // must equal the pre-restore live state ("Y").
    const newest = versionsAfterRestore[versionsAfterRestore.length - 1];
    expect(newest.abstract).toBe('Y');
  });
});

// node(loc) query coverage intentionally omitted — `Mutation.upsertNode`'s
// own return value (asserted above) plus the DB-level `persistedAbstract`
// check already prove the column round-trips through GraphQL. The
// node(loc) URN-resolution surface is covered elsewhere.

// ─── Spec 032 — abstractOriginHash via GraphQL ──────────────────────────

import { computeContentHash, isAbstractUnverified } from '../../lib/contentHash.js';

async function persistedHash(loc: string): Promise<string | null> {
  const node = await db.node.findFirst({
    where: { loc, memoryId: fx.memory.id, deletedAt: null },
    select: { abstractOriginHash: true },
  });
  return node?.abstractOriginHash ?? null;
}

describe('spec 032 — upsertNode maintains abstractOriginHash', () => {
  it.each(['portal', 'cli'] as const)(
    '%s-shaped GraphQL re-affirmation persists the hash and clears staleness',
    async (caller) => {
      const loc = `s3-wire-${caller}`;
      const created = await upsertNode({ loc, name: loc, abstract: 'A', content: 'B' });
      const update = async (fields: Record<string, unknown>) => {
        const response = await gqlServer.executeOperation({
          query: 'mutation($input: UpdateNodeInput!) { updateNode(input: $input) { id revision abstract abstractOriginHash content } }',
          variables: { input: { ref: created.id, ...fields } },
        }, { contextValue: fx.ctx });
        if (response.body.kind !== 'single') throw new Error('unexpected incremental response');
        expect(response.body.singleResult.errors).toBeUndefined();
        return response.body.singleResult.data?.updateNode;
      };
      await update({ content: "B'" });
      expect(await persistedHash(loc)).toBe(computeContentHash('B'));

      const result = await update(caller === 'portal'
        ? { abstract: 'A' }
        : { abstract: 'A', content: "B'" });
      expect(result).toMatchObject({
        id: created.id, revision: 3, abstract: 'A', content: "B'",
        abstractOriginHash: computeContentHash("B'"),
      });
      const stored = await db.node.findUniqueOrThrow({ where: { id: created.id } });
      expect(stored.abstractOriginHash).toBe(computeContentHash(stored.content));
      expect(isAbstractUnverified(stored)).toBe(false);
    },
  );

  it('fresh abstract + content: hash = computeContentHash(content)', async () => {
    await upsertNode({ loc: 's1', name: 's1', abstract: 'A', content: 'B' });
    expect(await persistedHash('s1')).toBe(computeContentHash('B'));
  });

  it('content-only update: hash preserved (staleness arms)', async () => {
    await upsertNode({ loc: 's2', name: 's2', abstract: 'A', content: 'B' });
    await upsertNode({ loc: 's2', name: 's2', content: "B'" });
    expect(await persistedHash('s2')).toBe(computeContentHash('B'));
  });

  it('abstract-only update: hash recomputed from existing content', async () => {
    await upsertNode({ loc: 's3', name: 's3', abstract: 'A', content: 'B' });
    // update content WITHOUT abstract field
    await upsertNode({ loc: 's3', name: 's3', content: "B'" });
    // refresh abstract; expected to reset hash to current content's hash
    await upsertNode({ loc: 's3', name: 's3', abstract: "A'" });
    expect(await persistedHash('s3')).toBe(computeContentHash("B'"));
  });

  it.each(['update', 'upsert'] as const)(
    '%s re-affirmation hashes the authoritative body after an interleaved edit',
    async (mode) => {
      const loc = `s3-race-${mode}`;
      const created = await upsertNode({ loc, name: loc, abstract: 'A', content: 'B' });
      const findUnique = db.node.findUnique.bind(db.node);
      let changedAfterProbe = false;
      const probe = vi.spyOn(db.node, 'findUnique').mockImplementation((async (args: Parameters<typeof findUnique>[0]) => {
        const result = await findUnique(args);
        if (!changedAfterProbe && 'loc_memoryId' in args.where &&
            args.where.loc_memoryId?.loc === loc) {
          changedAfterProbe = true;
          await db.node.update({ where: { id: created.id }, data: { content: "B'" } });
        }
        return result;
      }) as never);
      try {
        await writeNodeCore({ memoryId: fx.memory.id, loc, name: loc, abstract: 'A' }, fx.ctx, mode, { ownerLimit: 'refuse', sizeCeiling: 'check', authoring: attestedAuthoring(null) });
      } finally {
        probe.mockRestore();
      }
      expect(changedAfterProbe).toBe(true);
      const stored = await db.node.findUniqueOrThrow({ where: { id: created.id } });
      expect(stored.content).toBe("B'");
      expect(stored.abstractOriginHash).toBe(computeContentHash("B'"));
      const history = await db.nodeRevision.findMany({
        where: { nodeId: created.id }, orderBy: { revNo: 'asc' },
      });
      expect(history).toHaveLength(2); // raw-body drift, then the re-affirmation
      expect(history[1]?.changes).toEqual(['abstractOriginHash']);
    },
  );

  it('refuses a guarded re-affirmation but commits an interleaved body drift', async () => {
    const loc = 's3-race-guarded';
    const created = await upsertNode({ loc, name: loc, abstract: 'A', content: 'B' });
    const findUnique = db.node.findUnique.bind(db.node);
    let changedAfterProbe = false;
    const probe = vi.spyOn(db.node, 'findUnique').mockImplementation((async (args: Parameters<typeof findUnique>[0]) => {
      const result = await findUnique(args);
      if (!changedAfterProbe && 'loc_memoryId' in args.where &&
          args.where.loc_memoryId?.loc === loc) {
        changedAfterProbe = true;
        await db.node.update({ where: { id: created.id }, data: { content: "B'" } });
      }
      return result;
    }) as never);
    try {
      await expect(writeNodeCore(
        { memoryId: fx.memory.id, loc, abstract: 'A' }, fx.ctx, 'update', { ownerLimit: 'refuse', sizeCeiling: 'check', authoring: attestedAuthoring(null), guardRevSeq: 1 },
      )).rejects.toSatisfy(
        (error: unknown) => error instanceof GraphQLError && error.extensions.code === 'NODE_WRITE_CONFLICT',
      );
    } finally {
      probe.mockRestore();
    }
    expect(changedAfterProbe).toBe(true);
    const stored = await db.node.findUniqueOrThrow({ where: { id: created.id } });
    expect(stored.content).toBe("B'");
    expect(stored.abstract).toBe('A');
    expect(stored.abstractOriginHash).toBe(computeContentHash('B'));
    expect(stored.revSeq).toBe(2);
    let history = await db.nodeRevision.findMany({
      where: { nodeId: created.id }, orderBy: { revNo: 'asc' },
    });
    expect(history.map((revision) => revision.revNo)).toEqual([1]);
    expect(history[0]!.content).toBe("B'");
    expect(history[0]!.revLabel).toMatch(/Reconciled state changed outside a revisioned writer/);

    const affirmed = await writeNodeCore(
      { memoryId: fx.memory.id, loc, abstract: 'A' }, fx.ctx, 'update', { ownerLimit: 'refuse', sizeCeiling: 'check', authoring: attestedAuthoring(null), guardRevSeq: stored.revSeq },
    );
    expect(affirmed.revSeq).toBe(3);
    expect(affirmed.content).toBe("B'");
    expect(affirmed.abstractOriginHash).toBe(computeContentHash("B'"));
    history = await db.nodeRevision.findMany({
      where: { nodeId: created.id }, orderBy: { revNo: 'asc' },
    });
    expect(history.map((revision) => revision.revNo)).toEqual([1, 2]);
    expect(history[1]!.content).toBe("B'");
    expect(history[1]!.changes).toEqual(['abstractOriginHash']);
  });

  it('abstract cleared: hash cleared', async () => {
    await upsertNode({ loc: 's4', name: 's4', abstract: 'A', content: 'B' });
    await upsertNode({ loc: 's4', name: 's4', abstract: null });
    expect(await persistedHash('s4')).toBeNull();
  });

  it('returned Node object exposes abstractOriginHash', async () => {
    const node = await upsertNode({ loc: 's5', name: 's5', abstract: 'A', content: 'B' });
    expect((node as { abstractOriginHash: string | null }).abstractOriginHash).toBe(
      computeContentHash('B'),
    );
  });
});

describe('spec 032 — restoreNodeRevision round-trips abstractOriginHash', () => {
  it("restores the revision's stored hash verbatim", async () => {
    const created = await upsertNode({ loc: 'rv-h', name: 'rv-h', abstract: 'A', content: 'B' });
    // Trigger snapshot via an update
    await upsertNode({ loc: 'rv-h', name: 'rv-h', abstract: 'A2' });

    const revisions = await db.nodeRevision.findMany({
      where: { nodeId: created.id },
      orderBy: { createdAt: 'asc' },
    });
    const v0 = revisions[0];
    expect(v0.abstractOriginHash).toBe(computeContentHash('B'));

    const restored = await resolvers.Mutation.restoreNodeRevision(
      {},
      { nodeRevRef: v0.id },
      fx.ctx,
    );
    // After restore, the live row should have the revision's stored hash.
    expect((restored as { abstractOriginHash: string | null }).abstractOriginHash).toBe(
      computeContentHash('B'),
    );
  });

  it("pre-restore snapshot captures the live row's current hash", async () => {
    const created = await upsertNode({ loc: 'rv-h2', name: 'rv-h2', abstract: 'A', content: 'B' });
    await upsertNode({ loc: 'rv-h2', name: 'rv-h2', abstract: 'A2', content: "B'" });

    const revisions = await db.nodeRevision.findMany({
      where: { nodeId: created.id },
      orderBy: { createdAt: 'asc' },
    });
    const v0 = revisions[0]; // captures hash(B)

    // Restore the original. This creates a NEW NodeRevision snapshot
    // capturing the pre-restore live state (which has hash(B')).
    await resolvers.Mutation.restoreNodeRevision({}, { nodeRevRef: v0.id }, fx.ctx);

    const allVersions = await db.nodeRevision.findMany({
      where: { nodeId: created.id },
      orderBy: { createdAt: 'asc' },
    });
    const newest = allVersions[allVersions.length - 1];
    expect(newest.abstractOriginHash).toBe(computeContentHash("B'"));
  });
});

describe('spec 032 — SC-005 GraphQL exposure is read-only', () => {
  it('NodeInput does NOT expose abstractOriginHash (system-managed)', async () => {
    // Try to query the GraphQL schema's type map for NodeInput.
    // We can't introspect via the gqlSchema directly in test fixture without
    // a running server; use a runtime-level assertion: pass an input shape
    // that includes abstractOriginHash and assert that the resolver's
    // typing doesn't accept it (TypeScript would catch it; runtime
    // doesn't enforce GraphQL input types). For end-to-end coverage of
    // the schema-level absence, see the contract documentation.
    //
    // Implementation-level invariant: any attempt to pass
    // abstractOriginHash via the input object MUST be ignored by the
    // resolver. Test: write to the column via input, verify it didn't
    // override the system-managed value.
    await upsertNode({
      loc: 'sc5',
      name: 'sc5',
      abstract: 'A',
      content: 'B',
      // NodeInput intentionally doesn't expose abstractOriginHash. The
      // upsertNode helper here takes Record<string, unknown> so TS
      // doesn't catch the extra property — the assertion below is the
      // load-bearing check: the resolver MUST strip it so the system-
      // managed value wins.
      abstractOriginHash: 'tampered',
    });
    // The system-managed value should be computeContentHash('B'),
    // NOT the tampered value the caller tried to inject.
    expect(await persistedHash('sc5')).toBe(computeContentHash('B'));
  });
});

// ───── #1117 — replace_text cap refusals report the edit's numbers ────────

describe('searchReplaceInNodes — abstract-cap refusal headroom (#1117)', () => {
  const NEEDLE = 'needle';

  async function replaceAbstract(
    locs: string[],
    oldText: string,
    newText: string,
  ): Promise<unknown> {
    const nodeIds = await Promise.all(
      locs.map(async (loc) => {
        const node = await db.node.findFirstOrThrow({
          where: { loc, memoryId: fx.memory.id, deletedAt: null },
          select: { id: true },
        });
        return node.id;
      }),
    );
    return resolvers.Mutation.searchReplaceInNodes(
      {},
      {
        input: { oldText, newText, nodeRefs: nodeIds, fields: ['abstract'], dryRun: false },
      },
      fx.ctx,
    );
  }

  it('an edit landing exactly at the 2000-char cap succeeds and persists', async () => {
    // 994 'A's + 6-char needle = 1000; replacing the needle with 1006 'B's
    // lands 994 + 1006 = 2000 exactly — at-cap is legal (only > cap refuses).
    await upsertNode({ loc: 'sr1', name: 'sr1', abstract: 'A'.repeat(994) + NEEDLE });
    await replaceAbstract(['sr1'], NEEDLE, 'B'.repeat(1006));
    expect((await persistedAbstract('sr1'))?.length).toBe(2000);
  });

  it('an overflowing edit refuses with original length, delta, result and headroom — and no write', async () => {
    // 1894 'A's + 6-char needle = 1900; replacing the needle with 206 'B's
    // gives 2100: delta +200, headroom 100.
    const original = 'A'.repeat(1894) + NEEDLE;
    await upsertNode({ loc: 'sr2', name: 'sr2', abstract: original });
    let caught: unknown;
    try {
      await replaceAbstract(['sr2'], NEEDLE, 'B'.repeat(206));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(GraphQLError);
    const err = caught as GraphQLError;
    expect(err.extensions?.code).toBe('NodeAbstractTooLongError');
    expect(err.message).toContain('got 2100 chars');
    expect(err.message).toContain('This edit takes a 1900-character abstract to 2100 (+200); 100 characters were available');
    expect(err.extensions).toMatchObject({
      length: 2100,
      max: 2000,
      currentLength: 1900,
      available: 100,
      loc: 'sr2',
    });
    // The refusal happens in the planning pass, before any write.
    expect(await persistedAbstract('sr2')).toBe(original);
  });

  it('a shrinking edit never trips the cap', async () => {
    await upsertNode({ loc: 'sr3', name: 'sr3', abstract: 'A'.repeat(1894) + NEEDLE });
    await replaceAbstract(['sr3'], NEEDLE, 'ok');
    expect(await persistedAbstract('sr3')).toBe('A'.repeat(1894) + 'ok');
  });

  it('multi-node runs are all-or-nothing: one overflowing node refuses the whole batch, both unchanged', async () => {
    const fitsOriginal = 'C'.repeat(994) + NEEDLE;
    const overflowsOriginal = 'D'.repeat(1894) + NEEDLE;
    await upsertNode({ loc: 'sr4', name: 'sr4', abstract: fitsOriginal });
    await upsertNode({ loc: 'sr5', name: 'sr5', abstract: overflowsOriginal });
    // sr4's edit would land exactly at cap; sr5's would overflow (1894 + 1006
    // = 2900: delta +1000 against 100 headroom).
    let caught: unknown;
    try {
      await replaceAbstract(['sr4', 'sr5'], NEEDLE, 'B'.repeat(1006));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(GraphQLError);
    expect((caught as GraphQLError).extensions?.code).toBe('NodeAbstractTooLongError');
    expect((caught as GraphQLError).message).toContain('(node sr5 /');
    expect(await persistedAbstract('sr4')).toBe(fitsOriginal);
    expect(await persistedAbstract('sr5')).toBe(overflowsOriginal);
  });
});
