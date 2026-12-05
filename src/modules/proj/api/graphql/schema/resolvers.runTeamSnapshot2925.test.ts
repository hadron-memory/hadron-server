import { waitForLockWaitersOfType } from '../../../../../shared/test/lockWait.js';
import { lockAuthorityAnchors } from '../../../../auth/lib/auth/authorityAnchors.js';
/** #2925 / ruling0112: the run read is opt-in, own-App and never a task actor. */
import { ApolloServer } from '@apollo/server';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { buildSchema, type GraphQLObjectType } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { ensureChannelWithRoot } from '../../../../platform/lib/channels.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { runContext } from '../../../../platform/jobs/appRunDeps.js';
import { resolveRunTools } from '../../../../../composition/lib/runner/tools/index.js';
import { inRunTeamReadTx, loadApp, mayReadAppTasks, runMayReadTeam, resolveTaskActor, withReadableApp } from './resolvers.agentTask.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { formatGraphQLError } from '../../../../../composition/api/graphql/formatError.js';
import type { AppRun } from '../../../../../generated/prisma/index.js';
import { testRunAgentId } from '../../../../platform/test/runAgent.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn(async () => {}) }));
vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
const M = resolvers.Mutation as any, Q = resolvers.Query as any;
const server = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError, includeStacktraceInErrorResponses: false });
beforeAll(() => server.start());
afterAll(() => server.stop());
let orgId: string, appId: string, otherAppId: string, personalAppId: string, workerId: string, agentId: string, taskId: string;
let manager: string, owner: string, member: string, outsider: string, personalOwner: string, keyId: string;
const ctx = (userId?: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...extra });
async function wire(query: string, variables: Record<string, unknown>, c: Context) {
  const answer = await server.executeOperation({ query, variables }, { contextValue: c });
  if (answer.body.kind !== 'single') throw new Error('unexpected incremental response');
  return JSON.parse(JSON.stringify(answer.body.singleResult));
}
let triggers = new Map<string, string>();
async function schedule(forApp = appId) {
  const old = triggers.get(forApp); if (old) return old;
  const row = await db.agentSchedule.create({ data: { id: generateId(), organizationId: orgId, appId: forApp,
    name: 'Snapshot automation', cron: '* * * * *', entryNodeUrn: 'hrn:node:snapshot2925.example:flows:report' } });
  triggers.set(forApp, row.id); return row.id;
}
const setting = async (enabled: boolean, c = ctx(manager), appRef = appId) => {
  if (enabled) return wire('mutation($app:ID!,$trigger:ID!){setAutomationTeamSnapshotGrant(appRef:$app,triggerKind:"SCHEDULE",triggerId:$trigger){id appId triggerId revokedAt}}',
    { app: appRef, trigger: await schedule(appRef) }, c);
  const row = await db.appAutomationTeamSnapshotGrant.findFirst({ where: { appId: appRef, triggerId: await schedule(appRef), revokedAt: null } });
  return wire('mutation($id:ID!){revokeAutomationTeamSnapshotGrant(id:$id){id revokedAt}}', { id: row?.id ?? 'unknown-grant' }, c);
};
async function enable(appRef = appId) {
  const out = await setting(true, ctx(manager), appRef);
  expect(out.errors).toBeUndefined();
  expect(out.data.setAutomationTeamSnapshotGrant.revokedAt).toBeNull();
}
async function mintRun(userId: string | null = null, forApp = appId): Promise<AppRun> {
  return db.appRun.create({ data: { id: generateId(), organizationId: orgId, appId: forApp, agentId: await testRunAgentId(db, orgId, forApp), userId, triggerKind: 'SCHEDULE', triggerId: await schedule(forApp),
    entryNodeUrn: 'hrn:node:snapshot2925.example:flows:report', status: 'RUNNING' } });
}
const toolCtx = (run: AppRun) => ({ db, run, principal: runContext(db, run), log: vi.fn() });
function snapshotTool() {
  const found = resolveRunTools(['hadron_team_snapshot']);
  expect(found.unknown, 'new run tool must exist').toEqual([]);
  return found.tools.find(t => t.name === 'hadron_team_snapshot')!;
}
async function denied(p: Promise<unknown>, code: string) {
  const e = await p.then(() => null, error => error);
  expect(e, `expected ${code}, got success`).not.toBeNull();
  expect(e.extensions?.code ?? e.code).toBe(code);
}
const WINDOW = { since: '2026-10-20T00:00:00Z', until: '2026-10-21T00:00:00Z' };
beforeEach(async () => {
  await cleanDb(db); triggers = new Map();
  const org = await db.organization.create({ data: { name: 'Snapshot', urn: `snapshot-${generateId()}.example` } });
  orgId = org.id;
  const user = async () => (await db.user.create({ data: { handle: `snap-${generateId()}`, roles: ['READER'] } })).id;
  [manager, owner, member, outsider, personalOwner] = await Promise.all([user(), user(), user(), user(), user()]);
  await db.orgMember.create({ data: { organizationId: orgId, userId: manager, role: 'ADMIN' } });
  appId = (await db.app.create({ data: { name: 'Team', urn: `${org.urn}:team`, organizationId: orgId } })).id;
  otherAppId = (await db.app.create({ data: { name: 'Other', urn: `${org.urn}:other`, organizationId: orgId } })).id;
  personalAppId = (await db.app.create({ data: { name: 'Personal', urn: `snap-owner-${generateId()}:personal`, ownerUserId: personalOwner } })).id;
  await db.appMember.createMany({ data: [{ appId, userId: owner, role: 'owner' }, { appId, userId: member, role: 'member' }] });
  agentId = (await db.agent.create({ data: { name: 'Team Agent', urn: `${org.urn}:agent`, organizationId: orgId } })).id;
  workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId, name: 'Builder', slug: 'builder' } })).id;
  taskId = (await db.agentTask.create({ data: { appId, title: 'Existing task', ownerUserId: manager, status: 'pending' } })).id;
  keyId = (await db.appKey.create({ data: { appId, keyHash: generateId(), keyPreview: 'synthetic' } })).id;
});

