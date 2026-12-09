/**
 * #5256 item 1: which owner is the embedding usage of a USER-TENANT memory in an organization's App recorded for? Answer, pinned
 * here: neither. The unit is attributed by the memory's own organization column (`embedNodes.ts`); a user-tenant row carries none
 * (the person is the tenant, `organization_id` NULL), so the event records no organization and no billable user, only the memory
 * (and node) it embedded. It is never debited (cor:dmo:170:05, NEVER_DEBITED_TYPES), so no ledger of the App's organization or of
 * the person moves. Embedding uses the deployment's own backend (`keyOwnerType: HADRON_SERVER`), not an owner's key.
 * Attributing it to the person or the organization is a separate decision (cor:dmo:170 section 13 item 3), not this pin's.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent, createDbAppMember, createDbOrgAndGraph } from '../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../../platform/test/appWithKey.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { embedNode } from './embedNodes.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const vector = Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0));
const client = { provider: 'fake', model: 'attr5256', dim: 768, embed: vi.fn(async (texts: string[]) => texts.map(() => vector)) };

async function embedded(memoryId: string) {
  await db.memory.update({ where: { id: memoryId }, data: { vectorIndexEnabled: true, embeddingSource: 'contentChunks', chunkTokens: 1, chunkOverlap: 0, forceFixedSize: true } });
  const nodeId = generateId();
  await db.node.create({ data: { id: nodeId, memoryId, loc: 'n', name: 'n', content: 'abcd'.repeat(10), embeddingPendingAt: new Date(), embeddingWorkToken: generateId() } });
  expect(await embedNode(db, nodeId, undefined, client)).toBe('embedded');
  return { nodeId, events: await db.usageEvent.findMany({ where: { type: 'embedding', memoryId } }) };
}

let org: { id: string; urn: string };
beforeEach(async () => {
  vi.clearAllMocks();
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'acme', urn: 'acme' } });
});

describe('#5256 item 1: embedding usage attribution of a user-tenant memory in an org App', () => {
  it('records the memory and the node, no organization and no billable user, never debited', async () => {
    const agent = await db.agent.create({ data: { id: generateId(), name: 'coach', urn: 'acme:coach', organizationId: org.id } });
    const seeded = await createDbAppWithKey(db, 'tutor', org.id);
    await createDbAppAgent(db, seeded.app.id, agent.id);
    const alice = await db.user.create({ data: { githubId: 11, githubUsername: 'alice', handle: 'alice' } });
    await createDbAppMember(db, seeded.app.id, alice.id, 'eater');
    const ctx: Context = { db, userId: alice.id, roles: [] };
    const m = await (resolvers.Mutation.createMemoryInApp as any)(null, { appRef: seeded.app.id, agentRef: agent.id, memoryClass: 'private' }, ctx);
    const memory = await db.memory.findUniqueOrThrow({ where: { id: m.id } });
    expect(memory).toMatchObject({ organizationId: null, ownerUserId: alice.id, userId: alice.id, appUserMemory: true, appId: seeded.app.id });

    const { nodeId, events } = await embedded(m.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      memoryId: m.id, nodeId, type: 'embedding', keyOwnerType: 'HADRON_SERVER',
      organizationId: null, billableUserId: null, // neither the App's organization nor the person
      costMicroCents: null, markupBasisPoints: null, // unpriced and uncharged
    });
    expect(await db.creditLedgerEntry.count()).toBe(0);
  });

  it('contrast: a memory the ORGANIZATION owns records that organization (still never debited)', async () => {
    const { graph } = await createDbOrgAndGraph(db, { orgName: 'beta', graphName: 'beta/docs' });
    const { events } = await embedded(graph.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ organizationId: graph.organizationId, billableUserId: null, keyOwnerType: 'HADRON_SERVER' });
    expect(await db.creditLedgerEntry.count()).toBe(0);
  });
});
