/** #1448: minting a draft spec corpus, once and one-way, refused while anything blocks. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, seedRootNode, tombstoneNodes } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { computeContentHash } from '../../core/lib/contentHash.js';
import { computeApprovalHash } from '../../core/lib/approvalHash.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { allUnresolved } from '../test/specReferenceLists.js';
import { specsBeforeNodesMinted } from '../api/graphql/schema/resolvers.specCorpus.js';
import { nodeMintMutations as specCorpusMintMutations } from '../../core/api/graphql/schema/resolvers.nodeApproval.js';
import { registerBeforeNodesMintedHandler } from '../../core/lib/hooks/nodeMint.js';

// The mint is `core`'s (#6153); this file calls it directly, so it registers `specs`' checks as the composition does.
registerBeforeNodesMintedHandler('specs', specsBeforeNodesMinted);
import { pendingEdgeStableTargetKey } from '../../core/lib/pendingEdgePromotion.js';
import { resolveNodeRef } from '../../core/lib/entityRef/nodeRef.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));
const resolverFault = vi.hoisted(() => ({ on: false }));
vi.mock('../../core/api/graphql/schema/resolvers.nodeRefAccess.js', async (importActual) => {
  const actual = await importActual<typeof import('../../core/api/graphql/schema/resolvers.nodeRefAccess.js')>();
  return {
    ...actual,
    resolveNodeRefForCaller: (...args: Parameters<typeof actual.resolveNodeRefForCaller>) => {
      if (resolverFault.on) return Promise.reject(new Error('simulated resolver outage'));
      return actual.resolveNodeRefForCaller(...args);
    },
  };
});
vi.mock('../../../tools/gh/integrations/github/mirrorNodeMove.js', () => ({
  mirrorNodeMoveToGit: vi.fn().mockResolvedValue(undefined),
}));

let admin: { id: string };
let reader: { id: string };
let outsider: { id: string };
let org: { id: string; urn: string };
let draft: { id: string; urn: string };

const as = (userId = admin.id): Context => ({ db, userId, roles: [] });
/**
 * #1591: minting requires each unminted node's current revision to be
 * approved. These tests are about the other checks, so record the approvals
 * directly (revision + hash), bypassing the approve gate; the approval flow
 * and NOT_APPROVED have their own tests in nodeMint.test.ts.
 */
const approveAllInDb = (memoryId: string) => db.$transaction(async (tx) => {
  // SKIP LOCKED: the race tests hold a node row while the mint waits on it;
  // approving must not wait on that hold. A skipped node stays unapproved,
  // which those tests never reach (the mint refuses or blocks first).
  const nodes = await tx.$queryRaw<Array<{ id: string; rev_seq: number; name: string; abstract: string | null; content: string | null }>>`
    SELECT id, rev_seq, name, abstract, content FROM nodes
    WHERE memory_id = ${memoryId} AND deleted_at IS NULL AND minted_at IS NULL
    FOR UPDATE SKIP LOCKED`;
  for (const n of nodes) {
    await tx.node.update({
      where: { id: n.id },
      data: {
        approvedRevNo: n.rev_seq, approvedByInfo: 'test', approvedAt: new Date(),
        approvalHash: computeApprovalHash({ title: n.name, abstract: n.abstract, content: n.content }),
      },
    });
  }
});
const mint = async (dryRun?: boolean, userId = admin.id, memoryRef = draft.id) => {
  if (await db.memory.findUnique({ where: { id: memoryRef }, select: { id: true } })) await approveAllInDb(memoryRef);
  return specCorpusMintMutations.mintSpecCorpus(null, { memoryRef, ...(dryRun !== undefined ? { dryRun } : {}) }, as(userId));
};
const spec = (loc: string, content: string, extra: Record<string, unknown> = {}) => db.node.create({
  data: { id: generateId(), memoryId: draft.id, loc, name: loc, content, role: 'spec', nodeType: 'info', tags: ['spec'], ...extra },
});
const codeOf = async (p: Promise<unknown>) => {
  try { await p; return 'NO_ERROR'; } catch (e) {
    return e instanceof GraphQLError ? String(e.extensions.code) : (e as Error).name;
  }
};
const stateOf = async () => resolvers.Memory.corpusState({ id: draft.id }, {}, as());

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'Mint Org', urn: 'mint.example' } });
  admin = await db.user.create({ data: { githubId: 146001, githubUsername: 'mint-admin', roles: [] } });
  reader = await db.user.create({ data: { githubId: 146002, githubUsername: 'mint-reader', roles: [] } });
  outsider = await db.user.create({ data: { githubId: 146003, githubUsername: 'mint-outsider', roles: [] } });
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: admin.id, role: 'ADMIN' },
    { organizationId: org.id, userId: reader.id, role: 'READER' },
  ] });
  draft = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'specs-draft', draftCorpus: true }, as());
  await seedRootNode(db, draft.id, 'specs-draft');
  await spec('pas:010', `Feature. See [Rule [pas:010:01]](https://h/app/u/hrn:node:${draft.urn}:pas:010:01).`);
  await spec('pas:010:01', 'Rule body.');
});

describe('encrypted-memory mint refusal (#1861)', () => {
  it('keeps the existing code and states that encrypted memories are unsupported', async () => {
    await db.memory.update({where:{id:draft.id},data:{isEncrypted:true,vectorIndexEnabled:false}});
    await expect(specCorpusMintMutations.mintSpecCorpus(null,{memoryRef:draft.id},as())).rejects.toMatchObject({
      message:'Reference scans do not support encrypted memories.',
      extensions:{code:'SPEC_CORPUS_ENCRYPTED_UNSUPPORTED',memoryId:draft.id},
    });
  });
});