it('replaces the per-App setting with per-automation grant doors', () => {
  const schema = buildSchema(typeDefs);
  expect((schema.getType('App') as GraphQLObjectType).getFields().runTeamSnapshotEnabled).toBeUndefined();
  expect(schema.getMutationType()!.getFields().setAppRunTeamSnapshotEnabled).toBeUndefined();
  expect(schema.getMutationType()!.getFields().setAutomationTeamSnapshotGrant).toBeDefined();
});
it('existing and newly created automations default off', async () => {
  expect(await db.appAutomationTeamSnapshotGrant.count()).toBe(0);
  await denied(snapshotTool().execute(toolCtx(await mintRun()), WINDOW), 'APP_NOT_FOUND');
});
it.each(['org-admin', 'app-owner', 'personal-owner'] as const)('a managing person gives and revokes: %s', async kind => {
  const c = ctx(kind === 'org-admin' ? manager : kind === 'app-owner' ? owner : personalOwner);
  const id = kind === 'personal-owner' ? personalAppId : appId;
  for (const enabled of [true, false]) expect((await setting(enabled, c, id)).errors).toBeUndefined();
  expect(await db.appAutomationTeamSnapshotGrantEvent.count({ where: { appId: id } })).toBe(2);
});
it.each(['member', 'own-key', 'run', 'worker', 'impersonation'] as const)('%s cannot give even when the human/App would manage', async kind => {
  let c = kind === 'member' ? ctx(member) : ctx(manager);
  if (kind === 'own-key') c = ctx(undefined, { appId, appKeyId: keyId });
  if (kind === 'run') c = runContext(db, await mintRun(manager));
  if (kind === 'impersonation') c = ctx(manager, { impersonation: { orgId } as never });
  const out = kind === 'worker' ? await runAsActor({ workerId, agentId }, () => setting(true, c)) : await setting(true, c);
  expect(out.data).toBeNull(); expect(out.errors?.[0].extensions.code).toBe('FORBIDDEN');
  expect(await db.appAutomationTeamSnapshotGrant.count()).toBe(0);
  expect(await db.appAutomationTeamSnapshotGrantEvent.count()).toBe(0);
});
// #3360 (cor:agt:050:23): the legacy default-off own-App worker list is gone; an ungranted run is refused.
it('refuses the own-App worker list to a run whose automation holds no grant (#3360)', async () => {
  await denied(Q.workers({}, { appRef: appId }, runContext(db, await mintRun())), 'APP_NOT_FOUND');
  await enable();
  const page = await Q.workers({}, { appRef: appId }, runContext(db, await mintRun()));
  expect(page.items.map((worker: { id: string }) => worker.id)).toContain(workerId);
});
it('an enabled own-App run reads tasks without becoming an actor; other Apps remain concealed', async () => {
  await enable();
  const principal = runContext(db, await mintRun());
  expect(await mayReadAppTasks(principal, appId)).toBe(true);
  expect(await mayReadAppTasks(principal, otherAppId)).toBe(false);
  await withReadableApp(principal, appId, async (...args) => { expect(args).toHaveLength(2); }, true);
  const page = await Q.agentTasks({}, { appRef: appId }, principal);
  expect(page.map((t: { id: string }) => t.id)).toContain(taskId);
  await denied(Q.agentTasks({}, { appRef: otherAppId }, principal), 'APP_NOT_FOUND');
  expect(await Q.agentTask({}, { ref: taskId }, principal)).toMatchObject({ id: taskId });
});
it('an opted-in foreign App remains concealed on every run team read', async () => {
  await enable();
  await enable(otherAppId);
  const foreign = await db.agentTask.create({ data: { appId: otherAppId, title: 'Foreign task', ownerUserId: manager, status: 'pending' } });
  const foreignApp = await db.app.findUniqueOrThrow({ where: { id: otherAppId } });
  expect(foreign.handle).not.toBeNull();
  const principal = runContext(db, await mintRun());
  await denied(Q.agentTasks({}, { appRef: otherAppId }, principal), 'APP_NOT_FOUND');
  await denied(Q.teamRoster({}, { appRef: otherAppId }, principal), 'APP_NOT_FOUND');
  await denied(Q.workers({}, { appRef: otherAppId }, principal), 'APP_NOT_FOUND');
  expect(await Q.agentTask({}, { ref: foreign.id }, principal)).toBeNull();
  expect(await Q.agentTask({}, { ref: `hrn:agenttask:${foreignApp.urn}:${foreign.handle}` }, principal)).toBeNull();
});
it('a userless run cannot use the new read arm for generic create/update/assign writes', async () => {
  await enable();
  const principal = runContext(db, await mintRun());
  const before = await db.agentTask.count();
  await denied(M.createAgentTask({}, { input: { appRef: appId, title: 'forged' } }, principal), 'APP_NOT_FOUND');
  await denied(M.updateAgentTask({}, { taskRef: taskId, input: { title: 'forged' } }, principal), 'TASK_NOT_FOUND');
  await denied(M.assignAgentTask({}, { taskRef: taskId, assignee: { worker: workerId } }, principal), 'TASK_NOT_FOUND');
  expect(await db.agentTask.count()).toBe(before);
  expect(await db.agentTask.findUniqueOrThrow({ where: { id: taskId } })).toMatchObject({ title: 'Existing task', assigneeWorkerId: null });
});
it('setting revocation applies to the next read with the same run context', async () => {
  await enable();
  const principal = runContext(db, await mintRun());
  expect((await Q.agentTasks({}, { appRef: appId }, principal)).length).toBeGreaterThan(0);
  expect((await setting(false)).errors).toBeUndefined();
  await denied(Q.agentTasks({}, { appRef: appId }, principal), 'APP_NOT_FOUND');
});
it.each(['app', 'org', 'run-ended', 'run-forged'] as const)('the live read gate refuses %s on its next read', async kind => {
  await enable();
  const run = await mintRun();
  const principal = runContext(db, run);
  expect(await mayReadAppTasks(principal, appId)).toBe(true);
  if (kind === 'app') await db.app.update({ where: { id: appId }, data: { deletedAt: new Date() } });
  if (kind === 'org') await db.organization.update({ where: { id: orgId }, data: { deletedAt: new Date() } });
  if (kind === 'run-ended') await db.appRun.update({ where: { id: run.id }, data: { status: 'COMPLETED' } });
  if (kind === 'run-forged') principal.clientId = `run:${generateId()}`;
  await denied(Q.agentTasks({}, { appRef: appId }, principal), 'APP_NOT_FOUND');
});
it.each([undefined, null, '', 'r', 'ru', 'run', 'run:', 'other:run'])('#3352 malformed run clientId refuses without INTERNAL: %s', async clientId => {
  await enable();
  const principal = runContext(db, await mintRun());
  // Include runtime-null defensively without widening Context's declared clientId type.
  Object.assign(principal, { clientId });
  const app = await loadApp(principal, appId);
  expect(app).not.toBeNull();
  expect(await runMayReadTeam(principal, app!)).toBe(false);
  expect(await mayReadAppTasks(principal, appId)).toBe(false);
  await denied(Q.agentTasks({}, { appRef: appId }, principal), 'APP_NOT_FOUND');
  const out = await wire('query($app:ID!){agentTasks(appRef:$app){id}}', { app: appId }, principal);
  expect(out.errors?.[0].extensions.code).toBe('APP_NOT_FOUND');
  expect(out.errors?.[0].extensions.code).not.toBe('INTERNAL_SERVER_ERROR');
});
it('registers one cost-zero snapshot tool with no caller-App or credential arguments', () => {
  const tool = snapshotTool();
  expect(tool.cost).toBe(0);
  expect(tool.policyAction ?? `tool.${tool.name}`).toBe('tool.hadron_team_snapshot');
  expect(Object.keys((tool.inputSchema as any).properties).sort()).toEqual(['cursor', 'limit', 'since', 'until']);
  expect(tool.description).toMatch(/untrusted/i);
});
it('a userless run snapshots only its enabled App, never an App supplied as data', async () => {
  await enable();
  const tool = snapshotTool();
  const c = toolCtx(await mintRun());
  const out = await tool.execute(c, WINDOW) as any;
  expect(out.complete).toBe(true);
  expect(out.app.id).toBe(appId);
  expect(out.roster.map((w: any) => w.worker.id)).toContain(workerId);
  expect(out.tasks.map((t: any) => t.id)).toContain(taskId);
  for (const arg of ['appId', 'appRef', 'userId', 'runId']) {
    await denied(tool.execute(c, { ...WINDOW, [arg]: otherAppId }), 'TEAM_SNAPSHOT_INVALID_ARGUMENT');
  }
});

