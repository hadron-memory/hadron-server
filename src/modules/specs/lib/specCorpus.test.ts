/** #1448, per node since #1591: corpus state is derived from node mint state; unminted moves record no URN alias. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolveNodeRef } from '../../core/lib/entityRef/nodeRef.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { mergeMemoryGraph } from '../../core/controller/operations/mergeMemories.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../tools/gh/integrations/github/mirrorNodeMove.js', () => ({
  mirrorNodeMoveToGit: vi.fn().mockResolvedValue(undefined),
}));

let admin: { id: string };
let org: { id: string; urn: string };

const ctx = (): Context => ({ db, userId: admin.id, roles: [] });
const nodeUrn = (memory: { urn: string }, loc: string) => `hrn:node:${memory.urn}:${loc}`;
const createNode = (memoryId: string, loc: string) => db.node.create({
  data: { id: generateId(), memoryId, loc, name: loc, content: `body of ${loc}` },
});
const aliasesFor = (id: string) => db.urnAlias.findMany({ where: { entityType: 'NODE', entityId: id } });
const createMemory = (name: string, draftCorpus?: boolean | null) =>
  resolvers.Mutation.createMemory(null, { orgRef: org.id, name, ...(draftCorpus !== undefined ? { draftCorpus } : {}) }, ctx());
const corpusState = (memory: { id: string }) =>
  resolvers.Memory.corpusState(memory, {}, ctx());
/** Stamp a node minted directly (the mint flow has its own tests). */
const mintInDb = (id: string) =>
  db.node.update({ where: { id }, data: { mintedAt: new Date(), mintedByInfo: 'test' } });

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'Corpus Org', urn: 'corpus.example' } });
  admin = await db.user.create({ data: { githubId: 144801, githubUsername: 'corpus-admin', roles: [] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
});

describe('corpus state is derived from the nodes (#1591)', () => {
  it('is DRAFT while no live node is minted, whatever createMemory was asked', async () => {
    for (const draftCorpus of [true, false, null, undefined]) {
      const memory = await createMemory(`specs-${String(draftCorpus)}`, draftCorpus);
      expect(await corpusState(memory)).toBe('DRAFT');
    }
  });

  it('is MINTED once any live node is minted, and ignores a minted tombstone', async () => {
    const memory = await createMemory('specs');
    const node = await createNode(memory.id, 'cor:010');
    await mintInDb(node.id);
    expect(await corpusState(memory)).toBe('MINTED');
    await db.node.update({ where: { id: node.id }, data: { deletedAt: new Date() } });
    expect(await corpusState(memory)).toBe('DRAFT');
  });

  it('is not carried by a clone: copies are new, unminted nodes', async () => {
    const source = await createMemory('specs');
    await mintInDb((await createNode(source.id, 'cor:010')).id);
    const clone = await resolvers.Mutation.cloneMemory(null, { ref: source.id, targetUrn: `hrn:mem:${org.urn}:specs-clone` }, ctx());
    expect(await corpusState({ id: clone.id })).toBe('DRAFT');
    expect(await db.node.count({ where: { memoryId: clone.id, mintedAt: { not: null } } })).toBe(0);
    expect(await corpusState({ id: source.id })).toBe('MINTED');
  });
});

describe('draft corpus moves record no URN alias (#1448)', () => {
  it('records no alias for the root or descendants of a move inside a draft corpus', async () => {
    const draft = await createMemory('specs-draft', true);
    const root = await createNode(draft.id, 'pas:010');
    const child = await createNode(draft.id, 'pas:010:01');

    await resolvers.Mutation.moveNode(null, { sourceRef: root.id, targetUrn: nodeUrn(draft, 'pas:020') }, ctx());

    expect(await aliasesFor(root.id)).toEqual([]);
    expect(await aliasesFor(child.id)).toEqual([]);
    expect((await db.node.findUniqueOrThrow({ where: { id: child.id } })).loc).toBe('pas:020:01');
    // The draft number is simply gone; it does not resolve to the moved spec.
    await expect(resolveNodeRef(db, nodeUrn(draft, 'pas:010:01'))).rejects.toThrow();
  });

  it('lets two specs swap numbers without leaving an ambiguous or stale address', async () => {
    const draft = await createMemory('specs-draft', true);
    const a = await createNode(draft.id, 'pas:010:01');
    const b = await createNode(draft.id, 'pas:010:02');

    await resolvers.Mutation.moveNode(null, { sourceRef: a.id, targetUrn: nodeUrn(draft, 'pas:010:99') }, ctx());
    await resolvers.Mutation.moveNode(null, { sourceRef: b.id, targetUrn: nodeUrn(draft, 'pas:010:01') }, ctx());
    await resolvers.Mutation.moveNode(null, { sourceRef: a.id, targetUrn: nodeUrn(draft, 'pas:010:02') }, ctx());

    expect(await resolveNodeRef(db, nodeUrn(draft, 'pas:010:01'))).toEqual({ id: b.id });
    expect(await resolveNodeRef(db, nodeUrn(draft, 'pas:010:02'))).toEqual({ id: a.id });
    await expect(resolveNodeRef(db, nodeUrn(draft, 'pas:010:99'))).rejects.toThrow();
    expect(await db.urnAlias.count({ where: { entityType: 'NODE', entityId: { in: [a.id, b.id] } } })).toBe(0);
  });

  it('keys on the NODE (#1591): an unminted node leaves none, a minted one leaves its alias anywhere', async () => {
    const draft = await createMemory('specs-draft', true);
    const minted = await createMemory('specs');

    const leaving = await createNode(draft.id, 'pas:030');
    await resolvers.Mutation.moveNode(null, { sourceRef: leaving.id, targetUrn: nodeUrn(minted, 'pas:030') }, ctx());
    expect(await aliasesFor(leaving.id)).toEqual([]);

    const arriving = await createNode(minted.id, 'cor:010');
    await mintInDb(arriving.id);
    await resolvers.Mutation.moveNode(null, { sourceRef: arriving.id, targetUrn: nodeUrn(draft, 'cor:010') }, ctx());
    expect((await aliasesFor(arriving.id)).map((a) => a.urn)).toEqual([`${minted.urn}:cor:010`]);
    expect(await resolveNodeRef(db, nodeUrn(minted, 'cor:010'))).toEqual({ id: arriving.id });
  });

  it('records aliases for minted nodes, and only those, when a subtree moves', async () => {
    const minted = await createMemory('specs');
    const node = await createNode(minted.id, 'cor:040:01');
    const child = await createNode(minted.id, 'cor:040:01:a');
    await mintInDb(node.id);
    await resolvers.Mutation.moveNode(null, { sourceRef: node.id, targetUrn: nodeUrn(minted, 'cor:040:02') }, ctx());
    expect((await aliasesFor(node.id)).map((a) => a.urn)).toEqual([`${minted.urn}:cor:040:01`]);
    expect(await aliasesFor(child.id)).toEqual([]);
  });
});

describe('draft corpus merges record no URN alias either (#1448, @codex P1 on #1451)', () => {
  const merge = (sourceMemoryId: string, targetMemoryId: string) => mergeMemoryGraph(db, { ownerLimitCaller: null,
    sourceMemoryId,
    targetMemoryId,
    fields: new Set(['CONTENT', 'EDGES']),
    deleteSourceMem: false,
    editor: { userId: admin.id },
    batchSize: 1,
    classifyPageSize: 2,
  });

  it('relocates out of a draft corpus without aliases', async () => {
    const draft = await createMemory('specs-draft', true);
    const minted = await createMemory('specs');
    const node = await createNode(draft.id, 'pas:050:01');

    await merge(draft.id, minted.id);

    expect((await db.node.findUniqueOrThrow({ where: { id: node.id } })).memoryId).toBe(minted.id);
    expect(await aliasesFor(node.id)).toEqual([]);
  });

  // @codex P1 on #1451: the merge guards refuse governed rows, so a SPEC in a
  // draft corpus never reaches the relocation above. The #1447 contract relaxes
  // move, renumber and delete for draft specs, not merges, so that refusal is
  // kept. Pinned here so the alias-skip's reach is explicit, not masked.
  it('still refuses to merge a draft corpus that contains a spec (merges are not a draft relaxation)', async () => {
    const draft = await createMemory('specs-draft', true);
    const minted = await createMemory('specs');
    const specNode = await db.node.create({
      data: { id: generateId(), memoryId: draft.id, loc: 'pas:060:01', name: 'A spec', content: 'Body.', role: 'spec' },
    });

    await expect(merge(draft.id, minted.id)).rejects.toThrow();
    expect((await db.node.findUniqueOrThrow({ where: { id: specNode.id } })).memoryId).toBe(draft.id);
    expect(await aliasesFor(specNode.id)).toEqual([]);
  });

  it('records aliases for the minted nodes of a merge, and only those (#1591)', async () => {
    const draft = await createMemory('specs-draft', true);
    const minted = await createMemory('specs');
    const node = await createNode(minted.id, 'cor:050:01');
    const unminted = await createNode(minted.id, 'cor:050:02');
    await mintInDb(node.id);

    await merge(minted.id, draft.id);

    expect((await aliasesFor(node.id)).map((a) => a.urn)).toEqual([`${minted.urn}:cor:050:01`]);
    expect(await aliasesFor(unminted.id)).toEqual([]);
  });
});
