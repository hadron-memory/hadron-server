/** #1591: per-node minting, its status reads and the backfill; #6210: minted-spec permanence in force again, per node. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, seedRootNode } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import {
  isMintedSpecPermanenceEnforced, lockMintedSpecsIn, lockMintedSpecUnmarks, mintedSpecLocsIn,
} from './mintedSpecPermanence.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../tools/gh/integrations/github/mirrorNodeMove.js', () => ({
  mirrorNodeMoveToGit: vi.fn().mockResolvedValue(undefined),
}));

let admin: { id: string };
let writer: { id: string };
let reader: { id: string };
let org: { id: string; urn: string };
let memory: { id: string; urn: string };

type Finding = { kind: string; loc: string };
const as = (userId = admin.id): Context => ({ db, userId, roles: [] });
const spec = (loc: string, extra: Record<string, unknown> = {}) => db.node.create({
  data: { id: generateId(), memoryId: memory.id, loc, name: loc, content: `Body of ${loc}.`, role: 'spec', nodeType: 'info', tags: ['spec'], ...extra },
});
const mint = (dryRun = false, userId = admin.id, memoryRef = memory.id) =>
  resolvers.Mutation.mintMemoryNodes(null, { memoryRef, dryRun }, as(userId));
const approveAll = (userId = admin.id) =>
  resolvers.Mutation.approveMemoryNodes(null, { memoryRef: memory.id }, as(userId));
const codeOf = async (p: Promise<unknown>) => {
  try { await p; return 'NO_ERROR'; } catch (e) {
    return e instanceof GraphQLError ? String(e.extensions.code) : (e as Error).message;
  }
};
const rowOf = (id: string) => db.node.findUniqueOrThrow({ where: { id } });
const mintStatusOf = async (id: string) => resolvers.Node.mintStatus(await rowOf(id), {}, as());

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'Mint Org', urn: 'mint1591.example' } });
  admin = await db.user.create({ data: { githubId: 159201, githubUsername: 'mint-admin', handle: 'mint-admin', roles: [] } });
  writer = await db.user.create({ data: { githubId: 159202, githubUsername: 'mint-writer', roles: [] } });
  reader = await db.user.create({ data: { githubId: 159203, githubUsername: 'mint-reader', roles: [] } });
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: admin.id, role: 'ADMIN' },
    { organizationId: org.id, userId: writer.id, role: 'CONTRIBUTOR' },
    { organizationId: org.id, userId: reader.id, role: 'READER' },
  ] });
  memory = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'specs' }, as());
  await seedRootNode(db, memory.id, 'specs');
});

describe('mintMemoryNodes (#1591)', () => {
  it('blocks every unapproved node, then mints them all with their revision and approval hash', async () => {
    const a = await spec('pas:010');
    const b = await spec('pas:010:01');
    const dry = await mint(true);
    expect(dry.blockers.filter((f: Finding) => f.kind === 'NOT_APPROVED').map((f: Finding) => f.loc).sort())
      .toEqual(['pas:010', 'pas:010:01', 'specs'].sort());
    expect(await codeOf(mint())).toBe('SPEC_CORPUS_MINT_BLOCKED');

    await approveAll();
    const done = await mint();
    expect(done).toMatchObject({ minted: true, mintedCount: 3, blockers: [] });
    expect(done.mintLocs).toEqual(['pas:010', 'pas:010:01', 'specs']);
    for (const id of [a.id, b.id]) {
      const row = await rowOf(id);
      expect(row).toMatchObject({ mintedBy: admin.id, mintedByInfo: null, mintedRevNo: row.revSeq, mintedHash: row.approvalHash });
      expect(row.mintedAt).toBeInstanceOf(Date);
    }
    expect(await mintStatusOf(a.id)).toMatchObject({ minted: true, mintedBy: admin.id, revision: 1 });
    expect(await resolvers.Memory.corpusState({ id: memory.id }, {}, as())).toBe('MINTED');
  });

  it('reports and mints only unminted nodes: an earlier mint is never re-checked', async () => {
    await approveAll();
    await mint();
    // A minted node edited since (no longer approved) and with a lint error
    // (nodeType not info) blocks nothing.
    const old = await db.node.findFirstOrThrow({ where: { memoryId: memory.id, loc: 'specs' } });
    await db.node.update({ where: { id: old.id }, data: { revSeq: { increment: 1 } } });
    await spec('pas:020', { nodeType: 'parent', mintedAt: new Date(), mintedByInfo: 'test', mintedRevNo: 1, mintedHash: 'h' });
    const added = await spec('pas:030');
    const dry = await mint(true);
    expect(dry.mintLocs).toEqual(['pas:030']);
    expect(dry.blockers.map((f: Finding) => [f.kind, f.loc])).toEqual([['NOT_APPROVED', 'pas:030']]);
    await approveAll();
    expect(await mint()).toMatchObject({ mintedCount: 1, mintLocs: ['pas:030'] });
    expect((await rowOf(added.id)).mintedAt).not.toBeNull();
  });

  it('refuses an approval that an edit superseded before the mint', async () => {
    const n = await spec('pas:010');
    await approveAll();
    await resolvers.Mutation.updateSpecNode(null, { input: { memoryRef: memory.id, loc: 'pas:010', content: 'Changed.' } } as never, as());
    const dry = await mint(true);
    expect(dry.blockers).toEqual([expect.objectContaining({ kind: 'NOT_APPROVED', loc: 'pas:010' })]);
    expect((await rowOf(n.id)).mintedAt).toBeNull();
  });

  it('lets any writer mint (ruling 2a) and refuses a reader', async () => {
    await approveAll();
    expect(await codeOf(mint(false, reader.id))).not.toBe('NO_ERROR');
    expect(await mint(false, writer.id)).toMatchObject({ minted: true });
  });

  it('mintSpecCorpus is the same operation', async () => {
    await approveAll();
    expect(await resolvers.Mutation.mintSpecCorpus(null, { memoryRef: memory.id }, as()))
      .toMatchObject({ minted: true, mintedCount: 1 });
  });
});

describe('mint certifies the text it stamps (Atilla, PR #1593)', () => {
  it('refuses TAMPERED when approved text changed outside the revision system; re-approving clears it', async () => {
    const n = await spec('pas:010');
    await approveAll();
    // A direct write: the revision number and the approval both stay put.
    await db.$executeRaw`UPDATE nodes SET content = 'Quietly changed.' WHERE id = ${n.id}`;
    expect((await rowOf(n.id)).approvedRevNo).toBe((await rowOf(n.id)).revSeq);

    const dry = await mint(true);
    expect(dry.blockers).toEqual([expect.objectContaining({ kind: 'TAMPERED', loc: 'pas:010' })]);
    expect(await codeOf(mint())).toBe('SPEC_CORPUS_MINT_BLOCKED');
    expect((await rowOf(n.id)).mintedAt).toBeNull();
    const report = await resolvers.Query.verifyMemoryNodes(null, { memoryRef: memory.id }, as());
    expect(report.problems.map((p: { loc: string; state: string }) => [p.loc, p.state])).toContainEqual(['pas:010', 'TAMPERED']);

    // Approve reconciles the drift into a new revision first, so re-approving
    // approves the changed text, and the mint then stamps exactly that.
    const again = await approveAll();
    expect(again.approved.map((r: { loc: string }) => r.loc)).toEqual(['pas:010']);
    const done = await mint();
    expect(done).toMatchObject({ minted: true, mintLocs: ['pas:010', 'specs'] });
    const row = await rowOf(n.id);
    expect(row.mintedRevNo).toBe(2);
    expect(row.mintedHash).toBe(row.approvalHash);
  });
});

describe('approveMemoryNodes skips unchanged minted nodes (#1591, #1612)', () => {
  it('approves only unminted ones', async () => {
    const minted = await spec('pas:010', { mintedAt: new Date(), mintedByInfo: 'test', mintedRevNo: 1, mintedHash: 'h' });
    await spec('pas:020');
    const result = await approveAll();
    expect(result.approved.map((r: { loc: string }) => r.loc).sort()).toEqual(['pas:020', 'specs']);
    expect((await rowOf(minted.id)).approvedRevNo).toBeNull();
  });
});

describe('re-mint scope (#1612, cor:dmo:120:06)', () => {
  const edit = (loc: string, content: string) =>
    resolvers.Mutation.updateSpecNode(null, { input: { memoryRef: memory.id, loc, content } } as never, as());

  it('puts a minted node edited since into scope: approve, then re-mint keeps the first mint and advances revision and hash', async () => {
    const n = await spec('pas:010');
    await approveAll();
    await mint();
    const first = await rowOf(n.id);
    expect(first.mintedRevNo).toBe(1);

    await edit('pas:010', 'Changed.');
    const dry = await mint(true);
    expect(dry.mintLocs).toEqual([]);
    expect(dry.remintLocs).toEqual(['pas:010']);
    expect(dry.blockers).toEqual([expect.objectContaining({ kind: 'NOT_APPROVED', loc: 'pas:010' })]);
    expect(await codeOf(mint())).toBe('SPEC_CORPUS_MINT_BLOCKED');

    const approved = await approveAll();
    expect(approved.approved.map((r: { loc: string }) => r.loc)).toEqual(['pas:010']);
    const done = await mint(false, writer.id);
    expect(done).toMatchObject({ minted: true, mintedCount: 1, remintedCount: 1, mintLocs: [], remintLocs: ['pas:010'] });

    const again = await rowOf(n.id);
    expect(again.mintedRevNo).toBe(2);
    expect(again.mintedHash).toBe(again.approvalHash);
    expect(again.mintedHash).not.toBe(first.mintedHash);
    expect(again.mintedAt).toEqual(first.mintedAt);
    expect(again.mintedBy).toBe(first.mintedBy);
    expect(again.mintedByInfo).toBe(first.mintedByInfo);
  });

  it('puts a minted node with no recorded minted revision into scope (backfilled corpus, Holger option A)', async () => {
    const backfilled = new Date('2026-05-01T00:00:00.000Z');
    const n = await spec('pas:010', { mintedAt: backfilled, mintedByInfo: 'backfill' });
    const dry = await mint(true);
    expect(dry.remintLocs).toEqual(['pas:010']);
    expect(dry.blockers).toContainEqual(expect.objectContaining({ kind: 'NOT_APPROVED', loc: 'pas:010' }));
    await approveAll();
    await mint();
    const row = await rowOf(n.id);
    expect(row).toMatchObject({ mintedRevNo: row.revSeq, mintedHash: row.approvalHash, mintedByInfo: 'backfill' });
    expect(row.mintedAt).toEqual(backfilled);
  });

  it('leaves a tags-only edit and an unchanged minted node out of scope', async () => {
    const n = await spec('pas:010');
    await approveAll();
    await mint();
    const before = await rowOf(n.id);
    await db.node.update({ where: { id: n.id }, data: { tags: ['spec', 'extra'], revSeq: { increment: 1 } } });
    const dry = await mint(true);
    expect(dry).toMatchObject({ mintLocs: [], remintLocs: [], blockers: [] });
    expect(await mint()).toMatchObject({ minted: false, mintedCount: 0, remintedCount: 0 });
    expect((await rowOf(n.id)).mintedRevNo).toBe(before.mintedRevNo);
  });

  it('reports a new node and a re-mint separately in one run', async () => {
    await spec('pas:010');
    await approveAll();
    await mint();
    await edit('pas:010', 'Changed.');
    await spec('pas:020');
    await approveAll();
    expect(await mint()).toMatchObject({ mintedCount: 2, remintedCount: 1, mintLocs: ['pas:020'], remintLocs: ['pas:010'] });
  });

  it('approveMemoryNodes approves an edited minted node and reports it', async () => {
    await spec('pas:010');
    await approveAll();
    await mint();
    await edit('pas:010', 'Changed.');
    const result = await approveAll();
    expect(result.approved.map((r: { loc: string }) => r.loc)).toEqual(['pas:010']);
  });
});

describe('mint status reads (#1591)', () => {
  it('filters findNodes by minted on the Prisma and SQL paths', async () => {
    await spec('pas:010', { mintedAt: new Date(), mintedByInfo: 'test', properties: { k: 'v' } });
    await spec('pas:020', { properties: { k: 'v' } });
    const locs = async (minted: boolean, viaSql: boolean) => {
      const res = await resolvers.Query.findNodes(null, {
        filter: { memoryRefs: [memory.id], minted, ...(viaSql ? { where: { path: ['k'], eq: 'v' } } : {}) },
        ...(viaSql ? { limit: 1 } : {}),
      }, as());
      return res.hits.map((h: { node: { loc: string } }) => h.node.loc).filter((l: string) => l !== 'specs').sort();
    };
    expect(await locs(true, false)).toEqual(['pas:010']);
    expect(await locs(false, false)).toEqual(['pas:020']);
    // limit 1 in loc order: the SQL page itself must skip the minted pas:010.
    expect(await locs(false, true)).toEqual(['pas:020']);
    expect(await locs(true, true)).toEqual(['pas:010']);
  });

  it('shows the mint line in hadron_get_node', async () => {
    const getLine = async (loc: string) => {
      const mcp = createTestableMcpServer({ userId: admin.id, roles: [], clientId: `user:${admin.id}` });
      const text = await mcp.callToolText('hadron_get_node', { urn: `hrn:node:${memory.urn}:${loc}` });
      return text.split('\n').find((line) => line.startsWith('Minted:'));
    };
    await spec('pas:010');
    expect(await getLine('pas:010')).toBe('Minted: no');
    await approveAll();
    await mint();
    const at = (await db.node.findFirstOrThrow({ where: { memoryId: memory.id, loc: 'pas:010' } })).mintedAt!.toISOString();
    expect(await getLine('pas:010')).toBe(`Minted: r1 at ${at} by hrn:user:mint-admin`);
    const backfilled = new Date('2026-05-01T00:00:00.000Z');
    await spec('pas:020', { mintedAt: backfilled, mintedByInfo: 'backfill' });
    expect(await getLine('pas:020')).toBe(`Minted: at ${backfilled.toISOString()} (backfilled)`);
  });
});

describe('minted-spec permanence is in force again, per node (Holger 2026-12-06 and 07, #6210)', () => {
  /** Approve and mint the whole memory with the real mint. */
  const mintAll = async () => {
    await approveAll();
    await mint();
  };
  // The generic delete follows the governed-node rule first: the spec role is
  // cleared through its own door, and the `spec` tag is what still marks it.
  const deleteSpec = async (id: string) => {
    await db.node.update({ where: { id }, data: { role: null } });
    return codeOf(resolvers.Mutation.deleteNode(null, { nodeRef: id }, as()));
  };

  it('is on by default', () => {
    expect(isMintedSpecPermanenceEnforced()).toBe(true);
  });

  it('refuses to delete a minted spec', async () => {
    const n = await spec('pas:010');
    await mintAll();
    expect(await deleteSpec(n.id)).toBe('SPEC_MINTED_PERMANENT');
    expect((await rowOf(n.id)).deletedAt).toBeNull();
  });

  it('per node: an unminted spec written after the mint is deleted, beside a minted one that is not', async () => {
    const minted = await spec('pas:010');
    await mintAll();
    const draft = await spec('pas:020');
    expect((await rowOf(draft.id)).mintedAt).toBeNull();
    expect(await deleteSpec(draft.id)).toBe('NO_ERROR');
    expect((await rowOf(draft.id)).deletedAt).not.toBeNull();
    expect(await deleteSpec(minted.id)).toBe('SPEC_MINTED_PERMANENT');
  });

  it('what was minted is still minted: a mint record from the months the rule was off protects its spec', async () => {
    const n = await spec('pas:010');
    await mintAll();
    const whileOff = new Date('2026-11-02T10:00:00.000Z');
    await db.node.update({ where: { id: n.id }, data: { mintedAt: whileOff } });
    expect(await deleteSpec(n.id)).toBe('SPEC_MINTED_PERMANENT');
  });

  it('a second mint of the memory keeps the first mint record and protects the spec it mints for the first time', async () => {
    const first = await spec('pas:010');
    await mintAll();
    const firstMint = new Date('2026-11-02T10:00:00.000Z');
    await db.node.update({ where: { id: first.id }, data: { mintedAt: firstMint } });
    const second = await spec('pas:020');
    await mintAll();
    expect((await rowOf(first.id)).mintedAt).toEqual(firstMint);
    expect((await rowOf(second.id)).mintedAt).toBeInstanceOf(Date);
    expect(await deleteSpec(second.id)).toBe('SPEC_MINTED_PERMANENT');
    expect(await deleteSpec(first.id)).toBe('SPEC_MINTED_PERMANENT');
  });

  it('a mint record on a node that is not a spec protects nothing, itself included', async () => {
    const note = await db.node.create({
      data: { id: generateId(), memoryId: memory.id, loc: 'notes', name: 'notes', content: 'A note.', tags: [] },
    });
    const draft = await spec('pas:010');
    await approveAll();
    await mint();
    expect((await rowOf(note.id)).mintedAt).toBeInstanceOf(Date);
    await db.node.update({ where: { id: draft.id }, data: { mintedAt: null, mintedBy: null, mintedRevNo: null, mintedHash: null } });
    expect(await codeOf(resolvers.Mutation.deleteNode(null, { nodeRef: note.id }, as()))).toBe('NO_ERROR');
    expect(await deleteSpec(draft.id)).toBe('NO_ERROR');
  });

  it('each of the three reads answers per node: the minted spec, never the unminted one beside it', async () => {
    const minted = await spec('pas:010');
    await mintAll();
    const draft = await spec('pas:020');
    const unmark = [minted, draft].map((n) => ({ id: n.id, tags: [] as string[], role: null }));
    expect(await db.$transaction(async (tx) => ({
      removal: (await lockMintedSpecsIn(tx, memory.id, [minted.id, draft.id])).map((r) => r.loc),
      unmark: (await lockMintedSpecUnmarks(tx, memory.id, unmark)).map((r) => r.loc),
      memory: await mintedSpecLocsIn(tx, memory.id, { includeTombstones: true }),
    }))).toEqual({ removal: ['pas:010'], unmark: ['pas:010'], memory: ['pas:010'] });
  });

  it('a memory is held while it contains a minted spec, and deleted once it holds only unminted ones', async () => {
    const minted = await spec('pas:010');
    await mintAll();
    await spec('pas:020');
    const del = () => codeOf(resolvers.Mutation.deleteMemory(null, { ref: memory.id }, as()));
    expect(await del()).toBe('SPEC_MINTED_PERMANENT');
    // The minted spec is gone, row and record (a stand-in: no door removes it while the rule is on). Other nodes
    // keep their mint records, and none of them is a spec.
    await db.node.delete({ where: { id: minted.id } });
    expect(await db.node.count({ where: { memoryId: memory.id, mintedAt: { not: null } } })).toBeGreaterThan(0);
    expect(await del()).toBe('NO_ERROR');
  });

  it('a plan asks without a lock: that form answers the same in a read-only transaction, the locking form cannot run there', async () => {
    const n = await spec('pas:010');
    await mintAll();
    const readOnly = <T>(fn: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<T>) =>
      db.$transaction(async (tx) => { await tx.$executeRaw`SET TRANSACTION READ ONLY`; return fn(tx); });
    expect((await readOnly((tx) => lockMintedSpecsIn(tx, memory.id, [n.id], { lock: false }))).map((r) => r.loc))
      .toEqual(['pas:010']);
    await expect(readOnly((tx) => lockMintedSpecsIn(tx, memory.id, [n.id]))).rejects.toMatchObject({ meta: { code: '25006' } });
  });

  describe('a move out of the memory, through planNodeMove and moveNode', () => {
    let dest: { id: string };
    const args = (id: string) => ({ sourceRef: id, targetMemoryRef: dest.id });
    const plan = (id: string) => resolvers.Mutation.planNodeMove(null, args(id), as());
    const move = (id: string) => resolvers.Mutation.moveNode(null, args(id), as());
    beforeEach(async () => {
      dest = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'elsewhere' }, as());
    });

    it('an unminted spec: the plan is made in its read-only transaction and writes nothing, and the move goes through', async () => {
      await spec('pas:010');
      await mintAll();
      const draft = await spec('pas:020');
      const planned = await plan(draft.id);
      expect(planned.nodes.map((p: { id: string }) => p.id)).toEqual([draft.id]);
      expect((await rowOf(draft.id)).memoryId).toBe(memory.id);
      await move(draft.id);
      expect((await rowOf(draft.id)).memoryId).toBe(dest.id);
    });

    it('a minted spec: the plan and the move refuse alike, and the spec stays', async () => {
      const n = await spec('pas:010');
      await mintAll();
      const refused = await move(n.id).catch((e: unknown) => e);
      expect(refused).toMatchObject({ extensions: { code: 'SPEC_MINTED_PERMANENT' } });
      await expect(plan(n.id)).rejects.toMatchObject({
        message: (refused as GraphQLError).message, extensions: (refused as GraphQLError).extensions,
      });
      expect((await rowOf(n.id)).memoryId).toBe(memory.id);
    });
  });
});