it('pages tasks without dropping equal timestamps and carries the bounded window in its cursor', async () => {
  await enable();
  await db.agentTask.createMany({ data: Array.from({ length: 105 }, (_, n) => ({ appId, title: `Paged ${n}`, ownerUserId: manager, status: 'pending' })) });
  const c = toolCtx(await mintRun());
  const tool = snapshotTool();
  // #5666: limit 100 keeps this pin on the cursor across two pages; the default page is smaller (pinned below).
  const first = await tool.execute(c, { ...WINDOW, limit: 100 }) as any;
  expect(first).toMatchObject({ complete: false, incompleteReason: 'page_limit', hasMore: true });
  expect(typeof first.cursor).toBe('string');
  const second = await tool.execute(c, { ...WINDOW, cursor: first.cursor, limit: 100 }) as any;
  expect(second).toMatchObject({ complete: true, incompleteReason: null, hasMore: false, cursor: null });
  const ids = [...first.tasks, ...second.tasks].map(t => t.id);
  expect(ids).toHaveLength(106);
  expect(new Set(ids).size).toBe(106);
  expect(first.acquiredAt).toMatch(/Z$/);
  await denied(tool.execute(c, { ...WINDOW, since: '2026-10-19T00:00:00Z', cursor: first.cursor }), 'TEAM_SNAPSHOT_INVALID_ARGUMENT');
  expect((await setting(false)).errors).toBeUndefined();
  await denied(tool.execute(c, { ...WINDOW, cursor: first.cursor }), 'APP_NOT_FOUND');
});
// #5666 (cor:agt:010:02, cor:agt:050:23): one page fits a default run budget. Eli's #2411 run spent the whole 60000-token
// default on one first page. The proxy the gate admits: a default page's result, as the compact JSON the model receives, stays
// within 48 KiB (about a quarter of that budget), and following the cursor still reads every row exactly once.
const bulky = (n: number) => ({
  appId, title: `Bulky ${n} `.padEnd(200, 't'), description: `Description ${n} `.padEnd(6000, 'd'), ownerUserId: manager, status: 'pending',
  properties: { note: 'p'.repeat(4000) },
});
async function walk(tool: ReturnType<typeof snapshotTool>, c: ReturnType<typeof toolCtx>, extra: Record<string, unknown> = {}) {
  const pages: any[] = [];
  let cursor: string | undefined;
  do {
    const page = await tool.execute(c, { ...WINDOW, ...extra, ...(cursor ? { cursor } : {}) }) as any;
    pages.push(page);
    cursor = page.cursor ?? undefined;
    expect(pages.length, 'the cursor must move forward').toBeLessThan(500);
  } while (cursor);
  return pages;
}
it('#5666 a default page stays within the page bound and the cursor still reads every row once', async () => {
  await enable();
  await db.agentTask.createMany({ data: Array.from({ length: 100 }, (_, n) => bulky(n)) });
  await db.worker.createMany({ data: Array.from({ length: 60 }, (_, n) => ({ ...WORKER_SIGNATURE_DEFAULTS, appId, agentId, name: `Member ${n}`, slug: `member-${n}` })) });
  const tool = snapshotTool();
  const c = toolCtx(await mintRun());
  const first = await tool.execute(c, WINDOW) as any;
  expect(Buffer.byteLength(JSON.stringify(first), 'utf8')).toBeLessThanOrEqual(48 * 1024);
  expect(first).toMatchObject({ hasMore: true, complete: false, incompleteReason: 'page_limit' });
  expect(first.roster.length + first.tasks.length).toBeGreaterThan(0);
  const pages = await walk(tool, c);
  for (const page of pages) expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(48 * 1024);
  expect(pages.at(-1)).toMatchObject({ hasMore: false, complete: true, cursor: null });
  const taskIds = pages.flatMap(p => p.tasks.map((t: any) => t.id));
  const workerIds = pages.flatMap(p => p.roster.map((w: any) => w.worker.id));
  expect(taskIds).toHaveLength(101); expect(new Set(taskIds).size).toBe(101);
  expect(workerIds).toHaveLength(61); expect(new Set(workerIds).size).toBe(61);
  // Rows stay whole: the bound never truncates a field.
  expect(pages.flatMap(p => p.tasks).find((t: any) => t.title.startsWith('Bulky 7 ')).description).toHaveLength(6000);
});
it('#5666 limit caps the rows of each kind on a page, defaults to 25, and is refused outside 1..100', async () => {
  await enable();
  await db.agentTask.createMany({ data: Array.from({ length: 40 }, (_, n) => ({ appId, title: `Small ${n}`, ownerUserId: manager, status: 'pending' })) });
  await db.worker.createMany({ data: Array.from({ length: 40 }, (_, n) => ({ ...WORKER_SIGNATURE_DEFAULTS, appId, agentId, name: `Member ${n}`, slug: `member-${n}` })) });
  const tool = snapshotTool();
  const c = toolCtx(await mintRun());
  const three = await tool.execute(c, { ...WINDOW, limit: 3 }) as any;
  expect(three.roster).toHaveLength(3); expect(three.tasks).toHaveLength(3); expect(three.hasMore).toBe(true);
  const byDefault = await tool.execute(c, WINDOW) as any;
  expect(byDefault.roster).toHaveLength(25); expect(byDefault.tasks).toHaveLength(25);
  const pages = await walk(tool, c, { limit: 7 });
  expect(new Set(pages.flatMap(p => p.tasks.map((t: any) => t.id))).size).toBe(41);
  // null is refused, not read as omitted: nothing validates a run tool's input against its schema first (blind review at 3f32ddcd).
  for (const limit of [0, -1, 101, 2.5, '5', Number.NaN, true, null]) {
    await denied(tool.execute(c, { ...WINDOW, limit }), 'TEAM_SNAPSHOT_INVALID_ARGUMENT');
  }
  await expect(tool.execute(c, { ...WINDOW, limit: 101 })).rejects.toThrow(/limit must be a whole number from 1 to 100/);
});
it('#5666 the bound covers the whole result, envelope included, on pages filled to the edge', async () => {
  await enable();
  // Rows of about 400 bytes fill a page to within one row of the bound, so the envelope decides whether it holds.
  // Rows of about 1 KiB: 100 of them (the limit) are about twice the bound, so the byte bound, not the limit, ends each full page.
  await db.agentTask.createMany({ data: Array.from({ length: 300 }, (_, n) => ({ appId, title: `Edge ${n}`, description: 'e'.repeat(1000), ownerUserId: manager, status: 'pending' })) });
  const pages = await walk(snapshotTool(), toolCtx(await mintRun()), { limit: 100 });
  pages.slice(0, -1).forEach((page, i) => {
    const bytes = Buffer.byteLength(JSON.stringify(page), 'utf8');
    expect(page.tasks.length, 'the byte bound ends the page before the limit').toBeLessThan(100);
    expect(bytes).toBeLessThanOrEqual(48 * 1024);
    // Filled to the edge: the row that opens the next page would not have fitted on this one.
    expect(bytes + Buffer.byteLength(JSON.stringify(pages[i + 1].tasks[0]), 'utf8') + 1).toBeGreaterThan(48 * 1024);
  });
  expect(Buffer.byteLength(JSON.stringify(pages.at(-1)), 'utf8')).toBeLessThanOrEqual(48 * 1024);
  // Exactly once: the walk's ids, in order and with no repeat, are the seeded ids.
  const seeded = (await db.agentTask.findMany({ where: { appId, NOT: { handle: 'AT0' } }, select: { id: true }, orderBy: { id: 'asc' } })).map(t => t.id);
  expect(pages.flatMap(p => p.tasks.map((t: any) => t.id))).toEqual(seeded);
  expect(seeded).toHaveLength(301);
});
it('#5666 a long App name cannot push a page past the bound: the envelope carries at most 200 characters of it', async () => {
  await enable();
  // No write bounds an App's name (local review at 3f32ddcd: a 60 KiB name made a 62,772-byte page with no large row).
  await db.app.update({ where: { id: appId }, data: { name: 'N'.repeat(60 * 1024) } });
  await db.agentTask.createMany({ data: Array.from({ length: 40 }, (_, n) => ({ appId, title: `Small ${n}`, ownerUserId: manager, status: 'pending' })) });
  const pages = await walk(snapshotTool(), toolCtx(await mintRun()));
  for (const page of pages) {
    expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(48 * 1024);
    expect(page.app.name).toBe(`${'N'.repeat(200)}…`);
  }
  expect(new Set(pages.flatMap(p => p.tasks.map((t: any) => t.id))).size).toBe(41);
  await db.app.update({ where: { id: appId }, data: { name: '😀'.repeat(201) } });
  const [first] = await walk(snapshotTool(), toolCtx(await mintRun()));
  expect(first.app.name).toBe(`${'😀'.repeat(200)}…`);
});
it('#5666 a row just under the bound whose page would pass it arrives alone, and the tool says so', async () => {
  await enable();
  // The task's own JSON is under 48 KiB, but with the roster row before it, or the page around it, it does not fit.
  const near = await db.agentTask.create({ data: { appId, title: 'Near', description: 'n'.repeat(48 * 1024 - 900), ownerUserId: manager, status: 'pending' } });
  const pages = await walk(snapshotTool(), toolCtx(await mintRun()));
  const holding = pages.filter(p => p.tasks.some((t: any) => t.id === near.id));
  expect(holding).toHaveLength(1);
  expect(holding[0].roster).toHaveLength(0);
  expect(holding[0].tasks).toHaveLength(1);
  expect(Buffer.byteLength(JSON.stringify(holding[0].tasks[0]), 'utf8')).toBeLessThan(48 * 1024);
  for (const page of pages) {
    if (page.roster.length + page.tasks.length > 1) expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(48 * 1024);
  }
  expect(pages.flatMap(p => p.tasks.map((t: any) => t.id)).sort()).toEqual([taskId, near.id].sort());
});
it('#5666 a single row larger than the page bound arrives whole on its own page and the cursor moves past it', async () => {
  await enable();
  const huge = await db.agentTask.create({ data: { appId, title: 'Huge', description: 'h'.repeat(80 * 1024), ownerUserId: manager, status: 'pending' } });
  await db.agentTask.createMany({ data: Array.from({ length: 3 }, (_, n) => ({ appId, title: `After ${n}`, ownerUserId: manager, status: 'pending' })) });
  const pages = await walk(snapshotTool(), toolCtx(await mintRun()));
  const holding = pages.filter(p => p.tasks.some((t: any) => t.id === huge.id));
  expect(holding).toHaveLength(1);
  expect(holding[0].tasks).toHaveLength(1);
  expect(holding[0].tasks[0].description).toHaveLength(80 * 1024);
  // The model is told about this exception, in the tool and in the limit input (blind review F1).
  const tool = snapshotTool();
  expect(tool.description).toMatch(/single row too large to fit in 48 KiB with the page around it[^.;]*arrives whole, alone on its own page/);
  expect((tool.inputSchema as any).properties.limit.description).toMatch(/except to a single row too large to fit, which arrives alone/);
  expect(new Set(pages.flatMap(p => p.tasks.map((t: any) => t.id))).size).toBe(5);
});
it('#5666 a page the byte bound leaves with no task keeps the task cursor, so no task is read twice', async () => {
  await enable();
  // limit 1: page 1 is Builder + Existing task. Page 2 is the second worker, and the 80 KiB task does not fit after it, so the
  // page carries no task while tasks remain; its cursor must keep page 1's task position. Page 3 is the large task alone.
  await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId, name: 'Second', slug: 'second' } });
  const huge = await db.agentTask.create({ data: { appId, title: 'Huge', description: 'h'.repeat(80 * 1024), ownerUserId: manager, status: 'pending' } });
  const pages = await walk(snapshotTool(), toolCtx(await mintRun()), { limit: 1 });
  const cut = pages.find(p => p.tasks.length === 0 && p.hasMore);
  expect(cut, 'the fixture must produce a zero-task page while tasks remain').toBeDefined();
  const taskIds = pages.flatMap(p => p.tasks.map((t: any) => t.id));
  expect(taskIds).toEqual([taskId, huge.id]);
});
it('includes live work plus ended work in the half-open window, not unrelated Apps or AT0', async () => {
  await enable();
  const data = (title: string, status: string, extra = {}) => ({ appId, title, status, ownerUserId: manager, ...(status === 'finished' ? { startedAt: new Date('2026-10-19T00:00:00Z'), assignedAt: new Date('2026-10-19T00:00:00Z'), assigneeUserId: manager, resultOutcome: 'succeeded' } : {}), ...extra });
  await db.agentTask.createMany({ data: [
    data('finished-in', 'finished', { finishedAt: new Date(WINDOW.since) }),
    data('finished-end', 'finished', { finishedAt: new Date(WINDOW.until) }),
    data('cancelled-in', 'cancelled', { cancelledAt: new Date('2026-10-20T12:00:00Z') }),
    data('foreign', 'pending', { appId: otherAppId }),
    data('No project', 'backlog', { handle: 'AT0', taskNumber: 0n }),
  ] });
  const result = await snapshotTool().execute(toolCtx(await mintRun()), WINDOW) as any;
  expect(result.tasks.map((t: any) => t.title).sort()).toEqual(['Existing task', 'cancelled-in', 'finished-in'].sort());
});
it.each([
  {}, { since: 'garbage' }, { since: '2026-02-30T00:00:00Z' },
  { since: '2026-10-20T00:00:00+00:00' }, { since: WINDOW.until, until: WINDOW.since },
  { since: '2025-01-01T00:00:00Z', until: WINDOW.until }, { ...WINDOW, cursor: 'garbage' },
])('refuses invalid UTC windows and cursors with one typed code: %j', async args => {
  await enable();
  await denied(snapshotTool().execute(toolCtx(await mintRun()), args), 'TEAM_SNAPSHOT_INVALID_ARGUMENT');
});

