/**
 * hadron-server#7040 — `updateNodes` takes ONE `authoredWith` claim for the whole batch (cor:dmo:060:16).
 *
 * Over real HTTP against the assembled server: the refusal codes and `extensions.warnings` exist only on the wire.
 *
 * Fixture: `holder` (org ADMIN) holds a worker of Agent `eng`, whose system memory lists one runnable task (`listed`).
 * `notes` holds the nodes written; `guide` nodes sit under a role rule that names `listed` as the author task.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { USER_API_KEY_PREFIX, hashUserApiKey } from '../../modules/auth/middleware/auth.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const MISSING = 'node.write.task-used-missing';
const ORG = 'tu7040.example';

let http: Server;
let base: string;
let holderKey: string;
let sessionId: string;
let notesId: string;
let sysId: string;
let listedId: string;
let unlistedId: string;
let aId: string;
let bId: string;
let guideId: string;
let guide2Id: string;

beforeAll(async () => {
  http = httpServer(await createServerOnCleanDb());
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(http); });

const savedEnforcement = process.env.TASK_USED_ENFORCEMENT;
afterEach(() => {
  if (savedEnforcement === undefined) delete process.env.TASK_USED_ENFORCEMENT;
  else process.env.TASK_USED_ENFORCEMENT = savedEnforcement;
});
const enforce = (mode: 'accept' | 'warn' | 'refuse') => { process.env.TASK_USED_ENFORCEMENT = mode; };

beforeEach(async () => {
  delete process.env.TASK_USED_ENFORCEMENT;
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Task used batch', urn: ORG } });
  const holder = await db.user.create({ data: { handle: 'tu7040-holder', roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: holder.id, role: 'ADMIN' } });
  const raw = `${USER_API_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  await db.userApiKey.create({ data: { userId: holder.id, oauthScopes: [], keyHash: hashUserApiKey(raw), keyPreview: raw.slice(-4) } });
  holderKey = raw;
  sysId = (await db.memory.create({ data: { class: 'system', organizationId: org.id, name: 'eng system', urn: `${ORG}:eng-system` } })).id;
  notesId = (await db.memory.create({ data: { class: 'knowledge', visibility: 'ORGANIZATION', organizationId: org.id, name: 'notes', urn: `${ORG}:notes` } })).id;
  const agent = await db.agent.create({ data: { organizationId: org.id, name: 'eng', urn: `${ORG}:eng`, visibility: 'ORGANIZATION', systemMemoryId: sysId } });
  const app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${ORG}:team` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  const worker = await db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Ada', slug: 'ada', heldByUserId: holder.id },
  });
  sessionId = (await db.session.create({ data: { id: generateId(), appId: app.id, userId: holder.id, workerId: worker.id, agentId: agent.id } })).id;
  const node = async (memoryId: string, loc: string, extra: Record<string, unknown> = {}) =>
    (await db.node.create({ data: { memoryId, loc, name: loc, content: 'body', ...extra } as never })).id;
  listedId = await node(sysId, 'tasks:build', { isRunnable: true });
  unlistedId = await node(notesId, 'other-task', { isRunnable: true });
  aId = await node(notesId, 'a', { nodeType: 'note' });
  bId = await node(notesId, 'b', { nodeType: 'note' });
  const config = await db.memoryConfig.create({ data: { id: generateId(), memoryId: notesId } });
  await db.nodeRoleRule.create({ data: { id: generateId(), configId: config.id, role: 'guide', authorTaskId: listedId, authorTaskRequired: true } });
  guideId = await node(notesId, 'g', { role: 'guide', nodeType: 'note' });
  guide2Id = await node(notesId, 'g2', { role: 'guide', nodeType: 'note' });
});

async function gql(query: string, variables: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${base}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${holderKey}`, 'x-hadron-session': sessionId },
    body: JSON.stringify({ query, variables }),
  });
  return res.json();
}

const BATCH = `mutation($input: UpdateNodesInput!) { updateNodes(input: $input) { dryRun results { ref status reason revision } } }`;
const batch = (nodes: string[], extra: Record<string, unknown> = {}) =>
  gql(BATCH, { input: { nodes, patch: { nodeType: 'doc' }, reason: 'retype', ...extra } });
const claim = (task: string) => ({ task, revision: 1 });
const none = (reason: string) => ({ task: 'none', reason });
const codeOf = (r: any): string | undefined => r.errors?.[0]?.extensions?.code;
const warningCodes = (r: any): string[] => (r.extensions?.warnings ?? []).map((w: { code: string }) => w.code);
const statuses = (r: any): string[] => r.data.updateNodes.results.map((x: { status: string }) => x.status);
const typeOf = async (id: string) => (await db.node.findUniqueOrThrow({ where: { id } })).nodeType;

describe('#7040 a valid claim on a batch', () => {
  it('writes every node, files no task-used-missing warning, and records the claim as updatedUsing', async () => {
    const r = await batch([aId, bId], { authoredWith: claim(listedId) });
    expect(r.errors).toBeUndefined();
    expect(statuses(r)).toEqual(['UPDATED', 'UPDATED']);
    expect(warningCodes(r)).toEqual([]);
    for (const id of [aId, bId]) {
      expect(await db.node.findUniqueOrThrow({ where: { id } })).toMatchObject({ nodeType: 'doc', updatedUsing: listedId, updatedUsingRevision: 1 });
    }
  });

  it('an UNCHANGED node still records the claim', async () => {
    await db.node.update({ where: { id: aId }, data: { nodeType: 'doc' } });
    const r = await batch([aId], { authoredWith: claim(listedId) });
    expect(statuses(r)).toEqual(['UNCHANGED']);
    expect(await db.node.findUniqueOrThrow({ where: { id: aId } })).toMatchObject({ updatedUsing: listedId, updatedUsingRevision: 1 });
  });

  it('task "none" with a reason is a claim: no warning, the reason is recorded', async () => {
    const r = await batch([aId], { authoredWith: none('triage') });
    expect(warningCodes(r)).toEqual([]);
    expect(await db.node.findUniqueOrThrow({ where: { id: aId } })).toMatchObject({ updatedUsing: null, updatedUsingReason: 'triage' });
  });
});

describe('#7040 no claim', () => {
  it('still warns once under warn, and the batch is written', async () => {
    enforce('warn');
    const r = await batch([aId, bId]);
    expect(statuses(r)).toEqual(['UPDATED', 'UPDATED']);
    expect(warningCodes(r)).toEqual([MISSING]);
  });

  it('is refused whole under refuse, before any node is written, and a dry run is refused the same way', async () => {
    enforce('refuse');
    for (const dryRun of [false, true]) {
      const r = await batch([aId, bId], { dryRun });
      expect(codeOf(r)).toBe('TASK_USED_REQUIRED');
    }
    expect(await typeOf(aId)).toBe('note');
    expect(await typeOf(bId)).toBe('note');
  });

  it('a claim succeeds under refuse', async () => {
    enforce('refuse');
    const r = await batch([aId, bId], { authoredWith: claim(listedId) });
    expect(r.errors).toBeUndefined();
    expect(statuses(r)).toEqual(['UPDATED', 'UPDATED']);
  });
});

describe('#7040 a bad claim is judged at the door, once, before any node', () => {
  it.each<['accept' | 'warn' | 'refuse']>([['accept'], ['warn'], ['refuse']])(
    'a task the worker does not list refuses the whole call under %s, dry run too, and writes nothing',
    async (mode) => {
      enforce(mode);
      for (const dryRun of [false, true]) {
        const r = await batch([aId, bId], { authoredWith: claim(unlistedId), dryRun });
        expect(codeOf(r)).toBe('TASK_USED_NOT_IN_LIST');
        expect(r.data?.updateNodes ?? null).toBeNull();
      }
      expect(await typeOf(aId)).toBe('note');
      expect(await typeOf(bId)).toBe('note');
    },
  );

  it('none with no reason refuses the whole call', async () => {
    const r = await batch([aId], { authoredWith: { task: 'none' } });
    expect(codeOf(r)).toBe('TASK_USED_NONE_NEEDS_REASON');
    expect(await typeOf(aId)).toBe('note');
  });

  it('is refused even when the list holds an unavailable node (no per-node answer leaks first)', async () => {
    const r = await batch([generateId(), aId], { authoredWith: claim(unlistedId) });
    expect(codeOf(r)).toBe('TASK_USED_NOT_IN_LIST');
  });
});

describe('#7040 the claim is every node\'s claim for the role rule', () => {
  it('a governed node passes with the claimed task and is stamped TASK; without a claim it is SKIPPED', async () => {
    const withClaim = await batch([guideId], { authoredWith: claim(listedId) });
    expect(statuses(withClaim)).toEqual(['UPDATED']);
    expect(await db.node.findUniqueOrThrow({ where: { id: guideId } })).toMatchObject({ authorshipKind: 'TASK', authoredByTask: listedId });
    const without = await batch([guide2Id]);
    expect(statuses(without)).toEqual(['SKIPPED']);
    expect(without.data.updateNodes.results[0].reason).toBe('AUTHORING_ATTESTATION_MISSING');
  });

  it('a claim that names a different listed-or-none task leaves the governed node SKIPPED while the others are written', async () => {
    const r = await batch([aId, guideId], { authoredWith: none('triage') });
    expect(statuses(r)).toEqual(['UPDATED', 'SKIPPED']);
    expect(await typeOf(aId)).toBe('doc');
    expect(await typeOf(guideId)).toBe('note');
  });

  it('a dry run with a valid claim reports per node what the real call would', async () => {
    const r = await batch([aId, guideId], { authoredWith: claim(listedId), dryRun: true });
    expect(statuses(r)).toEqual(['WOULD_UPDATE', 'WOULD_UPDATE']);
    expect(await typeOf(aId)).toBe('note');
  });
});
