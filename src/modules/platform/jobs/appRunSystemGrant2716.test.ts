/**
 * #2716 (N2): the run-upsert door refuses a write grant that sits on a class=system memory (cor:agt:010:01, Holger
 * D1, 2026-10-28; #2710). #2714's existing-row pin goes through `writeNodeCore` directly; this one drives the real run
 * output door, `makeProdRunDeps(db).writeOutput` through `executeAppRun`, whose `data.output.writeTo` resolves the
 * destination and asks `canWriteToMemory(..., { destination: { loc, verb: 'upsert' } })` before `writeNodeCore`.
 *
 * Fixture, disclosed: the grant on the system memory is seeded DIRECTLY as an ACTIVE signed `memory.write` grant (#5404: ruling
 * 0083's App write grant is retired; creation refuses a system target, so no door can make this row; the write gate's live
 * re-judge, memoryWriteTargetRefusal, is what is pinned). Every other condition is valid: the App
 * is live, the run is userless, the flow entry is readable, the destination is in the App's org, the row is live and
 * covers the loc. The ONLY difference between the refused cases and the positive control is the destination's class.
 * The run principal has no on-behalf-of user and no agent memory item on either destination.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, createDbRunConsentPrincipal } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';

vi.mock('../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

import { mintAppRun, executeAppRun, type RunExecutionDeps } from './appRuns.js';
import { makeProdRunDeps } from './appRunDeps.js';
import { serveAgentBootPrompt } from '../test/servedBootPrompt.js';
import { activeMemoryWriteGrant } from '../test/appGrants5404.js';

const ORG_URN = 'sysgrant2716-org';
const FLOW_URN = `${ORG_URN}:flow`;
const SYSTEM_URN = `${ORG_URN}:iris-system`;
const SHARED_URN = `${ORG_URN}:shared`;
const ENTRY = `${ORG_URN}::flow::flow:report`;
const PREFIX = 'boot';
const LOC = `${PREFIX}:source`;

let orgId: string, appId: string, flowId: string, systemId: string, sharedId: string, graniterId: string, agentId: string;

async function run(writeTo: string, mode: 'replace' | 'append' = 'replace') {
  await db.node.update({
    where: { loc_memoryId: { loc: 'flow:report', memoryId: flowId } },
    data: { data: { output: { writeTo, mode } } as never },
  });
  const minted = await mintAppRun(db, { owner: { organizationId: orgId }, appId, agentId, triggerKind: 'MANUAL', entryNodeUrn: ENTRY, eventData: {}, consentPrincipal: await createDbRunConsentPrincipal(db, orgId, appId) });
  const deps: RunExecutionDeps = {
    ...makeProdRunDeps(db),
    resolveConfig: vi.fn(async () => ({ config: { provider: 'anthropic', model: 'test' } }) as never),
    llm: vi.fn(async () => ({ text: 'RUN OUTPUT', tokensIn: 1, tokensOut: 1, provider: 'anthropic', model: 'test' })),
    onTerminal: undefined,
  };
  const outcome = await executeAppRun(db, minted.id, deps);
  const row = await db.appRun.findUniqueOrThrow({ where: { id: minted.id } });
  return { outcome, run: row, failure: row.failure as { code: string; message: string } | null };
}

/** Everything a write to `memoryId` could leave behind. */
const footprint = async (memoryId: string) => ({
  nodes: await db.node.findMany({ where: { memoryId }, orderBy: { loc: 'asc' }, select: { loc: true, content: true, updatedAt: true } }),
  revisions: await db.nodeRevision.count({ where: { node: { memoryId } } }),
  edges: await db.edge.count({ where: { OR: [{ source: { memoryId } }, { target: { memoryId } }] } }),
});