it('the existing teamRoster read shares the run arm, while host and event capabilities stay closed', async () => {
  await enable();
  const principal = runContext(db, await mintRun());
  const roster = await Q.teamRoster({}, { appRef: appId }, principal);
  expect(roster.workers.map((w: any) => w.workerId)).toContain(workerId);
  await denied(Q.teamRoster({}, { appRef: otherAppId }, principal), 'APP_NOT_FOUND');
  await denied(Q.agentTeamEvents({}, { appRef: appId }, principal), 'APP_NOT_FOUND');
});

it.each(['off', 'app-deleted', 'org-deleted', 'run-ended', 'trigger-deleted'] as const)('rechecks %s after waiting for the authority anchor', async kind => {
  await enable();
  const c = toolCtx(await mintRun());
  const tool = snapshotTool();
  let unlock!: () => void, ready!: () => void;
  const held = new Promise<void>(r => { ready = r; });
  const release = new Promise<void>(r => { unlock = r; });
  const holder = db.$transaction(async tx => {
    await lockAuthorityAnchors(tx, [{ kind: 'app', id: appId }, { kind: 'org', id: orgId }], 'exclusive');
    if (kind === 'off') await tx.appAutomationTeamSnapshotGrant.updateMany({ where: { appId, revokedAt: null }, data: { revokedAt: new Date(), revokedBy: manager } });
    if (kind === 'app-deleted') await tx.app.update({ where: { id: appId }, data: { deletedAt: new Date() } });
    if (kind === 'org-deleted') await tx.organization.update({ where: { id: orgId }, data: { deletedAt: new Date() } });
    if (kind === 'trigger-deleted') await tx.agentSchedule.update({ where: { id: c.run.triggerId! }, data: { deletedAt: new Date() } });
    if (kind === 'run-ended') await tx.appRun.update({ where: { id: c.run.id }, data: { status: 'COMPLETED' } });
    ready(); await release;
  }, { timeout: 20_000 });
  await held;
  const read = tool.execute(c, WINDOW).then(() => null, e => e);
  try { await waitForLockWaitersOfType(db, 'advisory', 1); }
  finally { unlock(); await holder; }
  expect((await read)?.extensions.code).toBe('APP_NOT_FOUND');
});
it('rechecks a manager demotion after waiting for the setting write lock', async () => {
  let unlock!: () => void, ready!: () => void;
  const held = new Promise<void>(r => { ready = r; });
  const release = new Promise<void>(r => { unlock = r; });
  const holder = db.$transaction(async tx => {
    await lockAuthorityAnchors(tx, [{ kind: 'app', id: appId }, { kind: 'org', id: orgId }], 'exclusive');
    await tx.orgMember.update({ where: { organizationId_userId: { organizationId: orgId, userId: manager } }, data: { role: 'CONTRIBUTOR' } });
    ready(); await release;
  }, { timeout: 20_000 });
  await held;
  const write = setting(true);
  try { await waitForLockWaitersOfType(db, 'advisory', 1); }
  finally { unlock(); await holder; }
  expect((await write).errors?.[0].extensions.code).toBe('FORBIDDEN');
  expect(await db.appAutomationTeamSnapshotGrant.count()).toBe(0);
});