describe('mintSpecCorpus: a clean corpus (#1448)', () => {
  it('dry run reports nothing blocking and changes nothing; the real run mints once, one-way', async () => {
    const dry = await mint(true);
    expect(dry).toMatchObject({ dryRun: true, minted: false, blockers: [], staleAbstractsBlock: false });
    expect(await stateOf()).toBe('DRAFT');

    const done = await mint();
    expect(done).toMatchObject({ dryRun: false, minted: true, blockers: [] });
    expect(await stateOf()).toBe('MINTED');
    const mintedRows = await db.node.findMany({
      where: { memoryId: draft.id, mintedAt: { not: null } },
      select: { mintedAt: true, mintedBy: true },
    });
    expect(mintedRows.length).toBeGreaterThan(0);
    for (const r of mintedRows) {
      expect(r.mintedAt).toBeInstanceOf(Date);
      expect(r.mintedBy).toBe(admin.id);
    }

    // #1591: per node. A second mint has nothing left to mint; a new
    // reservation is an unminted node, which the next mint must clear; and a
    // minted node's move records its alias.
    expect(await mint()).toMatchObject({ minted: false, mintedCount: 0, mintLocs: [] });
    expect(await codeOf(resolvers.Mutation.reserveSpecCitation(null, { memoryRef: draft.id, loc: 'pas:020' }, as())))
      .toBe('NO_ERROR');
    expect((await mint(true)).blockers).toEqual([expect.objectContaining({ kind: 'PLACEHOLDER', loc: 'pas:020' })]);
    const rule = await db.node.findFirstOrThrow({ where: { memoryId: draft.id, loc: 'pas:010:01' } });
    await resolvers.Mutation.moveNode(null, { sourceRef: rule.id, targetUrn: `hrn:node:${draft.urn}:pas:010:02` }, as());
    expect(await db.urnAlias.count({ where: { entityType: 'NODE', entityId: rule.id } })).toBe(1);
  });

  it('does not lint the memory\'s own root node (not a citation)', async () => {
    const root = await db.node.findFirstOrThrow({ where: { memoryId: draft.id, loc: 'specs-draft' } });
    expect(root.role).not.toBe('spec');
    expect((await mint(true)).blockers).toEqual([]);
  });
});

describe('a fresh memory has no root node to block its first mint (#3952, R11)', () => {
  it('the first dry run of a new memory with one approved spec lists no blocker, and the memory has only that node', async () => {
    const fresh = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'QA Specs', draftCorpus: true }, as());
    const n = await db.node.create({ data: { id: generateId(), memoryId: fresh.id, loc: 'qas:010', name: 'qas:010', content: 'Rule body.', role: 'spec', nodeType: 'info', tags: ['spec'] } });
    const [row] = await db.$queryRaw<Array<{ rev_seq: number }>>`SELECT rev_seq FROM nodes WHERE id = ${n.id}`;
    await db.node.update({ where: { id: n.id }, data: {
      approvedRevNo: row!.rev_seq, approvedByInfo: 'test', approvedAt: new Date(),
      approvalHash: computeApprovalHash({ title: n.name, abstract: n.abstract, content: n.content }),
    } });
    expect((await db.node.findMany({ where: { memoryId: fresh.id } })).map((x) => x.loc)).toEqual(['qas:010']);
    const dry = await specCorpusMintMutations.mintSpecCorpus(null, { memoryRef: fresh.id, dryRun: true }, as());
    expect(dry).toMatchObject({ dryRun: true, blockers: [] });
  });
});

describe('mintSpecCorpus lints exactly the CLI --all scope (ruling (a); @codex P2s on #1462)', () => {
  it('lints a memory root that sits at a citation-shaped name, as the CLI does', async () => {
    const pas = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'pas', draftCorpus: true }, as());
    await seedRootNode(db, pas.id, 'pas');
    expect((await mint(true, admin.id, pas.id)).blockers.map((b) => [b.loc, b.rule])).toEqual([['pas', 'tag-spec']]);
    // Marked as the module's spec, it passes like any spec.
    await db.node.updateMany({ where: { memoryId: pas.id, loc: 'pas' }, data: { tags: ['spec'] } });
    expect((await mint(true, admin.id, pas.id)).blockers).toEqual([]);
  });

  it('lints a spec-marked node at a non-citation loc, and leaves an ordinary unmarked node alone', async () => {
    await db.node.create({ data: {
      id: generateId(), memoryId: draft.id, loc: 'guides:intro', name: 'Intro', content: 'Body.', role: 'spec', nodeType: 'data',
    } });
    await db.node.create({ data: { id: generateId(), memoryId: draft.id, loc: 'guides:notes', name: 'Notes', nodeType: 'data' } });
    expect((await mint(true)).blockers.map((b) => [b.loc, b.rule])).toEqual([['guides:intro', 'nodetype-info']]);
  });
});

