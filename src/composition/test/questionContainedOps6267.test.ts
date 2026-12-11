/**
 * #6267: the operation a memory-removal door names inside its `QUESTION_CONTAINED` refusal is a complete clause.
 *
 * `platform` renders the refusal as `Removing this memory (<operation>) is refused: ...`, with `<operation>` the string
 * the door passes to `assertMemoryMayBeRemoved` / `assertMemoriesMayBeRemoved`. Before #6267 several of those strings
 * ended on a dangling noun or preposition ("...the corpus holding", "...the App URN over"). The pins:
 *
 * - every production call site of the two asks names its operation from `MEMORY_REMOVAL_OPS`, the one table of the
 *   clauses, and each door names the clause the issue's table gives it (a source scan, so a new door is caught);
 * - each clause renders, through the composed filler, as the complete refusal: same code, no new extension, the
 *   generic withdrawal sentence unchanged, and no clause ending on a dangling word;
 * - one door end to end (`deleteMemory`): a missing memory and a caller who may not delete it are refused as before,
 *   ahead of the question check, and the owner's refusal carries the new clause and removes nothing.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { assertMemoryMayBeRemoved } from '../../modules/core/lib/memoryRemoval.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const ROOT = join(__dirname, '..', '..', '..');
const SRC = join(ROOT, 'src');

/** The issue's table: each door's file, and the complete clause it names (two doors in the App file). */
const EXPECTED: Record<string, string[]> = {
  'src/modules/core/api/graphql/schema/memoryDelete.ts': ['the corpus is deleted'],
  'src/modules/core/controller/operations/erasePersonMemories.ts': ['the owning account is erased'],
  'src/modules/core/controller/operations/mergeMemories.ts': ['the source corpus is merged'],
  'src/modules/core/lib/memoryRemoval.ts': ['the deleted corpus address is reclaimed'],
  'src/modules/platform/api/graphql/schema/resolvers.mutation.agent.ts': ['the agent and its system memory are deleted'],
  'src/modules/platform/api/graphql/schema/resolvers.mutation.app.ts': ['the App URN is reclaimed', 'the App URN is reclaimed'],
  'src/modules/platform/lib/ownerUrnRename.ts': ['a deleted corpus is reclaimed during handle renaming'],
};
const CLAUSES = [...new Set(Object.values(EXPECTED).flat())];

const REFUSAL_TAIL = ' is refused: it would delete, move or merge a question or a question log. '
  + 'Questions are never deleted or moved; a question is withdrawn through its own operation.';

/** A clause may not end on a word that leaves it without its object or verb. */
const DANGLING = /\b(holding|holds|over|of|the|a|an|its|it|out|into|onto|from|to|by|with|for|whose|that|which)$/i;

async function opsTable(): Promise<Record<string, string>> {
  const mod = (await import('../../modules/core/lib/memoryRemoval.js')) as { MEMORY_REMOVAL_OPS?: Record<string, string> };
  return mod.MEMORY_REMOVAL_OPS ?? {};
}

function productionFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'generated' || name === 'node_modules' ? [] : productionFiles(path);
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) && !path.includes(`${join('src', 'shared', 'test')}`) ? [path] : [];
  });
}

/** The operation argument of every production call of the two asks, resolved to its text, per file. */
function callSiteOps(table: Record<string, string>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const call = /\bassertMemor(?:y|ies)MayBeRemoved\(([\s\S]*?)\);/g;
  for (const file of productionFiles(SRC)) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(call)) {
      const before = text.slice(Math.max(0, m.index! - 30), m.index!);
      if (/function\s*$|async\s+function\s*$/.test(before)) continue;
      const args = m[1].trim().replace(/,\s*$/, '');
      const last = args.slice(args.lastIndexOf(',') + 1).trim();
      if (last === 'op') continue; // the cascade forwards its caller's operation
      const literal = /^'([^']*)'$/.exec(last);
      const named = /^MEMORY_REMOVAL_OPS\.(\w+)$/.exec(last);
      const resolved = literal ? `literal:${literal[1]}` : named ? (table[named[1]] ?? `unknown:${named[1]}`) : `unparsed:${last}`;
      (out[relative(ROOT, file)] ??= []).push(resolved);
    }
  }
  return out;
}