it('a source failure is typed and never returns a partial snapshot or echoes database diagnostics', async () => {
  await enable();
  const roster = await import('../../../lib/agentTasks/roster.js');
  const original = new Error('private-source-sentinel');
  const spy = vi.spyOn(roster, 'loadTeamRoster').mockRejectedValueOnce(original);
  const privateLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const err = await snapshotTool().execute(toolCtx(await mintRun()), WINDOW).then(() => null, e => e);
    expect(err?.extensions?.code).toBe('TEAM_SNAPSHOT_SOURCE_FAILED');
    expect(err.message).not.toContain('private-source-sentinel');
    expect(JSON.stringify(err)).not.toContain('private-source-sentinel');
    expect(privateLog).toHaveBeenCalledWith('[run-tool] internal_fault', expect.objectContaining({ error: original, requestId: expect.any(String), site: 'hadron_team_snapshot' }));
    expect(err.cause).toBe(original);
  } finally { spy.mockRestore(); privateLog.mockRestore(); }
});
it('an oversized roster refuses before any partial output', async () => {
  await enable();
  await db.worker.createMany({ data: Array.from({ length: 1000 }, (_, n) => ({ ...WORKER_SIGNATURE_DEFAULTS, appId, agentId, name: `Member ${n}`, slug: `member-${n}` })) });
  await denied(snapshotTool().execute(toolCtx(await mintRun()), WINDOW), 'TEAM_SNAPSHOT_SOURCE_FAILED');
});

