/**
 * #6153: `core`'s effect slot `embeddingSpent` (`src/modules/core/needs.ts`), announced by
 * `core/lib/embedding/spent.ts` from the embedding job.
 *
 * Before the slot, the job called `billing`'s `recordLlmUsage` directly. Now it announces the spend, and `billing` fills
 * the slot with the same record (`billing/lib/metering/embeddingSpend.ts`). This file holds what the contract states:
 *
 * - the composition fills it with `billing`'s filler; with nothing filling it the stated default records nothing and
 *   the embedding goes on;
 * - the job announces once, after the marker cleared, with the spend as it was recorded before, and AWAITS the filler;
 * - the reader adds no error handling: a filler that rejects reaches the job's own error handling, as a rejection of the
 *   direct call did (the outcome is the transient failure).
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { coreNeeds, type EmbeddingSpend } from '../../modules/core/needs.js';
import { embedNode } from '../../modules/core/jobs/embedNodes.js';
import { recordEmbeddingSpend } from '../../modules/billing/lib/metering/embeddingSpend.js';
import { provideCoreNeeds } from '../hooks.js';

const vector = Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0));
const client = { provider: 'fake', model: 'spent6153', dim: 768, embed: vi.fn(async (texts: string[]) => texts.map(() => vector)) };

let memoryId: string;
let organizationId: string;
let nodeId: string;
let restore: (() => void) | null = null;

/** Replace the slot's filler (keeping every other slot as the setup filled it); none leaves its stated default. */
function fillSpent(filler?: (db: unknown, spend: EmbeddingSpend) => Promise<unknown>): void {
  const keep = {
    beforeMemoryRemoved: coreNeeds.use('beforeMemoryRemoved'),
    beforeMemoryReconfigured: coreNeeds.use('beforeMemoryReconfigured'),
    ownedNodeFamilies: coreNeeds.use('ownedNodeFamilies'),
  };
  restore = coreNeeds.clearForTests();
  coreNeeds.provide('beforeMemoryRemoved', 'platform', keep.beforeMemoryRemoved);
  coreNeeds.provide('beforeMemoryReconfigured', 'platform', keep.beforeMemoryReconfigured);
  coreNeeds.provide('ownedNodeFamilies', 'platform', keep.ownedNodeFamilies);
  if (filler) coreNeeds.provide('embeddingSpent', 'recorder', filler);
}

const spends = () => db.usageEvent.findMany({ where: { type: 'embedding' } });
const row = () => db.node.findUniqueOrThrow({ where: { id: nodeId } });

beforeEach(async () => {
  vi.clearAllMocks();
  await cleanDb(db);
  const made = await createDbOrgAndGraph(db, { orgName: 'spent6153', graphName: 'spent6153/g' });
  memoryId = made.graph.id;
  organizationId = made.org.id;
  await db.memory.update({ where: { id: memoryId }, data: { vectorIndexEnabled: true, embeddingSource: 'contentChunks', chunkTokens: 1, chunkOverlap: 0, forceFixedSize: true } });
  nodeId = generateId();
  await db.node.create({ data: { id: nodeId, memoryId, loc: 'target', name: 't', content: 'abcd'.repeat(3), embeddingPendingAt: new Date(), embeddingWorkToken: randomUUID() } });
});

afterEach(() => { restore?.(); restore = null; });

describe('who fills it', () => {
  it("the composition fills it with billing's own record of the spend", () => {
    expect(coreNeeds.providers().embeddingSpent).toEqual(['billing']);
    restore = coreNeeds.clearForTests();
    expect(coreNeeds.providers().embeddingSpent).toEqual([]);
    provideCoreNeeds();
    expect(coreNeeds.use('embeddingSpent')).toBe(recordEmbeddingSpend);
  });

  it('with nothing filling it, the stated default records nothing and the embedding goes on', async () => {
    fillSpent();
    expect(await embedNode(db, nodeId, undefined, client)).toBe('embedded');
    expect(await spends()).toEqual([]);
    expect(await row()).toMatchObject({ embeddingPendingAt: null, embeddingError: null });
  });
});

describe('at the embedding job', () => {
  it('announces once, after the marker cleared, with the spend, and waits for the filler', async () => {
    const seen: Array<{ db: unknown; spend: EmbeddingSpend; pendingAtCall: Date | null }> = [];
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    fillSpent(async (d, spend) => {
      seen.push({ db: d, spend, pendingAtCall: (await row()).embeddingPendingAt });
      await held;
    });
    let answered = false;
    const embedding = embedNode(db, nodeId, undefined, client).then((o) => { answered = true; return o; });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(answered).toBe(false);
    release();
    expect(await embedding).toBe('embedded');
    expect(seen[0].db).toBe(db);
    expect(seen[0].pendingAtCall).toBeNull();
    expect(seen[0].spend).toEqual({ nodeId, nodeLoc: 'target', memoryId, organizationId, provider: 'fake', model: 'spent6153', tokensIn: 3 });
  });

  it("billing's filler records the unit the job recorded before", async () => {
    expect(await embedNode(db, nodeId, undefined, client)).toBe('embedded');
    const [unit] = await spends();
    expect(unit).toMatchObject({ type: 'embedding', nodeId, nodeLoc: 'target', memoryId, organizationId, provider: 'fake', model: 'spent6153', tokensIn: 3, tokensOut: 0, keyOwnerType: 'HADRON_SERVER' });
  });

  it('adds no error handling: a filler that rejects reaches the job, as a rejection of the direct call did', async () => {
    fillSpent(async () => { throw new Error('spend record failed'); });
    // The job's catch takes it: the outcome is the transient failure (its reschedule is guarded on the work token the
    // cleared marker already replaced, so the row is left as cleared, as a rejection of the direct call left it).
    expect(await embedNode(db, nodeId, undefined, client)).toBe('failed-transient');
    expect(await spends()).toEqual([]);
  });
});