describe('mintSpecCorpus: blockers (#1448)', () => {
  it('lists every blocker, and a real run refuses and leaves the corpus a draft', async () => {
    await resolvers.Mutation.reserveSpecCitation(null, { memoryRef: draft.id, loc: 'pas:030' }, as());
    await spec('pas:040', `Cites a missing spec: hrn:node:${draft.urn}:pas:099.`);
    await spec('pas:050', 'Wrong type.', { nodeType: 'data' });
    await spec('pas:060', 'Leaked </abstract><content> markup.');

    const report = await mint(true);
    expect(report.blockers.map((b) => [b.kind, b.loc, b.rule ?? b.targetLoc])).toEqual(expect.arrayContaining([
      ['PLACEHOLDER', 'pas:030', null],
      ['UNRESOLVED_REFERENCE', 'pas:040', 'MISSING'],
      ['LINT', 'pas:050', 'nodetype-info'],
      ['LINT', 'pas:060', 'serialization-leak'],
    ]));
    expect(report.blockers.find((b) => b.kind === 'UNRESOLVED_REFERENCE')?.targetLoc).toBe('pas:099');

    let refusal: GraphQLError | undefined;
    try { await mint(); } catch (e) { refusal = e as GraphQLError; }
    expect(refusal?.extensions).toMatchObject({ code: 'SPEC_CORPUS_MINT_BLOCKED', blockerCount: report.blockers.length });
    expect(await stateOf()).toBe('DRAFT');
    expect(await db.node.count({ where: { memoryId: draft.id, mintedAt: { not: null } } })).toBe(0);
  });

  it('counts a reference to a placeholder as unresolved', async () => {
    await resolvers.Mutation.reserveSpecCitation(null, { memoryRef: draft.id, loc: 'pas:070' }, as());
    await spec('pas:080', `Depends on hrn:node:${draft.urn}:pas:070.`);
    const blockers = (await mint(true)).blockers;
    expect(blockers).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'UNRESOLVED_REFERENCE', loc: 'pas:080', rule: 'PLACEHOLDER', targetLoc: 'pas:070' }),
    ]));
  });
});

describe('mintSpecCorpus: an edge to a deleted spec is unresolved (@codex P2 on #1462)', () => {
  it('blocks while a live corpus edge points at a soft-deleted spec, and not once that edge is gone', async () => {
    const source = await db.node.findFirstOrThrow({ where: { memoryId: draft.id, loc: 'pas:010' } });
    const doomed = await spec('pas:030', 'Soon deleted.');
    const edge = await db.edge.create({ data: {
      memoryId: draft.id, sourceId: source.id, targetId: doomed.id, loc: 'pas:010:depends-on:pas:030', name: 'depends-on',
    } });
    expect((await mint(true)).blockers).toEqual([]);
    await tombstoneNodes(db, [doomed.id]);

    expect((await mint(true)).blockers).toEqual([
      expect.objectContaining({ kind: 'UNRESOLVED_REFERENCE', loc: 'pas:010', rule: 'MISSING', targetLoc: 'pas:030' }),
    ]);
    expect(await codeOf(mint())).toBe('SPEC_CORPUS_MINT_BLOCKED');

    await db.edge.delete({ where: { id: edge.id } });
    expect((await mint(true)).blockers).toEqual([]);
  });
});

describe('mintSpecCorpus: an edge into another memory can point at a placeholder (@codex P2 on #1462)', () => {
  const edgeFrom010To = async (targetId: string) => {
    const source = await db.node.findFirstOrThrow({ where: { memoryId: draft.id, loc: 'pas:010' } });
    await db.edge.create({ data: { memoryId: draft.id, sourceId: source.id, targetId, loc: `pas:010:uses:${targetId}`, name: 'uses' } });
  };

  it('blocks on a placeholder in another draft the caller can read, named by its node URN', async () => {
    const other = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'other-draft', draftCorpus: true }, as());
    const reserved = await resolvers.Mutation.reserveSpecCitation(null, { memoryRef: other.id, loc: 'pas:900' }, as());
    await edgeFrom010To(reserved.id);
    expect((await mint(true)).blockers).toEqual([expect.objectContaining({
      kind: 'UNRESOLVED_REFERENCE', loc: 'pas:010', rule: 'PLACEHOLDER', targetLoc: `hrn:node:${other.urn}:pas:900`,
    })]);
  });

  it('blocks on a deleted node in another readable memory as MISSING (@codex P2 on #1462)', async () => {
    const other = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'other-specs' }, as());
    const gone = await db.node.create({ data: {
      id: generateId(), memoryId: other.id, loc: 'cor:010', name: 'cor:010', role: 'spec', nodeType: 'info', tags: ['spec'], content: 'Old.',
    } });
    await edgeFrom010To(gone.id);
    // #1591: a live target that is not minted is CITES_UNMINTED; minted, it is fine.
    expect((await mint(true)).blockers).toEqual([expect.objectContaining({
      kind: 'CITES_UNMINTED', loc: 'pas:010', targetLoc: `hrn:node:${other.urn}:cor:010`,
    })]);
    await db.node.update({ where: { id: gone.id }, data: { mintedAt: new Date(), mintedByInfo: 'test' } });
    expect((await mint(true)).blockers).toEqual([]);
    await tombstoneNodes(db, [gone.id]);
    expect((await mint(true)).blockers).toEqual([expect.objectContaining({
      kind: 'UNRESOLVED_REFERENCE', loc: 'pas:010', rule: 'MISSING', targetLoc: `hrn:node:${other.urn}:cor:010`,
    })]);
  });

  it('checks CITES_UNMINTED only for sources in the mint scope (#1612): a minted unchanged source is skipped, an edited one blocks', async () => {
    const other = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'other-specs' }, as());
    const target = await db.node.create({ data: {
      id: generateId(), memoryId: other.id, loc: 'cor:010', name: 'cor:010', role: 'spec', nodeType: 'info', tags: ['spec'], content: 'Draft.',
    } });
    await edgeFrom010To(target.id);
    const source = await db.node.findFirstOrThrow({ where: { memoryId: draft.id, loc: 'pas:010' } });
    await db.node.update({ where: { id: source.id }, data: { mintedAt: new Date(), mintedByInfo: 'test', mintedRevNo: 1, mintedHash: 'h', contentRevSeq: 1 } });
    expect((await mint(true)).blockers.filter((b: { kind: string }) => b.kind === 'CITES_UNMINTED')).toEqual([]);
    await db.node.update({ where: { id: source.id }, data: { contentRevSeq: 2 } });
    expect((await mint(true)).blockers).toContainEqual(expect.objectContaining({
      kind: 'CITES_UNMINTED', loc: 'pas:010', targetLoc: `hrn:node:${other.urn}:cor:010`,
    }));
  });

  it('blocks uniformly, revealing nothing, on edges into a memory the caller cannot read', async () => {
    await db.orgMember.create({ data: { organizationId: org.id, userId: outsider.id, role: 'READER' } });
    const hidden = await db.memory.create({ data: {
      id: generateId(), urn: `${org.urn}:outsiders-draft`, name: 'outsiders-draft', class: 'private',
      organizationId: org.id, userId: outsider.id,
    } });
    const placeholder = await db.node.create({ data: {
      id: generateId(), memoryId: hidden.id, loc: 'pas:900', name: 'pas:900', role: 'spec', nodeType: 'info', isPlaceholder: true,
    } });
    const deleted = await db.node.create({ data: {
      id: generateId(), memoryId: hidden.id, loc: 'pas:901', name: 'pas:901', role: 'spec', nodeType: 'info', deletedAt: new Date(),
    } });
    const written = await db.node.create({ data: {
      id: generateId(), memoryId: hidden.id, loc: 'pas:902', name: 'pas:902', role: 'spec', nodeType: 'info', content: 'Written.',
    } });
    await edgeFrom010To(placeholder.id);
    await edgeFrom010To(deleted.id);
    await edgeFrom010To(written.id);
    // (@codex P2 on #1462) Every edge into the unreadable memory blocks the
    // same way, whatever its target's state, named only by its target id.
    const blockers = (await mint(true)).blockers;
    expect(blockers.map((b) => [b.rule, b.targetLoc]).sort()).toEqual(
      [placeholder.id, deleted.id, written.id].map((t) => ['MISSING', t]).sort(),
    );
    expect(JSON.stringify(blockers)).not.toMatch(/pas:90[012]/);
  });
});

