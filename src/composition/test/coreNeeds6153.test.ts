/**
 * #6153: what `core` asks of the modules above it (`src/modules/core/needs.ts`), with the filler a server has
 * (`src/composition/hooks.ts`) and with none.
 *
 * Holds what the slot's contract states and the doors rest on: `platform` fills "before a memory is removed"; a
 * memory that contains a question is refused through `core`'s ask exactly as `platform`'s own check refuses it, on
 * the single ask, the cascade and the tombstone reclaim; the slot is required, so a composition that fills nothing
 * does not start and removes no memory (a held tombstone stays); one module answers; and a process that never loaded
 * the composition is refused before it removes anything.
 */
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import {
  assertRequiredNeedsFilled, NeedsNotComposedError, NeedsSlotTakenError, NeedsUnfilledError, uncomposeNeedsForTests, unfilledRequiredNeeds,
} from '../../shared/lib/needs.js';
import { coreNeeds } from '../../modules/core/needs.js';
import { assertMemoriesMayBeRemoved, assertMemoryMayBeRemoved, reclaimTombstonedMemory } from '../../modules/core/lib/memoryRemoval.js';
import { assertNoQuestionMemoryRemoval } from '../../modules/platform/lib/questions/memoryContainment.js';
import { provideCoreNeeds } from '../hooks.js';

const tag = `coreneeds6153-${generateId().slice(-8).toLowerCase()}`;
let restore: (() => void) | null = null;
let n = 0;

async function memory(opts: { question?: boolean; deleted?: boolean } = {}): Promise<string> {
  const org = await db.organization.create({ data: { name: `${tag}-${++n}`, urn: `${tag}-${n}.example` } });
  const id = generateId();
  await db.memory.create({ data: {
    id, organizationId: org.id, name: 'm', urn: `${org.urn}:m`, class: 'knowledge', ...(opts.deleted ? { deletedAt: new Date() } : {}),
  } });
  if (opts.question) await db.node.create({ data: { id: generateId(), memoryId: id, loc: 'questions', name: 'questions', role: 'question.log' } });
  return id;
}