describe('every door names a complete clause from the one table', () => {
  it('each production call site of the two asks names its issue-table clause through MEMORY_REMOVAL_OPS', async () => {
    expect(callSiteOps(await opsTable())).toEqual(EXPECTED);
  });

  it('the table holds exactly the clauses of the issue, none ending on a dangling word', async () => {
    const table = await opsTable();
    expect(new Set(Object.values(table))).toEqual(new Set(CLAUSES));
    for (const clause of Object.values(table)) expect(clause, clause).not.toMatch(DANGLING);
  });
});

const tag = `qcops6267-${generateId().slice(-8).toLowerCase()}`;
let n = 0;

async function orgWithMemory(question: boolean): Promise<{ orgId: string; memoryId: string }> {
  const org = await db.organization.create({ data: { name: `${tag}-${++n}`, urn: `${tag}-${n}.example` } });
  const memoryId = generateId();
  await db.memory.create({ data: { id: memoryId, organizationId: org.id, name: 'm', urn: `${org.urn}:m`, class: 'knowledge' } });
  if (question) await db.node.create({ data: { id: generateId(), memoryId, loc: 'questions', name: 'questions', role: 'question.log' } });
  return { orgId: org.id, memoryId };
}

const refusalOf = async (run: () => Promise<unknown>): Promise<{ code?: string; message: string; extensions: Record<string, unknown> }> => {
  try { await run(); } catch (e) {
    const err = e as Error & { extensions?: Record<string, unknown> };
    return { code: err.extensions?.code as string | undefined, message: err.message, extensions: err.extensions ?? {} };
  }
  throw new Error('not refused');
};

afterAll(async () => {
  await db.memory.deleteMany({ where: { urn: { startsWith: tag } } });
  await db.orgMember.deleteMany({ where: { organization: { name: { startsWith: tag } } } });
  await db.organization.deleteMany({ where: { name: { startsWith: tag } } });
  await db.user.deleteMany({ where: { handle: { startsWith: tag } } });
});

describe('each clause renders as the complete refusal, through the composed filler', () => {
  it.each(CLAUSES)('"%s"', async (clause) => {
    const { memoryId } = await orgWithMemory(true);
    const refusal = await refusalOf(() => db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM memories WHERE id = ${memoryId} FOR UPDATE`;
      await assertMemoryMayBeRemoved(tx, memoryId, clause);
    }));
    expect(refusal.code).toBe('QUESTION_CONTAINED');
    expect(refusal.message).toBe(`Removing this memory (${clause})${REFUSAL_TAIL}`);
    // The memory refusal carries no questionLocs today; #6267 adds no extension.
    expect(refusal.extensions).toEqual({ code: 'QUESTION_CONTAINED' });
  });
});

describe('deleteMemory end to end: the refusals ahead of the question check are unchanged', () => {
  const Mutation = resolvers.Mutation as any;
  const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
  const user = async (h: string) => (await db.user.create({ data: { id: generateId(), handle: `${tag}-${h}-${++n}` } })).id;

  it('a missing memory and a non-member are both refused as not found (concealed), and the owner with the new clause', async () => {
    const { orgId, memoryId } = await orgWithMemory(true);
    const owner = await user('owner');
    const stranger = await user('stranger');
    await db.orgMember.create({ data: { organizationId: orgId, userId: owner, role: 'OWNER' } });

    // Both read as on main before #6267: the non-member's refusal is the missing memory's, word for word, so the
    // question check (which runs only after the caller is authorized) discloses nothing about a foreign memory.
    const missing = await refusalOf(() => Mutation.deleteMemory(null, { ref: generateId() }, ctx(owner)));
    expect(missing).toMatchObject({ code: undefined, message: 'MEMORY_NOT_FOUND: nothing found for the given ref.' });
    const foreign = await refusalOf(() => Mutation.deleteMemory(null, { ref: memoryId }, ctx(stranger)));
    expect(foreign).toEqual(missing);

    const held = await refusalOf(() => Mutation.deleteMemory(null, { ref: memoryId }, ctx(owner)));
    expect(held.code).toBe('QUESTION_CONTAINED');
    expect(held.message).toBe(`Removing this memory (the corpus is deleted)${REFUSAL_TAIL}`);
    expect((await db.memory.findUniqueOrThrow({ where: { id: memoryId } })).deletedAt).toBeNull();
  });
});