// Xanthos #70403: the new arm is userless; #2925 does not globally change existing user-backed runs.
it('preserves a user-backed run’s existing TaskActor, task write and S3b scope-revoke behavior', async () => {
  const principal = runContext(db, await mintRun(manager));
  expect(await resolveTaskActor(principal, (await loadApp(principal, appId))!)).toMatchObject({ kind: 'user', userId: manager });
  expect(await mayReadAppTasks(principal, appId)).toBe(true); // default-off is not a new denial on its legacy person arm.
  expect((await Q.agentTasks({}, { appRef: appId }, principal)).map((task: { id: string }) => task.id)).toContain(taskId);
  expect(await Q.agentTask({}, { ref: taskId }, principal)).toMatchObject({ id: taskId });
  const transact = vi.spyOn(db, '$transaction');
  try {
    await Q.teamRoster({}, { appRef: appId }, principal);
    expect(transact).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ isolationLevel: 'RepeatableRead' }));
  } finally { transact.mockRestore(); }
  const created = await M.createAgentTask({}, { input: { appRef: appId, title: 'Legacy user-backed write' } }, principal);
  await M.updateAgentTask({}, { taskRef: created.id, input: { title: 'Legacy edit' } }, principal);
  expect((await db.agentTask.findUniqueOrThrow({ where: { id: created.id } })).title).toBe('Legacy edit');
  await M.grantAppKeyScope({}, { id: keyId, scope: 'attention:deliver' }, ctx(manager));
  await M.revokeAppKeyScope({}, { id: keyId, scope: 'attention:deliver' }, principal);
  expect((await db.appKeyScope.findFirstOrThrow({ where: { appKeyId: keyId, scope: 'attention:deliver' } })).revokedAt).not.toBeNull();
});