describe('mintSpecCorpus: pending edges are references too (@codex P2s on #1462)', () => {
  const pendingFrom = async (loc: string, targetId: string, name = 'depends-on') => {
    const source = await db.node.findFirstOrThrow({ where: { memoryId: draft.id, loc } });
    await db.pendingEdge.create({ data: { id: generateId(), sourceId: source.id, targetId, name } });
  };

  it('blocks on an unresolved pending edge, and a real run refuses', async () => {
    await pendingFrom('pas:010:01', 'pas:099');
    expect((await mint(true)).blockers).toEqual([
      expect.objectContaining({ kind: 'UNRESOLVED_REFERENCE', loc: 'pas:010:01', rule: 'MISSING', targetLoc: 'pas:099' }),
    ]);
    expect(await codeOf(mint())).toBe('SPEC_CORPUS_MINT_BLOCKED');
    expect(await stateOf()).toBe('DRAFT');
  });

  it('never reads an unresolved target as a node id, even when it equals one', async () => {
    const written = await db.node.findFirstOrThrow({ where: { memoryId: draft.id, loc: 'pas:010' } });
    await pendingFrom('pas:010:01', written.id);
    expect((await mint(true)).blockers).toEqual([
      expect.objectContaining({ kind: 'UNRESOLVED_REFERENCE', rule: 'MISSING', targetLoc: written.id }),
    ]);
  });

  it('never lets an unreadable memory decide a stable pending edge (@codex P1 on #1462)', async () => {
    await db.orgMember.create({ data: { organizationId: org.id, userId: outsider.id, role: 'READER' } });
    const hidden = await db.memory.create({ data: {
      id: generateId(), urn: `${org.urn}:outsiders-specs`, name: 'outsiders-specs', class: 'private',
      organizationId: org.id, userId: outsider.id,
    } });
    const target = await db.node.create({ data: {
      id: generateId(), memoryId: hidden.id, loc: 'pas:700', name: 'pas:700', role: 'spec', nodeType: 'info', isPlaceholder: true,
    } });
    await pendingFrom('pas:010:01', pendingEdgeStableTargetKey(target.id));
    const asPlaceholder = (await mint(true)).blockers;
    await db.node.update({ where: { id: target.id }, data: { isPlaceholder: false, content: 'Written.' } });
    const asWritten = (await mint(true)).blockers;
    await db.node.update({ where: { id: target.id }, data: { deletedAt: new Date() } });
    const asDeleted = (await mint(true)).blockers;
    expect(asPlaceholder).toEqual(asWritten);
    expect(asDeleted).toEqual(asWritten);
    expect(JSON.stringify(asWritten)).not.toContain('pas:700');
    // ...but the pending relationship still blocks, whatever the target's state (@codex P2 on #1462).
    expect(asWritten).toEqual([expect.objectContaining({
      kind: 'UNRESOLVED_REFERENCE', loc: 'pas:010:01', rule: 'MISSING', targetLoc: pendingEdgeStableTargetKey(target.id),
    })]);
    expect(await codeOf(mint())).toBe('SPEC_CORPUS_MINT_BLOCKED');
  });

  it('decodes a stable key: skipped for a written spec, PLACEHOLDER for a placeholder, MISSING once deleted', async () => {
    const reserved = await resolvers.Mutation.reserveSpecCitation(null, { memoryRef: draft.id, loc: 'pas:020' }, as());
    const written = await db.node.findFirstOrThrow({ where: { memoryId: draft.id, loc: 'pas:010' } });
    const gone = await spec('pas:030', 'Soon deleted.');
    await db.node.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });
    await pendingFrom('pas:010:01', pendingEdgeStableTargetKey(reserved.id));
    await pendingFrom('pas:010:01', pendingEdgeStableTargetKey(written.id), 'refines');
    await pendingFrom('pas:010:01', pendingEdgeStableTargetKey(gone.id), 'replaces');
    const unresolved = await allUnresolved(null, { memoryRef: draft.id }, as());
    expect(unresolved.map((r) => [r.field, r.text, r.targetLoc, r.reason])).toEqual(expect.arrayContaining([
      ['pendingEdge', 'depends-on', 'pas:020', 'PLACEHOLDER'],
      ['pendingEdge', 'replaces', 'pas:030', 'MISSING'],
    ]));
    expect(unresolved.filter((r) => r.field === 'pendingEdge')).toHaveLength(2);
  });
});

