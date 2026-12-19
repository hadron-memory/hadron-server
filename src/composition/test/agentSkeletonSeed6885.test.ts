/**
 * hadron-server#6885: the Agent retrofit no longer imports `chatbot`; it asks `core`'s slot `containerParents` for the
 * parents a chatbot Agent's nodes lack (member `seed`). Three pins: the record `chatbot` fills seeds through the
 * retrofit, a composition with no filler seeds nothing (the stated default, not a failure), and both backfill scripts
 * load the composition, which is what fills the slot in a process that runs them (`pnpm modules:slots` names one that
 * does not).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { coreNeeds, NO_CONTAINER_PARENTS, type ContainerParents } from '../../modules/core/needs.js';
import { chatbotContainerParents } from '../../modules/chatbot/lib/containerParents.js';
import { retrofitAgentSkeletons } from '../../modules/platform/lib/agentSkeleton.js';
import { provideCoreNeeds } from '../hooks.js';

const ORG = 'seed-6885';
let restore: (() => void) | null = null;

function fillWith(parents: ContainerParents): void {
  restore?.();
  restore = coreNeeds.clearForTests();
  provideCoreNeeds();
  coreNeeds.provide('containerParents', 'chatbot', () => parents);
}

async function legacyAgent(): Promise<string> {
  const orgId = (await db.organization.create({ data: { id: generateId(), name: ORG, urn: ORG } })).id;
  const m = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: `${ORG}:a-sys`, name: 'System', class: 'system', acceptsUploads: false, vectorIndexEnabled: false } });
  await db.agent.create({ data: { organizationId: orgId, name: 'a', urn: `${ORG}:a`, systemMemoryId: m.id, visibility: 'ORGANIZATION' } });
  for (const loc of ['conversations:welcome', 'conversations:welcome:greet', 'prompts:welcome:greet']) {
    await db.node.create({ data: { id: generateId(), memoryId: m.id, loc, name: loc, nodeType: 'system', content: `keep ${loc}` } });
  }
  return m.id;
}

beforeEach(async () => { await cleanDb(db); });
afterEach(async () => { restore?.(); restore = null; await cleanDb(db); });

describe('#6885 the Agent retrofit seeds through core\'s containerParents slot', () => {
  it('asks the slot once for the Agent\'s memory and reports what it created', async () => {
    const memoryId = await legacyAgent();
    const asked: string[] = [];
    fillWith({ ...chatbotContainerParents, seed: async (tx, id, by) => { asked.push(id); return chatbotContainerParents.seed(tx, id, by); } });
    const created = (await retrofitAgentSkeletons(db)).find((r) => r.memoryId === memoryId)!.created;
    expect(asked).toEqual([memoryId]);
    expect(created).toEqual(['boot', 'boot:rules', 'processes', 'tasks', 'conversations', 'prompts', 'prompts:welcome']);
    // The parent is a live row, and a second retrofit seeds nothing (idempotent): the slot is asked again and answers none.
    expect(await db.node.count({ where: { memoryId, loc: 'prompts:welcome', deletedAt: null } })).toBe(1);
    const second = (await retrofitAgentSkeletons(db)).find((r) => r.memoryId === memoryId)!.created;
    expect(second).toEqual([]);
    expect(asked).toEqual([memoryId, memoryId]);
  }, 60_000);

  it('with nothing filling the slot the retrofit seeds the skeleton and no chatbot parent, and does not fail', async () => {
    const memoryId = await legacyAgent();
    fillWith(NO_CONTAINER_PARENTS);
    const created = (await retrofitAgentSkeletons(db)).find((r) => r.memoryId === memoryId)!.created;
    expect(created).toEqual(['boot', 'boot:rules', 'processes', 'tasks', 'conversations', 'prompts']);
    expect(await NO_CONTAINER_PARENTS.seed(db, memoryId, null)).toEqual([]);
  }, 60_000);

  it.each(['scripts/backfill-agent-skeleton-3833.ts', 'scripts/backfill-chatbot-ancestors-5390.ts'])('%s loads the composition, which fills the slot', (file) => {
    const src = readFileSync(fileURLToPath(new URL(`../../../${file}`, import.meta.url)), 'utf8');
    expect(src).toMatch(/^import '\.\.\/src\/composition\/hooks\.js';$/m);
  });

  // The bare import is what the scripts rely on: in a module graph nobody has filled, loading `hooks.js` alone fills the
  // slot with chatbot's record. The pin above shows the import, this one shows its effect.
  it('a bare import of the composition fills the slot in a fresh module graph', async () => {
    vi.resetModules();
    try {
      const fresh = await import('../../modules/core/needs.js');
      // `fresh` is the register `hooks.js` fills below: after resetModules both resolve `core/needs.js` to this instance.
      fresh.coreNeeds.clearForTests();
      await import('../hooks.js'); // a new evaluation: resetModules dropped the earlier one
      expect(fresh.coreNeeds.use('containerParents')()).not.toBe(fresh.NO_CONTAINER_PARENTS);
    } finally { vi.resetModules(); }
  }, 60_000);
});