const refusalOf = async (run: () => Promise<unknown>): Promise<{ code?: string; message: string }> => {
  try { await run(); } catch (e) {
    const err = e as Error & { extensions?: { code?: string } };
    return { code: err.extensions?.code, message: err.message };
  }
  throw new Error('not refused');
};
const locked = <T>(memoryId: string, run: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<T>) =>
  db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM memories WHERE id = ${memoryId} FOR UPDATE`;
    return run(tx);
  });
const exists = async (id: string) => (await db.memory.count({ where: { id } })) === 1;

afterEach(() => { restore?.(); restore = null; });
afterAll(async () => {
  await db.memory.deleteMany({ where: { urn: { startsWith: tag } } });
  await db.organization.deleteMany({ where: { name: { startsWith: tag } } });
});

describe('who fills what `core` asks', () => {
  it('the composition names `platform` for the removal of a memory, and fills the slot again after it was emptied', () => {
    expect(coreNeeds.providers()).toEqual({ beforeMemoryRemoved: ['platform'], beforeMemoryReconfigured: ['platform'], ownedNodeFamilies: ['platform'], nodesUsed: ['analytics'], nodesMoved: ['tools/gh'], embeddingSpent: ['billing'], recordedCall: ['team'], urnKinds: ['platform', 'proj'], sharedDataFields: ['platform'], memoryAccessRules: ['platform'] });
    restore = coreNeeds.clearForTests();
    expect(coreNeeds.providers()).toEqual({ beforeMemoryRemoved: [], beforeMemoryReconfigured: [], ownedNodeFamilies: [], nodesUsed: [], nodesMoved: [], embeddingSpent: [], recordedCall: [], urnKinds: [], sharedDataFields: [], memoryAccessRules: [] });
    provideCoreNeeds();
    expect(coreNeeds.providers()).toEqual({ beforeMemoryRemoved: ['platform'], beforeMemoryReconfigured: ['platform'], ownedNodeFamilies: ['platform'], nodesUsed: ['analytics'], nodesMoved: ['tools/gh'], embeddingSpent: ['billing'], recordedCall: ['team'], urnKinds: ['platform', 'proj'], sharedDataFields: ['platform'], memoryAccessRules: ['platform'] });
  });
});

describe('with the composition: a memory that contains a question is held', () => {
  it("the ask refuses with platform's own refusal, word for word", async () => {
    const id = await memory({ question: true });
    const direct = await refusalOf(() => locked(id, (tx) => assertNoQuestionMemoryRemoval(tx, id, 'delete the corpus')));
    const asked = await refusalOf(() => locked(id, (tx) => assertMemoryMayBeRemoved(tx, id, 'delete the corpus')));
    expect(direct.code).toBe('QUESTION_CONTAINED');
    expect(asked).toEqual(direct);
  });

  it('a memory with no question is not held', async () => {
    const id = await memory();
    await expect(locked(id, (tx) => assertMemoryMayBeRemoved(tx, id, 'delete the corpus'))).resolves.toBeUndefined();
  });

  it('the cascade refuses for the one memory among several that holds a question, and removes none', async () => {
    const [plain, held] = [await memory(), await memory({ question: true })];
    const refusal = await refusalOf(() => db.$transaction(async (tx) => {
      await assertMemoriesMayBeRemoved(tx, [plain, held, plain], 'delete a parent over');
      await tx.memory.deleteMany({ where: { id: { in: [plain, held] } } });
    }));
    expect(refusal.code).toBe('QUESTION_CONTAINED');
    expect(await exists(plain)).toBe(true);
    expect(await exists(held)).toBe(true);
  });

  it('the tombstone reclaim refuses a tombstone that holds a question and keeps it; one that holds none is removed', async () => {
    const [held, plain] = [await memory({ question: true, deleted: true }), await memory({ deleted: true })];
    expect((await refusalOf(() => db.$transaction((tx) => reclaimTombstonedMemory(tx, held, [null])))).code).toBe('QUESTION_CONTAINED');
    expect(await exists(held)).toBe(true);
    expect(await db.$transaction((tx) => reclaimTombstonedMemory(tx, plain, [null]))).toBe(true);
    expect(await exists(plain)).toBe(false);
  });
});

describe('with nothing filling the slot (a composition without `platform`)', () => {
  // The slot is required (Holger, 2026-12-08; `cor:dmo:140:04`): an absent module must not mean an absent check. A
  // composition that has not said what protects a memory with a question log removes no memory at all.
  it('does not start: the start check names the slot', () => {
    restore = coreNeeds.clearForTests();
    expect(unfilledRequiredNeeds()).toContain('core.beforeMemoryRemoved');
    expect(() => assertRequiredNeedsFilled()).toThrow(NeedsUnfilledError);
  });

  it('removes no memory: the ask, the cascade and the reclaim are refused, and a held tombstone stays', async () => {
    const [live, held, plain] = [await memory(), await memory({ question: true, deleted: true }), await memory({ deleted: true })];
    restore = coreNeeds.clearForTests();
    await expect(locked(live, (tx) => assertMemoryMayBeRemoved(tx, live, 'delete the corpus'))).rejects.toBeInstanceOf(NeedsUnfilledError);
    await expect(db.$transaction((tx) => assertMemoriesMayBeRemoved(tx, [live], 'delete a parent over'))).rejects.toBeInstanceOf(NeedsUnfilledError);
    await expect(db.$transaction((tx) => reclaimTombstonedMemory(tx, held, [null]))).rejects.toBeInstanceOf(NeedsUnfilledError);
    await expect(db.$transaction((tx) => reclaimTombstonedMemory(tx, plain, [null]))).rejects.toBeInstanceOf(NeedsUnfilledError);
    expect(await exists(held)).toBe(true);
    expect(await exists(plain)).toBe(true);
  });
});

describe('the filler', () => {
  it('is asked with the memory and the words of the operation, and its refusal reaches the caller unchanged', async () => {
    const id = await memory();
    restore = coreNeeds.clearForTests();
    const refusal = new Error('held');
    const asked: string[] = [];
    coreNeeds.provide('beforeMemoryRemoved', 'holder', async (_tx, r) => { asked.push(`${r.memoryId} ${r.op}`); if (r.op === 'delete the corpus') throw refusal; });
    await locked(id, (tx) => assertMemoryMayBeRemoved(tx, id, 'merge out of'));
    await expect(locked(id, (tx) => assertMemoryMayBeRemoved(tx, id, 'delete the corpus'))).rejects.toBe(refusal);
    expect(asked).toEqual([`${id} merge out of`, `${id} delete the corpus`]);
  });

  it('is one module: a second module that provides is refused, so load order never decides who answers', () => {
    expect(() => coreNeeds.provide('beforeMemoryRemoved', 'another', async () => {})).toThrow(NeedsSlotTakenError);
    expect(coreNeeds.providers()).toEqual({ beforeMemoryRemoved: ['platform'], beforeMemoryReconfigured: ['platform'], ownedNodeFamilies: ['platform'], nodesUsed: ['analytics'], nodesMoved: ['tools/gh'], embeddingSpent: ['billing'], recordedCall: ['team'], urnKinds: ['platform', 'proj'], sharedDataFields: ['platform'], memoryAccessRules: ['platform'] });
  });
});

describe('a process that did not load the composition', () => {
  it('is refused before it removes a memory: the ask, the cascade and the reclaim', async () => {
    const [live, tomb] = [await memory({ question: true }), await memory({ question: true, deleted: true })];
    restore = uncomposeNeedsForTests();
    await expect(locked(live, (tx) => assertMemoryMayBeRemoved(tx, live, 'delete the corpus'))).rejects.toBeInstanceOf(NeedsNotComposedError);
    await expect(db.$transaction((tx) => assertMemoriesMayBeRemoved(tx, [live], 'delete a parent over'))).rejects.toBeInstanceOf(NeedsNotComposedError);
    await expect(db.$transaction((tx) => reclaimTombstonedMemory(tx, tomb, [null]))).rejects.toBeInstanceOf(NeedsNotComposedError);
    // `core`'s own slot refuses under its own name. Through a door the database client refuses sooner, at the
    // door's first statement (`shared/integrations/db/needs.ts`); either way nothing was removed.
    expect(() => coreNeeds.use('beforeMemoryRemoved')).toThrow(expect.objectContaining({ name: 'NeedsNotComposedError', slot: 'core.beforeMemoryRemoved' }));
    restore();
    restore = null;
    expect(await exists(tomb)).toBe(true);
  });
});