describe('mintSpecCorpus: report-only items (#1448)', () => {
  it('lists stale abstracts without blocking while #1408 is pending, and groups open questions by decider', async () => {
    await spec('pas:090', 'New body.', { abstract: 'Summary of an older body.', abstractOriginHash: computeContentHash('Old body.') });
    await spec('pas:091', [
      '## Open Questions, Need Ruling', '',
      '- **Log out asks first?** Duygu decides.',
      '- **Which help centre?** Duygu decides.',
      '- **Nobody owns this?** Still open.',
    ].join('\n'));

    const report = await mint(true);
    expect(report.staleAbstracts.map((s) => s.loc)).toEqual(['pas:090']);
    expect(report.staleAbstractsBlock).toBe(false);
    expect(report.blockers).toEqual([]);
    expect(report.openQuestions).toEqual([
      { decider: 'Duygu', questions: [
        { loc: 'pas:091', question: 'Log out asks first?' },
        { loc: 'pas:091', question: 'Which help centre?' },
      ] },
      { decider: null, questions: [{ loc: 'pas:091', question: 'Nobody owns this?' }] },
    ]);
    // Report-only items never stop a mint.
    expect((await mint()).minted).toBe(true);
  });
});

describe('mintSpecCorpus: stale abstracts cover every node in mint scope (#3436, ruling 0215)', () => {
  const stale = { abstract: 'Summary of an older body.', abstractOriginHash: computeContentHash('Old body.') };
  const plain = (loc: string, extra: Record<string, unknown> = {}) => db.node.create({
    data: { id: generateId(), memoryId: draft.id, loc, name: loc, content: 'New body.', nodeType: 'info', tags: ['facts'], ...extra },
  });

  it('counts a stale abstract on a node with no spec marker and a non-citation loc (variant B)', async () => {
    await plain('office-facts', stale);
    await plain('fresh-facts', { abstract: 'Summary of the current body.', abstractOriginHash: computeContentHash('New body.') });
    const report = await mint(true);
    expect(report.staleAbstracts.map((s) => s.loc)).toEqual(['office-facts']);
    // Report-only: it never blocks (cor:dmo:120:07), and the open-question scan keeps its spec-shaped scope.
    expect(report.blockers).toEqual([]);
    expect((await mint()).minted).toBe(true);
  });

  it('still counts the spec-shaped stale node, and a minted unchanged node leaves the count (ruling 0215)', async () => {
    await spec('pas:090', 'New body.', stale);
    await plain('office-facts', stale);
    expect((await mint(true)).staleAbstracts.map((s) => s.loc).sort()).toEqual(['office-facts', 'pas:090']);
    await mint();
    expect((await mint(true)).staleAbstracts).toEqual([]);
  });
});

describe('mintSpecCorpus: who may mint (#1448)', () => {
  it('refuses a reader and conceals the corpus from an outsider, minting nothing', async () => {
    expect(await codeOf(mint(false, reader.id))).not.toBe('NO_ERROR');
    const hidden = await codeOf(mint(false, outsider.id));
    const missing = await codeOf(mint(false, outsider.id, `hrn:mem:${org.urn}:no-such-corpus`));
    expect(hidden).toBe(missing);
    expect(await stateOf()).toBe('DRAFT');
  });

  it('lets the principal of an org-anchored private corpus mint it, and nobody else (@codex P2 on #1462)', async () => {
    const own = await db.memory.create({ data: {
      id: generateId(), urn: `${org.urn}:readers-draft`, name: 'readers-draft', class: 'private',
      organizationId: org.id, userId: reader.id,
    } });
    await db.node.create({ data: {
      id: generateId(), memoryId: own.id, loc: 'pas:010', name: 'pas:010', content: 'Body.', role: 'spec', nodeType: 'info', tags: ['spec'],
    } });
    // An org ADMIN cannot read it, so it is concealed from them.
    const concealed = await codeOf(mint(false, admin.id, own.id));
    expect(concealed).toBe(await codeOf(mint(false, admin.id, `hrn:mem:${org.urn}:no-such-corpus`)));
    // The principal (a READER of the org) mints it.
    expect(await mint(false, reader.id, own.id)).toMatchObject({ minted: true });
  });

  it('mints a memory that was never asked to be a draft: minting is per node (#1591)', async () => {
    const plain = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'plain' }, as());
    await seedRootNode(db, plain.id, 'plain');
    expect(await resolvers.Memory.corpusState({ id: plain.id }, {}, as())).toBe('DRAFT');
    expect(await mint(false, admin.id, plain.id)).toMatchObject({ minted: true, mintedCount: 1 });
    expect(await resolvers.Memory.corpusState({ id: plain.id }, {}, as())).toBe('MINTED');
  });
});

