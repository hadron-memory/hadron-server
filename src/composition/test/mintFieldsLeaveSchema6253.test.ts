/**
 * #6253 (remove minting, slice 3): the mint fields leave the GraphQL schema and resolvers. The five `nodes`
 * mint columns and their rows stay until slice 4 (#6254).
 *
 * 1. Schema diff: main's coordinates at 12a439c9ca (frozen in `__fixtures__/`) minus the live schema's are
 *    EXACTLY the removed names below, so nothing else leaves by accident (gate delta 3). A later issue that
 *    removes other names adds them to LATER_REMOVALS with its number; it never edits REMOVED_6253.
 * 2. An older installed client that still selects a removed field gets a GraphQL validation error.
 * 3. Done-when grep (gate delta 5) over `typeDefs.ts` and every `src/**\/*.graphql`, plus the readers the
 *    inventory names (`mintedSql`, the render `Mint:` line).
 * 4. Persisted state (gate delta 4): a node whose mint columns are set reads, filters and updates as any other,
 *    and the columns are left as they were.
 */
import { readFile, readdir } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSchema, parse, validate } from 'graphql';
import { beforeEach, describe, expect, it } from 'vitest';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, seedRootNode } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { schemaCoordinates } from './schemaCoordinates6253.js';

const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = resolve(here, '../..');

/** Every coordinate #6253 removes: gate inventory rows 1-12 (the mutations left in #6252, slice 1). */
const REMOVED_6253 = [
  'CorpusState',
  'CorpusState.DRAFT',
  'CorpusState.MINTED',
  'Memory.corpusMintedAt',
  'Memory.corpusState',
  'Mutation.moveNode(requireUnminted:)',
  'Node.mintStatus',
  'NodeFilter.minted',
  'NodeMintStatus',
  'NodeMintStatus.hash',
  'NodeMintStatus.minted',
  'NodeMintStatus.mintedAt',
  'NodeMintStatus.mintedBy',
  'NodeMintStatus.mintedByInfo',
  'NodeMintStatus.revision',
  'SpecCorpusMintReport',
  'SpecCorpusMintReport.blockers',
  'SpecCorpusMintReport.dryRun',
  'SpecCorpusMintReport.memoryId',
  'SpecCorpusMintReport.mintLocs',
  'SpecCorpusMintReport.minted',
  'SpecCorpusMintReport.mintedCount',
  'SpecCorpusMintReport.openQuestions',
  'SpecCorpusMintReport.remintLocs',
  'SpecCorpusMintReport.remintedCount',
  'SpecCorpusMintReport.staleAbstracts',
  'SpecCorpusMintReport.staleAbstractsBlock',
  'SpecCorpusMintReport.unresolvedFeedback',
  'SpecDocumentEntry.mintStatus',
  'SpecMintFinding',
  'SpecMintFinding.kind',
  'SpecMintFinding.loc',
  'SpecMintFinding.message',
  'SpecMintFinding.rule',
  'SpecMintFinding.targetLoc',
  'SpecMintFindingKind',
  'SpecMintFindingKind.CITES_UNMINTED',
  'SpecMintFindingKind.LINT',
  'SpecMintFindingKind.NOT_APPROVED',
  'SpecMintFindingKind.PLACEHOLDER',
  'SpecMintFindingKind.STALE_ABSTRACT',
  'SpecMintFindingKind.TAMPERED',
  'SpecMintFindingKind.UNRESOLVED_REFERENCE',
  'SpecOpenQuestion',
  'SpecOpenQuestion.loc',
  'SpecOpenQuestion.question',
  'SpecOpenQuestionGroup',
  'SpecOpenQuestionGroup.decider',
  'SpecOpenQuestionGroup.questions',
];

/** Coordinates later issues removed from the schema, each under its issue number. Empty today. */
const LATER_REMOVALS: Record<string, readonly string[]> = {};

/** The removed names as words, for the Done-when grep (unrelated "mint" — tokens, runs, keys — is not listed). */
const REMOVED_WORDS = /\b(?:mintStatus|NodeMintStatus|CorpusState|corpusState|corpusMintedAt|SpecCorpusMintReport|SpecMintFinding\w*|SpecOpenQuestion\w*|requireUnminted|mintMemoryNodes|mintSpecCorpus|CITES_UNMINTED|mintedSql|mintedPrismaWhere)\b/;

