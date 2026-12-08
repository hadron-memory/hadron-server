/**
 * #5733 PR 2 — the run and trigger writers refuse a `__proto__` JSON key with JSON_KEY_RESERVED, as the PR 1 writers do
 * (resolvers.jsonKeyReservedWriters5733.test.ts): a manual run's event data (triggerAppRun `eventData`, runTask(appRef:)
 * `args`, importNode(taskRef:) `taskArgs`), a schedule's and a webhook's stored `eventData`, `policy` and `argsSchema`, the
 * inbound webhook body, and the user and organization policy links. Each pin is red on main: the write succeeded and the
 * key was silently dropped (Prisma's Json writer loses an OWN `__proto__` key,
 * hrn:node:hadronmemory.com:hadron-server:findings:prisma-json-drops-own-proto-key). A refusal names the path and never a
 * value, writes nothing (no run, no quota spent, no row, no imported node) and comes after the caller's access check.
 *
 * Inputs are built with JSON.parse, as a request body is, so the key is an OWN key.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { composeNodeUrn } from '../../../../../shared/lib/urn.js';
import { emitNodeUrnV2 } from '../../../../../shared/lib/urnEmit.js';
import { serveAgentBootPrompt } from '../../../test/servedBootPrompt.js';
import { mountWebhookRoutes, mintWebhookPlatformToken, generateWebhookSecret } from '../../webhooks.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));
vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const SECRET = 'SECRETVALUE5733R';
const j = (s: string) => JSON.parse(s) as Record<string, unknown>;
const PROTO_TOP = () => j(`{"__proto__":{"p":"${SECRET}"},"x":2}`);
const PROTO_DEEP = () => j(`{"list":[{"ok":1},{"__proto__":{"p":"${SECRET}"}}]}`);
const POLICY = () => j(`{"allow":["tool.*"],"__proto__":{"allow":["${SECRET}"]}}`);

let orgId: string;
let appId: string;
let adminId: string;
let outsiderId: string;
let taskUrn: string;
let entryUrn: string;
let targetMemoryId: string;

const ctx = (userId = adminId): Context => ({ db, roles: ['READER'], userId, clientId: `user:${userId}` });
const answer = (p: Promise<unknown>) => p.then(() => 'ok', (e: any) => `${e?.extensions?.code ?? e?.name}: ${e?.message}`);
const reserved = (p: Promise<unknown>, path: string) =>
  p.then(
    () => { throw new Error(`expected JSON_KEY_RESERVED at ${path}`); },
    (e: any) => {
      expect(e.extensions?.code, String(e.message)).toBe('JSON_KEY_RESERVED');
      expect(e.extensions?.path).toBe(path);
      expect(e.message).toContain(path);
      expect(e.message).not.toContain(SECRET);
      expect(JSON.stringify(e.extensions ?? {})).not.toContain(SECRET);
    },
  );
const written = async () => ({
  runs: await db.appRun.count(),
  schedules: await db.agentSchedule.count(),
  webhooks: await db.agentWebhook.count(),
  imported: await db.node.count({ where: { memoryId: targetMemoryId } }),
  quota: await db.quotaCounter.findMany({ select: { scopeKind: true, scopeId: true, action: true, used: true }, orderBy: { id: "asc" } }),
});

beforeEach(async () => {
  await cleanDb(db);
  const sfx = generateId().slice(-6).toLowerCase();
  const org = await db.organization.create({ data: { id: generateId(), name: 'jkr-runs', urn: `jkrr5733-${sfx}` } });
  orgId = org.id;
  appId = (await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'jkr-app', urn: `${org.urn}::jkr-app` } })).id;
  adminId = (await db.user.create({ data: { githubId: 57331, githubUsername: `jkrr-admin-${sfx}`, roles: ['READER'] } })).id;
  outsiderId = (await db.user.create({ data: { githubId: 57332, githubUsername: `jkrr-out-${sfx}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: adminId, role: 'ADMIN' } });
  const taskMem = await db.memory.create({ data: { id: generateId(), organizationId: orgId, name: 'jkr-tasks', urn: `${org.urn}::jkr-tasks`, class: 'knowledge' } });
  await db.node.create({ data: { id: generateId(), memoryId: taskMem.id, loc: 'tasks:go', isLink: false, name: 'go', nodeType: 'task', isRunnable: true, content: 'Go', tags: [] } });
  taskUrn = composeNodeUrn(taskMem.urn, 'tasks:go');
  entryUrn = emitNodeUrnV2(taskMem.urn, 'tasks:go');
  targetMemoryId = (await M.createMemory({}, { orgRef: orgId, name: 'jkr-import' }, ctx())).id;
  const sys = await db.memory.create({ data: { id: generateId(), class: 'system', name: 'jkr-sys', urn: `${org.urn}:jkr-sys`, organizationId: orgId } });
  const agentId = (await db.agent.create({ data: { id: generateId(), name: 'runner', urn: `${org.urn}:runner`, organizationId: orgId, systemMemoryId: sys.id } })).id;
  await serveAgentBootPrompt(db, agentId, 'You run.');
  await db.appAgent.create({ data: { appId, agentId } as never });
});

describe('a manual run refuses a __proto__ key in its event data, before any run or quota (#5733 PR 2)', () => {
  it('triggerAppRun(input.eventData)', async () => {
    const before = await written();
    await reserved(M.triggerAppRun({}, { input: { appRef: appId, entryNodeUrn: entryUrn, eventData: PROTO_TOP() } }, ctx()), 'eventData.__proto__');
    expect(await written()).toEqual(before);
  });

  it('runTask(appRef:, args:)', async () => {
    const before = await written();
    await reserved(M.runTask({}, { nodeRef: taskUrn, appRef: appId, args: PROTO_DEEP() }, ctx()), 'args.list[1].__proto__');
    expect(await written()).toEqual(before);
  });

  it('importNode(taskRef:, taskArgs:) refuses before the node is imported', async () => {
    const before = await written();
    await reserved(M.importNode({}, { input: {
      memoryRef: targetMemoryId, loc: 'imports:one', content: 'hello', contentType: 'text/markdown',
      taskRef: taskUrn, appRef: appId, taskArgs: PROTO_TOP(),
    } }, ctx()), 'taskArgs.__proto__');
    expect(await written()).toEqual(before);
  });

  it('control: ordinary event data still launches, stored as sent', async () => {
    const run = await M.triggerAppRun({}, { input: { appRef: appId, entryNodeUrn: entryUrn, eventData: j('{"proto":1,"x__proto__":{"a":[1]}}') } }, ctx());
    const row = await db.appRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(row.eventData).toMatchObject({ proto: 1, x__proto__: { a: [1] } });
  });

  it('a caller the run gate refuses keeps that answer, whatever the JSON holds', async () => {
    const clean = await answer(M.triggerAppRun({}, { input: { appRef: appId, entryNodeUrn: entryUrn, eventData: j('{"x":1}') } }, ctx(outsiderId)));
    const dirty = await answer(M.triggerAppRun({}, { input: { appRef: appId, entryNodeUrn: entryUrn, eventData: PROTO_TOP() } }, ctx(outsiderId)));
    expect(clean).not.toBe('ok');
    expect(dirty).toBe(clean);
  });
});

describe('schedules and webhooks refuse a __proto__ key in stored JSON, writing no row (#5733 PR 2)', () => {
  const scheduleInput = (extra: Record<string, unknown>) => ({ appRef: appId, name: `s-${generateId().slice(-6)}`, cron: '0 6 * * *', entryNodeUrn: entryUrn, ...extra });
  const webhookInput = (extra: Record<string, unknown>) => ({ appRef: appId, name: `w-${generateId().slice(-6).toLowerCase()}`, entryNodeUrn: entryUrn, ...extra });

  it.each([
    ['eventData', () => ({ eventData: PROTO_TOP() }), 'eventData.__proto__'],
    ['policy', () => ({ policy: POLICY() }), 'policy.__proto__'],
  ] as const)('createAgentSchedule(%s)', async (_l, extra, path) => {
    const before = await written();
    await reserved(M.createAgentSchedule({}, { input: scheduleInput(extra()) }, ctx()), path);
    expect(await written()).toEqual(before);
  });

  it.each([
    ['eventData', () => ({ eventData: PROTO_DEEP() }), 'eventData.list[1].__proto__'],
    ['policy', () => ({ policy: POLICY() }), 'policy.__proto__'],
  ] as const)('updateAgentSchedule(%s) leaves the row unchanged', async (_l, extra, path) => {
    const made = await M.createAgentSchedule({}, { input: scheduleInput({ eventData: { kept: true } }) }, ctx());
    const before = await db.agentSchedule.findUniqueOrThrow({ where: { id: made.id } });
    await reserved(M.updateAgentSchedule({}, { id: made.id, input: extra() }, ctx()), path);
    expect(await db.agentSchedule.findUniqueOrThrow({ where: { id: made.id } })).toEqual(before);
  });

  it.each([
    ['argsSchema', () => ({ argsSchema: j('{"type":"object","properties":{"__proto__":{"type":"string"}}}') }), 'argsSchema.properties.__proto__'],
    ['eventData', () => ({ eventData: PROTO_TOP() }), 'eventData.__proto__'],
    ['policy', () => ({ policy: POLICY() }), 'policy.__proto__'],
  ] as const)('createAgentWebhook(%s)', async (_l, extra, path) => {
    const before = await written();
    await reserved(M.createAgentWebhook({}, { input: webhookInput(extra()) }, ctx()), path);
    expect(await written()).toEqual(before);
  });

  it('a caller who is not the App\'s admin keeps that answer, whatever the JSON holds', async () => {
    const clean = await answer(M.createAgentSchedule({}, { input: scheduleInput({ eventData: { x: 1 } }) }, ctx(outsiderId)));
    const dirty = await answer(M.createAgentSchedule({}, { input: scheduleInput({ eventData: PROTO_TOP(), policy: POLICY() }) }, ctx(outsiderId)));
    expect(clean).not.toBe('ok');
    expect(dirty).toBe(clean);
    const cleanHook = await answer(M.createAgentWebhook({}, { input: webhookInput({ eventData: { x: 1 } }) }, ctx(outsiderId)));
    const dirtyHook = await answer(M.createAgentWebhook({}, { input: webhookInput({ eventData: PROTO_TOP() }) }, ctx(outsiderId)));
    expect(cleanHook).not.toBe('ok');
    expect(dirtyHook).toBe(cleanHook);
  });
});

describe('policy links refuse a __proto__ key (#5733 PR 2)', () => {
  it('updateMyPolicy(policy) leaves the user\'s link unchanged', async () => {
    await M.updateMyPolicy({}, { policy: { allow: ['kept.*'] } }, ctx());
    await reserved(M.updateMyPolicy({}, { policy: POLICY() }, ctx()), 'policy.__proto__');
    expect((await db.user.findUniqueOrThrow({ where: { id: adminId } })).policy).toEqual({ allow: ['kept.*'] });
  });

  it('updateOrganization(policy) leaves the organization unchanged, and an outsider keeps its answer', async () => {
    const before = await db.organization.findUniqueOrThrow({ where: { id: orgId } });
    await reserved(M.updateOrganization({}, { ref: orgId, name: 'renamed', policy: POLICY() }, ctx()), 'policy.__proto__');
    expect(await db.organization.findUniqueOrThrow({ where: { id: orgId } })).toEqual(before);
    const clean = await answer(M.updateOrganization({}, { ref: orgId, policy: { allow: [] } }, ctx(outsiderId)));
    const dirty = await answer(M.updateOrganization({}, { ref: orgId, policy: POLICY() }, ctx(outsiderId)));
    expect(clean).not.toBe('ok');
    expect(dirty).toBe(clean);
  });
});

describe('the inbound webhook refuses a __proto__ key in its body with 400, minting no run (#5733 PR 2)', () => {
  let server: Server;
  let base: string;
  let secret: string;
  let hpt: string;

  beforeEach(async () => {
    secret = generateWebhookSecret();
    const agentId = (await db.appAgent.findFirstOrThrow({ where: { appId } })).agentId;
    const hook = await db.agentWebhook.create({ data: { id: generateId(), organizationId: orgId, appId, agentId, name: 'notify', secret, entryNodeUrn: entryUrn } });
    hpt = await mintWebhookPlatformToken(hook.id);
    const ex = express();
    ex.use(express.json());
    mountWebhookRoutes(ex, db);
    await new Promise<void>((resolve) => { server = ex.listen(0, () => resolve()); });
    const addr = server.address();
    base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  });
  afterEach(async () => { await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))); });

  const post = (body: string, query = `?hpt=${hpt}`) =>
    fetch(`${base}/hooks/${secret}/notify${query}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });

  it('a top-level and a nested key are refused, naming the path and never the value', async () => {
    for (const [body, path] of [
      [`{"__proto__":{"p":"${SECRET}"},"x":1}`, 'body.__proto__'],
      [`{"a":{"b":[{"__proto__":"${SECRET}"}]}}`, 'body.a.b[0].__proto__'],
    ] as const) {
      const res = await post(body);
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ error: expect.stringContaining(path), code: 'JSON_KEY_RESERVED', path });
      expect(text).not.toContain(SECRET);
    }
    expect(await db.appRun.count()).toBe(0);
  });

  it('a request that fails the two-factor check keeps its uniform 404, whatever the body holds', async () => {
    const res = await post(`{"__proto__":{"p":1}}`, '');
    expect(res.status).toBe(404);
  });

  it('control: an ordinary body still mints a run', async () => {
    const res = await post('{"x__proto__":1,"proto":{"a":1}}');
    expect(res.status).toBe(202);
    const { runId } = (await res.json()) as { runId: string };
    expect((await db.appRun.findUniqueOrThrow({ where: { id: runId } })).eventData).toMatchObject({ x__proto__: 1, proto: { a: 1 } });
  });
});