describe('mintSpecCorpus serializes with in-flight node writes (#1448)', () => {
  it('waits for a write holding the memory lock, and judges the corpus as that write left it', async () => {
    let release!: () => void;
    let held!: () => void;
    const lockHeld = new Promise<void>((r) => { held = r; });
    const hold = new Promise<void>((r) => { release = r; });
    // What every node write holds until it commits (writeNodeCore's encryption fence).
    const writer = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM memories WHERE id = ${draft.id} FOR SHARE`;
      held();
      await hold;
      // The write lands a missing reference just before it commits.
      await tx.node.create({ data: {
        id: generateId(), memoryId: draft.id, loc: 'pas:100', name: 'late', role: 'spec', nodeType: 'info', tags: ['spec'],
        content: `Late: hrn:node:${draft.urn}:pas:404.`,
      } });
    }, { timeout: 20_000 });
    await lockHeld;

    const minting = codeOf(mint());
    try {
      await vi.waitFor(async () => {
        const waiting = await db.$queryRaw<Array<{ pid: number }>>`
          SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query LIKE '%FROM memories WHERE id%' AND query LIKE '%FOR UPDATE%'
        `;
        expect(waiting.length).toBeGreaterThan(0);
      }, { timeout: 5_000, interval: 25 });
    } finally {
      release();
    }
    await writer;
    // The mint ran after the write committed, so it saw the missing reference.
    expect(await minting).toBe('SPEC_CORPUS_MINT_BLOCKED');
    expect(await stateOf()).toBe('DRAFT');
  });
});

describe('mintSpecCorpus does not rely on writers taking its fence (@codex P2s on #1462)', () => {
  it('waits for a direct insert that took no memory lock, and judges the corpus as it left it', async () => {
    let release!: () => void;
    let held!: () => void;
    const inserted = new Promise<void>((r) => { held = r; });
    const hold = new Promise<void>((r) => { release = r; });
    // Like a Channel message post: a plain insert, no FOR SHARE on the memory.
    const writer = db.$transaction(async (tx) => {
      await tx.node.create({ data: {
        id: generateId(), memoryId: draft.id, loc: 'pas:100', name: 'late', role: 'spec', nodeType: 'info', tags: ['spec'],
        content: `Late: hrn:node:${draft.urn}:pas:404.`,
      } });
      held();
      await hold;
    }, { timeout: 20_000 });
    await inserted;

    const minting = codeOf(mint());
    try {
      await vi.waitFor(async () => {
        const waiting = await db.$queryRaw<Array<{ pid: number }>>`
          SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query LIKE '%FROM memories WHERE id%' AND query LIKE '%FOR UPDATE%'
        `;
        expect(waiting.length).toBeGreaterThan(0);
      }, { timeout: 5_000, interval: 25 });
    } finally {
      release();
    }
    await writer;
    expect(await minting).toBe('SPEC_CORPUS_MINT_BLOCKED');
    expect(await stateOf()).toBe('DRAFT');
  });

  it('refuses as retryable, minting nothing, while a direct update holds a node of the corpus', async () => {
    let release!: () => void;
    let held!: () => void;
    const updated = new Promise<void>((r) => { held = r; });
    const hold = new Promise<void>((r) => { release = r; });
    const writer = db.$transaction(async (tx) => {
      await tx.node.updateMany({
        where: { memoryId: draft.id, loc: 'pas:010:01' },
        data: { content: `Now cites hrn:node:${draft.urn}:pas:404.` },
      });
      held();
      await hold;
    }, { timeout: 20_000 });
    await updated;

    try {
      expect(await codeOf(mint())).toBe('SPEC_CORPUS_BUSY');
      expect(await stateOf()).toBe('DRAFT');
    } finally {
      release();
    }
    await writer;
    // Once the write lands, the mint judges it.
    expect(await codeOf(mint())).toBe('SPEC_CORPUS_MINT_BLOCKED');
  });
});

describe('an extraction that moves specs out serializes with minting (@codex P2 on #1462)', () => {
  // #5088 F6: this drives the PRODUCT mint (`mintSpecCorpus`), not a hand-written stand-in UPDATE, and it is ordered by
  // queueing, not by a clock. A test transaction holds the memory row; the real mint queues on its `FOR UPDATE`
  // (taken before its 500ms node-lock timeout starts, so nothing runs out while it waits); the extraction then takes
  // the pas:010 subtree rows and queues on the memory `FOR SHARE` behind the mint. The mint is observed blocked by the
  // holder's pid, then the extraction blocked too, before the holder is released. The mint then gets the memory and
  // finds the extraction's rows already held: it must give up with the retryable SPEC_CORPUS_BUSY (the nodes-first
  // ordering the #5063 re-key made a hazard: a bounded refusal, not a deadlock), stamp nothing, and only then does
  // the extraction land.
  it('queues behind a real mint that holds the corpus: the mint refuses BUSY, stamps nothing, the extraction then lands', async () => {
    let release!: () => void;
    let held!: () => void;
    const lockHeld = new Promise<void>((r) => { held = r; });
    const hold = new Promise<void>((r) => { release = r; });
    let holderPid = 0;
    const holder = db.$transaction(async (tx) => {
      [{ pid: holderPid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      await tx.$queryRaw`SELECT id FROM memories WHERE id = ${draft.id} FOR NO KEY UPDATE`;
      held();
      await hold;
    }, { timeout: 20_000 });
    await lockHeld;

    // Backends currently waiting on a lock, by pid (no matching of SQL text, so a reworded product query cannot
    // silently break the observation).
    const waiting = async () => db.$queryRaw<Array<{ pid: number; blockers: number[] }>>`
      SELECT pid, pg_blocking_pids(pid) AS blockers FROM pg_stat_activity
      WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
    let mintPid = 0;
    let mintDoneAt = 0;
    let extractDoneAt = 0;
    let minting!: Promise<string>;
    let extracting!: Promise<string>;
    try {
      minting = codeOf(mint()).then((c) => { mintDoneAt = performance.now(); return c; });
      // The mint is first in the memory row's queue: the one backend the holder blocks. The extraction is only
      // started once it is seen waiting.
      await vi.waitFor(async () => {
        const w = (await waiting()).filter((r) => r.blockers.includes(holderPid));
        expect(w).toHaveLength(1);
        mintPid = w[0].pid;
      }, { timeout: 5_000, interval: 10 });
      const parent = await db.node.findFirstOrThrow({ where: { memoryId: draft.id, loc: 'pas:010' } });
      extracting = codeOf(resolvers.Mutation.extractParentNodeToMemory(
        {}, { parentRef: parent.id, targetUrn: `${org.urn}::extracted-specs`, move: true } as never, as(),
      )).then((c) => { extractDoneAt = performance.now(); return c; });
      // A second backend is now waiting on a lock too, queued behind the mint: the proof the extraction reached a
      // lock a mint holds a place on, with the holder still not released.
      await vi.waitFor(async () => {
        expect((await waiting()).filter((r) => r.pid !== mintPid)).toHaveLength(1);
      }, { timeout: 5_000, interval: 10 });
    } finally {
      release();
    }
    await holder;
    expect(await minting).toBe('SPEC_CORPUS_BUSY');
    expect(await db.node.count({ where: { memoryId: draft.id, mintedAt: { not: null } } })).toBe(0);
    // Ordered after the mint's abort, the extraction is an ordinary edit of the (still unminted) corpus: extract has
    // no draft-only behavior, and today's rules (#1447 §5) do not refuse removing a spec.
    expect(await extracting).toBe('NO_ERROR');
    expect(extractDoneAt).toBeGreaterThan(mintDoneAt);
    expect(await db.node.count({ where: { memoryId: draft.id, deletedAt: null, loc: { startsWith: 'pas:010' } } })).toBe(0);
    expect(await db.node.count({ where: { memoryId: draft.id, mintedAt: { not: null } } })).toBe(0);
  });
});