it('an outage in the new run read transaction propagates instead of becoming not-found', async () => {
  await enable();
  const principal = runContext(db, await mintRun());
  await expect(inRunTeamReadTx(principal, appId, () => null, async c => {
    await c.db.$queryRaw`SELECT id FROM app_runs WHERE id = ${principal.clientId!.slice(4)} FOR SHARE`;
    throw new Error('synthetic run-read outage');
  })).rejects.toThrow('synthetic run-read outage');
});

it('keeps the longer transaction budget confined to run team reads', async () => {
  await enable();
  const transact = vi.spyOn(db, '$transaction');
  try {
    await withReadableApp(ctx(undefined, { appId, appKeyId: keyId }), appId, async () => true);
    expect(transact).toHaveBeenCalled();
    for (const call of transact.mock.calls) expect(call[1]?.timeout).toBeUndefined();
    transact.mockClear();
    await inRunTeamReadTx(runContext(db, await mintRun()), appId, () => false, async () => true);
    expect(transact).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ timeout: 20_000 }));
  } finally { transact.mockRestore(); }
});
it('reads one coherent run-team view while concurrent task state changes', async () => {
  await enable();
  await inRunTeamReadTx(runContext(db, await mintRun()), appId, () => { throw new Error('unexpected refusal'); }, async c => {
    const count = await c.db.agentTask.count({ where: { appId } });
    await db.agentTask.create({ data: { appId, title: 'Concurrent task', ownerUserId: manager, status: 'pending' } });
    expect(await c.db.agentTask.count({ where: { appId } })).toBe(count);
  });
});