beforeEach(async () => {
  vi.clearAllMocks();
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: ORG_URN, urn: ORG_URN } })).id;
  appId = (await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'sysgrant-app', urn: `${ORG_URN}::app` } })).id;
  graniterId = (await db.user.create({ data: { handle: 'sysgrant2716-manager' } })).id;
  await db.appMember.create({ data: { appId, userId: graniterId, role: 'owner' } });
  // #3278: keep the userless flow readable by its PUBLIC rule, not item admission.
  flowId = (await db.memory.create({ data: { id: generateId(), organizationId: orgId, name: 'flow', urn: FLOW_URN, class: 'knowledge', visibility: 'PUBLIC' } })).id;
  systemId = (await db.memory.create({ data: { id: generateId(), organizationId: orgId, name: 'iris-system', urn: SYSTEM_URN, class: 'system' } as never })).id;
  sharedId = (await db.memory.create({ data: { id: generateId(), organizationId: orgId, name: 'shared', urn: SHARED_URN, class: 'knowledge', visibility: 'ORGANIZATION' } })).id;
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: orgId, name: 'iris', urn: `${ORG_URN}:iris`, systemMemoryId: systemId } as never });
  await db.appAgent.create({ data: { appId, agentId: agent.id } });
  agentId = agent.id;
  await serveAgentBootPrompt(db, agent.id, 'You are iris.');
  // Read access to the flow memory only: no agent memory item touches either destination.
  await db.agentMemoryItem.create({ data: { agentId: agent.id, memoryId: flowId, role: 'read' } });
  await db.node.create({ data: { id: generateId(), memoryId: flowId, loc: 'flow:report', name: 'report', tags: [], content: 'Produce the report.' } as never });
  // The giver must still manage the memory at every write (#5404): an org ADMIN manages the shared knowledge memory.
  await db.orgMember.create({ data: { organizationId: orgId, userId: graniterId, role: 'ADMIN' } });
  for (const memoryId of [systemId, sharedId]) {
    await activeMemoryWriteGrant(appId, memoryId, { issuerUserId: graniterId, prefix: PREFIX });
  }
});

describe('#2716 N2: the run-upsert door and a write grant on a class=system memory', () => {
  it('fresh target: a userless run under a live grant on a system memory is refused, and nothing is written', async () => {
    const before = await footprint(systemId);
    const { outcome, failure } = await run(`hrn:node:${SYSTEM_URN}:${LOC}`);
    expect(outcome).toBe('failed');
    expect(failure?.code).toBe('OUTPUT_WRITE_FAILED');
    expect(failure?.message).toContain(SYSTEM_URN);
    expect(failure?.message).toMatch(/not granted/i);
    expect(await footprint(systemId)).toEqual(before);
    // Only the served boot prompt's own nodes (#2712) are in the system memory; the run wrote nothing.
    expect(await db.node.count({ where: { memoryId: systemId, NOT: { loc: { startsWith: 'boot:' } } } })).toBe(0);
  });

  it('existing target: the same run cannot replace or append to a node already in the system memory', async () => {
    await db.node.create({ data: { id: generateId(), memoryId: systemId, loc: LOC, name: 'source', tags: [], content: 'ORIGINAL BOOT SOURCE' } as never });
    const before = await footprint(systemId);
    for (const mode of ['replace', 'append'] as const) {
      const { outcome, failure } = await run(`hrn:node:${SYSTEM_URN}:${LOC}`, mode);
      expect(outcome).toBe('failed');
      expect(failure?.code).toBe('OUTPUT_WRITE_FAILED');
      expect(failure?.message).toMatch(/not granted/i);
      expect(await footprint(systemId)).toEqual(before);
    }
    expect((await db.node.findUniqueOrThrow({ where: { loc_memoryId: { loc: LOC, memoryId: systemId } } })).content).toBe('ORIGINAL BOOT SOURCE');
  });

  it('#5019: a run output node is not judged by NODE_CONTENT_MAX_BYTES', async () => {
    vi.stubEnv('NODE_CONTENT_MAX_BYTES', '5');
    try {
      expect((await run(`hrn:node:${SHARED_URN}:${LOC}`)).outcome).toBe('completed');
    } finally { vi.unstubAllEnvs(); }
  });

  it('CONTROL: an identical live grant on a shared knowledge memory of the same org lets the same run write', async () => {
    const { outcome, run: row } = await run(`hrn:node:${SHARED_URN}:${LOC}`);
    expect(outcome).toBe('completed');
    expect(row.userId ?? null).toBeNull();
    expect((await db.node.findUniqueOrThrow({ where: { loc_memoryId: { loc: LOC, memoryId: sharedId } } })).content).toBe('RUN OUTPUT');
    // And the system memory's own refusal is not an artifact of a missing row: its grant is still live.
    expect(await db.grant.count({ where: { granteeAppId: appId, action: 'memory.write', revokedAt: null, values: { equals: { memory: systemId, prefix: PREFIX } } } })).toBe(1);
  });
});