describe('the #1591 backfill migration', () => {
  /** The migration's UPDATE statements, run against seeded rows. */
  const backfill = async () => {
    const sql = readFileSync(
      fileURLToPath(new URL('../../../../prisma/migrations/20261001030000_node_minting/migration.sql', import.meta.url)),
      'utf8',
    );
    const statements = sql.split(';').map((s) => s.replace(/--[^\n]*\n/g, '').trim()).filter((s) => s.startsWith('UPDATE'));
    expect(statements).toHaveLength(2);
    for (const statement of statements) await db.$executeRawUnsafe(statement);
  };

  it('mints a never-draft memory at creation, a stamped corpus at its mint, and leaves an unminted draft alone', async () => {
    // #5063 PR 2 dropped the three legacy columns this migration reads. Rebuild that historical shape on
    // this worker's own database for the test (the migration's statements are unqualified and read
    // `memories`), set the stamps by raw SQL, and drop the columns again afterwards.
    await db.$executeRawUnsafe(`ALTER TABLE memories ADD COLUMN corpus_draft BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN corpus_minted_at TIMESTAMP(3), ADD COLUMN corpus_minted_by TEXT`);
    try {
      const created = new Date('2026-01-01T00:00:00.000Z');
      const stampedAt = new Date('2026-06-01T00:00:00.000Z');
      const plain = await spec('pas:010', { createdAt: created });
      const stamped = await db.memory.create({ data: {
        id: generateId(), organizationId: org.id, urn: `${org.urn}:stamped`, name: 'stamped', class: 'knowledge', visibility: 'ORGANIZATION',
      } });
      await db.$executeRaw`UPDATE memories SET corpus_minted_at = '2026-06-01 00:00:00', corpus_minted_by = ${admin.id} WHERE id = ${stamped.id}`;
      const early = await db.node.create({ data: { id: generateId(), memoryId: stamped.id, loc: 'a', name: 'a', createdAt: created } });
      const late = await db.node.create({ data: { id: generateId(), memoryId: stamped.id, loc: 'b', name: 'b', createdAt: new Date('2026-07-01T00:00:00.000Z') } });
      const byClient = await db.memory.create({ data: {
        id: generateId(), organizationId: org.id, urn: `${org.urn}:by-client`, name: 'by-client', class: 'knowledge', visibility: 'ORGANIZATION',
      } });
      await db.$executeRaw`UPDATE memories SET corpus_minted_at = '2026-06-01 00:00:00', corpus_minted_by = 'github:someone' WHERE id = ${byClient.id}`;
      const clientNode = await db.node.create({ data: { id: generateId(), memoryId: byClient.id, loc: 'a', name: 'a' } });
      const draft = await db.memory.create({ data: {
        id: generateId(), organizationId: org.id, urn: `${org.urn}:draft`, name: 'draft', class: 'knowledge', visibility: 'ORGANIZATION',
      } });
      await db.$executeRaw`UPDATE memories SET corpus_draft = true WHERE id = ${draft.id}`;
      const drafted = await db.node.create({ data: { id: generateId(), memoryId: draft.id, loc: 'a', name: 'a' } });

      await backfill();

      expect(await rowOf(plain.id)).toMatchObject({ mintedAt: created, mintedByInfo: 'backfill', mintedBy: null, mintedRevNo: null, mintedHash: null });
      expect(await rowOf(early.id)).toMatchObject({ mintedAt: stampedAt, mintedBy: admin.id, mintedByInfo: null });
      // Added after the corpus was minted: permanent from its creation.
      expect((await rowOf(late.id)).mintedAt).toEqual(new Date('2026-07-01T00:00:00.000Z'));
      expect(await rowOf(clientNode.id)).toMatchObject({ mintedBy: null, mintedByInfo: 'github:someone' });
      expect((await rowOf(drafted.id)).mintedAt).toBeNull();
      // Status reads the backfilled record as minted, with no revision.
      expect(await mintStatusOf(plain.id)).toMatchObject({ minted: true, revision: null, hash: null, mintedByInfo: 'backfill' });
    } finally {
      await db.$executeRawUnsafe('ALTER TABLE memories DROP COLUMN corpus_draft, DROP COLUMN corpus_minted_at, DROP COLUMN corpus_minted_by');
    }
  });
});