it.each(['impersonation', 'user-binding', 'org-binding', 'tool-run-binding'] as const)('refuses a forged run snapshot binding: %s', async kind => {
  await enable();
  const run = await mintRun();
  const c = toolCtx(run);
  if (kind === 'impersonation') c.principal.impersonation = { orgId } as never;
  if (kind === 'user-binding') c.principal.userId = manager;
  if (kind === 'org-binding') c.principal.organizationId = (await db.organization.create({ data: { name: 'Other live org', urn: `other-${generateId()}.example` } })).id;
  if (kind === 'tool-run-binding') c.principal.clientId = `run:${(await mintRun()).id}`;
  await denied(snapshotTool().execute(c, WINDOW), 'APP_NOT_FOUND');
});
it('the new tool uses live own-App opt-in even for a run backed by a nonparticipant user', async () => {
  const run = await mintRun(outsider);
  const c = toolCtx(run);
  await denied(snapshotTool().execute(c, WINDOW), 'APP_NOT_FOUND');
  await enable();
  expect((await snapshotTool().execute(c, WINDOW) as { app: { id: string } }).app.id).toBe(appId);
});
// #3360 (cor:agt:050:23): these reads were legacy-open regardless of the grant; they now follow it.
it('own-App worker list, by-ref, held-worker and chat metadata reads follow the automation grant (#3360)', async () => {
  const app = await db.app.findUniqueOrThrow({ where: { id: appId } });
  const memory = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: `${app.urn}-shared`, name: 'shared', class: 'app', appId, sharedMemoryOfAgentId: agentId } });
  const channel = await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'Team', createdBy: manager });
  await db.app.update({ where: { id: appId }, data: { defaultChannelId: channel.channel.id } });
  await db.worker.update({ where: { id: workerId }, data: { heldByUserId: manager, heldAt: new Date() } });
  const principal = runContext(db, await mintRun());
  for (const enabled of [false, true, false]) {
    if (enabled) await enable(); else if (await db.appAutomationTeamSnapshotGrant.count({ where: { appId, revokedAt: null } })) expect((await setting(false)).errors).toBeUndefined();
    if (!enabled) {
      await denied(Q.worker({}, { ref: workerId }, principal), 'WORKER_NOT_FOUND');
      await denied(Q.workers({}, { appRef: appId }, principal), 'APP_NOT_FOUND');
      expect(await Q.heldWorkers({}, { userRef: manager }, principal)).toEqual({ items: [], total: 0 });
      await denied(Q.teamChatMessages({}, { appRef: appId, untagged: true, advanceReadState: false }, principal), 'TEAM_CHAT_TEAM_METADATA_FORBIDDEN');
      continue;
    }
    expect(await Q.worker({}, { ref: workerId }, principal)).toMatchObject({ id: workerId });
    const page = await Q.workers({}, { appRef: appId }, principal);
    expect(page.items.map((worker: { id: string }) => worker.id)).toContain(workerId);
    const held = await Q.heldWorkers({}, { userRef: manager }, principal);
    expect(held.items.map((worker: { id: string }) => worker.id)).toContain(workerId);
    const chat = await Q.teamChatMessages({}, { appRef: appId, untagged: true, advanceReadState: false }, principal);
    expect(chat.items).toEqual([]);
  }
});
