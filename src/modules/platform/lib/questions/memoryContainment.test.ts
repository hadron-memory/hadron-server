import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { assertMemoriesMayBeRemoved } from '../../../core/lib/memoryRemoval.js';

let memoryIds: string[];

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Cascade', urn: 'containment-6263.example' } });
  memoryIds = [generateId(), generateId()];
  for (const [i, id] of memoryIds.entries()) {
    await db.memory.create({ data: { id, organizationId: org.id, name: `memory-${i}`, urn: `${org.urn}:memory-${i}`, class: 'knowledge' } });
  }
});

const removeBoth = () => db.$transaction(async (tx) => {
  await assertMemoriesMayBeRemoved(tx, memoryIds, 'delete a parent over');
  await tx.memory.deleteMany({ where: { id: { in: memoryIds } } });
});

describe('#6263 question containment across a parent cascade', () => {
  it.each([false, true])('refuses the whole cascade when a %s-deleted question log remains', async (deleted) => {
    const id = generateId();
    await db.node.create({ data: { id, memoryId: memoryIds[1]!, loc: 'questions', name: 'questions', role: 'question.log', ...(deleted ? { deletedAt: new Date() } : {}) } });
    await expect(removeBoth()).rejects.toMatchObject({ extensions: { code: 'QUESTION_CONTAINED' } });
    expect(await db.memory.count({ where: { id: { in: memoryIds } } })).toBe(2);
    expect(await db.node.findUnique({ where: { id } })).not.toBeNull();
  });

  it('allows the cascade when neither memory contains a question', async () => {
    await removeBoth();
    expect(await db.memory.count({ where: { id: { in: memoryIds } } })).toBe(0);
  });
});