describe('mintSpecCorpus re-authorizes under the lock (@codex P2 on #1462)', () => {
  it('refuses when the corpus moved to an org the caller cannot manage after the pre-check', async () => {
    const otherOrg = await db.organization.create({ data: { id: generateId(), name: 'Other Org', urn: 'other-mint.example' } });
    // Only a READER there: can still read the corpus, so the read gate alone
    // would not stop the mint; the re-run MANAGE gate must.
    await db.orgMember.create({ data: { organizationId: otherOrg.id, userId: admin.id, role: 'READER' } });
    let fired = false;
    // The org transfer commits between the pre-check and the mint's row lock.
    const racingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === '$transaction' && !fired) {
          return async (...args: unknown[]) => {
            fired = true;
            await db.memory.update({ where: { id: draft.id }, data: { organizationId: otherOrg.id } });
            return (target.$transaction as (...a: unknown[]) => unknown)(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const code = await codeOf(specCorpusMintMutations.mintSpecCorpus(null, { memoryRef: draft.id }, { ...as(), db: racingDb }));
    expect(fired).toBe(true);
    expect(code).not.toBe('NO_ERROR');
    expect(await db.node.count({ where: { memoryId: draft.id, mintedAt: { not: null } } })).toBe(0);
  });
});

describe('Memory.corpusMintedAt is derived from the nodes (#1591)', () => {
  it('is the latest node mint time, whatever the parent carries', async () => {
    expect(await resolvers.Memory.corpusMintedAt({ id: draft.id }, {}, as())).toBeNull();
    await mint();
    const latest = (await db.node.aggregate({ where: { memoryId: draft.id }, _max: { mintedAt: true } }))._max.mintedAt;
    expect(latest).toBeInstanceOf(Date);
    expect(await resolvers.Memory.corpusMintedAt({ id: draft.id }, {}, as())).toEqual(latest);
  });
});

describe('mintSpecCorpus: a text citation into another memory is a CITES_UNMINTED reference (#1594, cor:dmo:120:07)', () => {
  const foreign = async (name: string, loc: string, extra: Record<string, unknown> = {}) => {
    const m = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name }, as());
    const n = await db.node.create({ data: {
      id: generateId(), memoryId: m.id, loc, name: loc, role: 'spec', nodeType: 'info', tags: ['spec'], content: 'Draft.', ...extra,
    } });
    return { m, n, urn: `hrn:node:${m.urn}:${loc}` };
  };
  const cite = async (text: string, field: 'content' | 'abstract' = 'content') => {
    const source = await db.node.findFirstOrThrow({ where: { memoryId: draft.id, loc: 'pas:010:01' } });
    await db.node.update({ where: { id: source.id }, data: { [field]: text } });
  };
  const hiddenMemory = async () => {
    await db.orgMember.create({ data: { organizationId: org.id, userId: outsider.id, role: 'READER' } });
    return db.memory.create({ data: {
      id: generateId(), urn: `${org.urn}:outsiders-specs`, name: 'outsiders-specs', class: 'private',
      organizationId: org.id, userId: outsider.id,
    } });
  };
  const blockersOf = async () => (await mint(true)).blockers;

  it('blocks on content and abstract citing a readable unminted node, naming its canonical URN', async () => {
    const t = await foreign('other-specs', 'cor:010');
    await cite(`See ${t.urn} for the rule.`);
    expect(await blockersOf()).toEqual([expect.objectContaining({ kind: 'CITES_UNMINTED', loc: 'pas:010:01', targetLoc: t.urn })]);
    await cite('Plain.');
    await cite(`See (${t.urn}).`, 'abstract');
    expect(await blockersOf()).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'CITES_UNMINTED', targetLoc: t.urn })]));
  });

  it('finds the URN inside a portal URL and either separator style', async () => {
    const t = await foreign('other-specs', 'cor:010');
    await cite(`[x](https://h/app/u/${t.urn})`);
    expect((await blockersOf()).map((b) => b.targetLoc)).toContain(t.urn);
    await cite(`see hrn:node:${t.m.urn.replace(/^(?:hrn|urn):mem(?:ory)?:/i, '').replace(':', '::')}::cor:010.`);
    expect((await blockersOf()).map((b) => b.targetLoc)).toContain(t.urn);
  });

  it('blocks on a live pending edge with a stable @node-id target into a readable unminted node', async () => {
    const t = await foreign('other-specs', 'cor:010');
    const source = await db.node.findFirstOrThrow({ where: { memoryId: draft.id, loc: 'pas:010:01' } });
    await db.pendingEdge.create({ data: { id: generateId(), sourceId: source.id, targetId: pendingEdgeStableTargetKey(t.n.id), name: 'depends-on' } });
    expect(await blockersOf()).toEqual([expect.objectContaining({ kind: 'CITES_UNMINTED', loc: 'pas:010:01', targetLoc: t.urn })]);
  });

  it('reports nothing for a minted, placeholder or deleted foreign target, or the corpus itself', async () => {
    const minted = await foreign('m-specs', 'cor:010', { mintedAt: new Date(), mintedByInfo: 'test' });
    const ph = await foreign('p-specs', 'cor:010', { isPlaceholder: true, content: null });
    const gone = await foreign('g-specs', 'cor:010', { deletedAt: new Date() });
    await cite(`${minted.urn} ${ph.urn} ${gone.urn} hrn:node:${draft.urn.replace(/^(?:hrn|urn):mem(?:ory)?:/i, '')}:pas:010`);
    expect((await blockersOf()).filter((b) => b.kind === 'CITES_UNMINTED')).toEqual([]);
  });

  it('is no existence oracle: the unreadable-target reports are deep-equal whatever is behind the address', async () => {
    const hidden = await hiddenMemory();
    const n = await db.node.create({ data: {
      id: generateId(), memoryId: hidden.id, loc: 'cor:010', name: 'cor:010', role: 'spec', nodeType: 'info', content: 'Written.',
    } });
    const hurn = hidden.urn.replace(/^(?:hrn|urn):mem(?:ory)?:/i, '');
    const readable = await foreign('open-specs', 'cor:777');
    const orgUrn = org.urn;
    await cite(`hrn:node:${hurn}:cor:010`);
    const existing = await blockersOf();
    await cite(`hrn:node:${hurn}:cor:999`);
    const missingLoc = await blockersOf();
    await cite(`hrn:node:${orgUrn}:no-such-memory:cor:010`);
    const missingMemory = await blockersOf();
    await cite(`hrn:node:${readable.m.urn.replace(/^(?:hrn|urn):mem(?:ory)?:/i, '')}:cor:999`);
    const readableMissing = await blockersOf();
    expect(existing).toEqual([]);
    expect(missingLoc).toEqual(existing);
    expect(missingMemory).toEqual(existing);
    expect(readableMissing).toEqual(existing);
    expect(n.id).toBeTruthy();
  });

  it('gates on the RESOLVED node: a real NODE alias into an unreadable memory reports nothing, into a readable one reports', async () => {
    const t = await foreign('open-specs', 'cor:010');
    const hidden = await hiddenMemory();
    const dest = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'dest-specs' }, as());
    const aliasUrn = `${t.m.urn.replace(/^(?:hrn|urn):mem(?:ory)?:/i, '')}:cor:010`;
    await db.urnAlias.create({ data: {
      urn: aliasUrn, entityType: 'NODE', entityId: t.n.id, reason: 'RENAME', replacedByUrn: `${hidden.urn}:moved:010`,
    } });
    await cite(t.urn);
    // The old address is now only an alias: it must still resolve to the moved node.
    await db.node.update({ where: { id: t.n.id }, data: { memoryId: hidden.id, loc: 'moved:010' } });
    expect((await resolveNodeRef(db, t.urn)).id).toBe(t.n.id);
    expect((await blockersOf()).filter((b) => b.kind === 'CITES_UNMINTED')).toEqual([]);
    expect(JSON.stringify(await blockersOf())).not.toContain('moved:010');
    // Control: the same alias resolving into a readable memory does report.
    await db.node.update({ where: { id: t.n.id }, data: { memoryId: dest.id, loc: 'moved:010' } });
    expect(await blockersOf()).toEqual([expect.objectContaining({
      kind: 'CITES_UNMINTED', loc: 'pas:010:01', targetLoc: `hrn:node:${dest.urn}:moved:010`,
    })]);
  });

  it('aborts the mint on an unexpected resolver failure, but drops the documented refusals (#1594 BLIND P2)', async () => {
    const t = await foreign('other-specs', 'cor:010');
    await cite(`See ${t.urn}, hrn:node:${org.urn}:no-such-memory:cor:010 and hrn:node:${org.urn}::x.`);
    resolverFault.on = true;
    try {
      await expect(mint(true)).rejects.toThrow('simulated resolver outage');
      await expect(mint()).rejects.toThrow('simulated resolver outage');
    } finally { resolverFault.on = false; }
    expect(await stateOf()).toBe('DRAFT');
    expect(await blockersOf()).toEqual([expect.objectContaining({ kind: 'CITES_UNMINTED', targetLoc: t.urn })]);
  });

  it('leaves UNRESOLVED_REFERENCE output unchanged by foreign text citations', async () => {
    const before = await allUnresolved(null, { memoryRef: draft.id }, as());
    const t = await foreign('other-specs', 'cor:010');
    await cite(`See ${t.urn}.`);
    const after = await allUnresolved(null, { memoryRef: draft.id }, as());
    expect(after).toEqual(before);
  });
});