describe('#6253 the mint fields leave the schema', () => {
  it('removes exactly the inventory names from main\'s schema, and nothing else', async () => {
    const frozen = (await readFile(resolve(here, '__fixtures__/schemaCoordinates6253.main-12a439c9ca.txt'), 'utf8'))
      .split('\n').filter(Boolean);
    const live = new Set(schemaCoordinates(typeDefs));
    const later = new Set(Object.values(LATER_REMOVALS).flat());
    const gone = frozen.filter((c) => !live.has(c) && !later.has(c));
    expect(gone).toEqual([...REMOVED_6253].sort());
  });

  it('answers an installed client that still selects a removed field with a validation error', () => {
    const schema = buildSchema(typeDefs);
    const old = [
      '{ node(ref: "x") { mintStatus { minted } } }',
      '{ memory(ref: "x") { corpusState corpusMintedAt } }',
      '{ findNodes(filter: { minted: false }) { nodes { id } } }',
      'mutation { moveNode(sourceRef: "x", targetUrn: "y", requireUnminted: true) { id } }',
    ];
    for (const q of old) {
      const errors = validate(schema, parse(q));
      expect(errors.length, q).toBeGreaterThan(0);
      expect(errors.map((e) => e.message).join(' '), q).toMatch(/Cannot query field|Field "minted" is not defined|Unknown argument "requireUnminted"|Unknown type/);
    }
    // The same reads without the removed names still validate.
    expect(validate(schema, parse('{ node(ref: "x") { approvalStatus { state } } }'))).toEqual([]);
  });

  it('leaves no removed name in typeDefs.ts or any .graphql file, and no mint reader in retrieval or the renderer', async () => {
    const offenders: string[] = [];
    async function walk(dir: string): Promise<void> {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = resolve(dir, entry.name);
        if (entry.isDirectory()) await walk(path);
        else if (entry.name.endsWith('.graphql') && REMOVED_WORDS.test(await readFile(path, 'utf8'))) offenders.push(relative(srcRoot, path).split(sep).join('/'));
      }
    }
    await walk(srcRoot);
    if (REMOVED_WORDS.test(typeDefs)) offenders.push('composition/api/graphql/schema/typeDefs.ts');
    // The minted filter's three readers (gate inventory row 7); nodeApproval.ts held the two helpers.
    for (const file of ['modules/core/lib/retrieval/postgres.ts', 'modules/core/lib/retrieval/provider.ts', 'modules/core/api/graphql/schema/resolvers.query.node.ts']) {
      if (/\bminted\b|mintedSql|mintedPrismaWhere/.test(await readFile(resolve(srcRoot, file), 'utf8'))) offenders.push(file);
    }
    if (/mintedSql|mintedPrismaWhere/.test(await readFile(resolve(srcRoot, 'modules/core/lib/nodeApproval.ts'), 'utf8'))) offenders.push('modules/core/lib/nodeApproval.ts');
    const render = await readFile(resolve(srcRoot, 'modules/specs/lib/specDocument/render.ts'), 'utf8');
    if (/\bminted\b|Mint:/.test(render)) offenders.push('modules/specs/lib/specDocument/render.ts');
    expect(offenders).toEqual([]);
  });
});

describe('#6253 the mint columns stay, unread by the schema', () => {
  let admin: { id: string };
  let memory: { id: string };
  const as = (): Context => ({ db, userId: admin.id, roles: [] });
  const minted = { mintedAt: new Date('2026-10-01T00:00:00.000Z'), mintedBy: 'u-historic', mintedByInfo: 'backfill', mintedRevNo: 1, mintedHash: 'h-historic' };

  beforeEach(async () => {
    await cleanDb(db);
    const org = await db.organization.create({ data: { id: generateId(), name: 'Mint Columns Org', urn: 'mintcols6253.example' } });
    admin = await db.user.create({ data: { githubId: 625301, githubUsername: 'mintcols-admin', handle: 'mintcols-admin', roles: [] } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
    memory = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'specs' }, as());
    await seedRootNode(db, memory.id, 'specs');
  });

  it('reads, finds and updates a node that carries a historical mint record, and leaves the record alone', async () => {
    const node = await db.node.create({ data: {
      id: generateId(), memoryId: memory.id, loc: 'cols:010', name: 'cols:010', content: 'Historic body.', nodeType: 'info', ...minted,
    } });

    const read = await resolvers.Query.node(null, { ref: node.id }, as());
    expect(read?.id).toBe(node.id);

    const found = await resolvers.Query.findNodes(null, { filter: { memoryRefs: [memory.id], locPrefix: 'cols' } }, as());
    expect(found.hits.map((hit: { node: { id: string } }) => hit.node.id)).toContain(node.id);

    await resolvers.Mutation.updateNode(null, { input: { ref: node.id, content: 'Edited body.' } }, as());
    const after = await db.node.findUniqueOrThrow({ where: { id: node.id } });
    expect(after.content).toBe('Edited body.');
    expect({ mintedAt: after.mintedAt, mintedBy: after.mintedBy, mintedByInfo: after.mintedByInfo, mintedRevNo: after.mintedRevNo, mintedHash: after.mintedHash }).toEqual(minted);
  });
});
