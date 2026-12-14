/**
 * #6400 (cor:agt:080:23, "A host key is told the role task of a worker on its own host"; Holger, QGR C): a due-wake
 * read by a host key names the mapped role task of a worker on that host's live registration, without the key gaining
 * read on the memory that holds it. Nothing else changes: unmapped and unresolved stay withheld, a held worker's holder
 * is still judged, and every other reader is told what it was told before.
 */
import { ApolloServer } from '@apollo/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../../shared/lib/id.js';
import * as memoryGate from '../../../../core/mcp/access-control.js';
import { resolvers } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import type { TaskWarningsContext as Context } from '../../../../proj/api/graphql/schema/resolvers.taskWarnings.js';
import { registerHost } from '../../../lib/agentTasks/hosts.js';
import { enrichTickWakes } from '../../../lib/tickers/tickActions.js';
import type { WorkerWake } from '../../../lib/tickers/wakeRule.js';
import { tickFixture2733, tickTaskLoc2733 } from '../../../test/tickRegister2733.js';


const HOST = 'hx';
const server = new ApolloServer<Context>({ typeDefs, resolvers });
beforeAll(() => server.start());
afterAll(() => server.stop());

let f: Awaited<ReturnType<typeof tickFixture2733>>;
let taskUrn: string;
beforeEach(async () => {
  f = await tickFixture2733();
  taskUrn = 'hrn:node:' + f.roleA.memory.urn + ':' + tickTaskLoc2733;
});
afterEach(() => vi.restoreAllMocks());

async function wire(query: string, variables: Record<string, unknown>, ctx: Context) {
  const out = await server.executeOperation({ query, variables }, { contextValue: ctx });
  if (out.body.kind !== 'single') throw new Error('Expected one response');
  return out.body.singleResult;
}

async function appKey(host: string | null) {
  const id = generateId();
  await db.appKey.create({ data: { id, appId: f.app.id, label: host ? 'host' : 'router', keyHash: id, keyPreview: 'test' } });
  await db.appKeyScope.create({ data: { id: generateId(), appKeyId: id, scope: 'attention:deliver', grantedByUserId: f.admin.id } });
  if (host) await db.appKeyScope.create({ data: { id: generateId(), appKeyId: id, scope: 'host:operate', hostId: host, grantedByUserId: f.admin.id } });
  return { id, ctx: { db, roles: [], appId: f.app.id, appKeyId: id, organizationId: f.org.id } as Context };
}

const register = (hostId: string, workerIds: string[]) =>
  registerHost(db, { appId: f.app.id, hostId, label: hostId, pollIntervalSeconds: 600, workers: workerIds.map(workerId => ({ workerId, family: 'claude' })) });

/** A due tick for one worker; `task` false leaves the mapped loc with no runnable node (unresolved). */
async function due(opts: { held?: boolean; entry?: boolean; task?: boolean } = {}) {
  if (opts.entry !== false) await f.entry('tick.shared');
  if (opts.task !== false) await f.node(f.roleA.systemMemoryId, tickTaskLoc2733, { isRunnable: true });
  const w = await f.worker('Alpha', f.roleA.id, opts.held === false ? null : f.member.id);
  const t = await f.ticker('Shared');
  await db.ticker.update({ where: { id: t.id }, data: { anchorAt: new Date(Date.now() - 600_000) } });
  await db.tickerSubscription.create({ data: { tickerId: t.id, workerId: w.id } });
  return { w, t };
}

const DUE = 'query($app: String!, $preview: Boolean) { dueWakes(appRef: $app, preview: $preview) { wakes { tickText reasons { kind action { code state taskLoc taskUrn } } } } }';

async function read(ctx: Context, preview = false) {
  const out = await wire(DUE, { app: f.app.id, preview }, { ...ctx });
  expect(out.errors).toBeUndefined();
  const wakes = (out.data?.dueWakes as any).wakes;
  expect(wakes).toHaveLength(1);
  return { action: wakes[0].reasons[0].action, tickText: wakes[0].tickText as string, raw: JSON.stringify(out) };
}

const mapped = () => ({ code: 'tick.shared', state: 'MAPPED', taskLoc: tickTaskLoc2733, taskUrn });
const withheld = { code: 'tick.shared', state: 'WITHHELD', taskLoc: null, taskUrn: null };

/** The enrichment alone, for a worker the due-wake door itself would never hand this key. */
async function enrich(ctx: Context, workerId: string, tickerId: string) {
  const wake = { reasons: [{ kind: 'TICK', tickerId, k: 1 }], channels: [], unread: 0, unreadMentions: 0, exempt: false } as unknown as WorkerWake;
  const out = await enrichTickWakes({ ...ctx } as never, { id: f.app.id, organizationId: f.org.id, ownerUserId: null },
    [{ workerId, wake }], new Set([workerId]), new Map([[tickerId, { name: 'Shared', tickCode: 'tick.shared' }]]));
  return (out.get(workerId)!.visible.reasons[0] as any).action;
}

describe('#6400 a host key is told the role task of a worker on its own host', () => {
  it.each([[true, false], [false, false], [true, true]])('names the task (held: %s, preview: %s)', async (held, preview) => {
    const { w } = await due({ held });
    const key = await appKey(HOST);
    await register(HOST, [w.id]);
    const got = await read(key.ctx, preview);
    expect(got.action).toEqual(mapped());
    expect(got.tickText).toBe('tick Shared: run ' + taskUrn);
  });

  it('gives the key no read on the task node or its memory', async () => {
    const { w } = await due();
    const key = await appKey(HOST);
    await register(HOST, [w.id]);
    await read(key.ctx);
    expect(await memoryGate.canReadMemory(db, { ...key.ctx }, f.roleA.systemMemoryId)).toBe(false);
    const out = await wire('query($ref: ID!) { node(ref: $ref) { content } }', { ref: taskUrn }, { ...key.ctx });
    expect((out.data as any)?.node ?? null).toBeNull();
    expect(JSON.stringify(out)).not.toContain('Synthetic task');
  });

  it('leaves a plain attention:deliver key withheld for the same worker', async () => {
    const { w } = await due({ held: false });
    await register(HOST, [w.id]);
    const { ctx } = await appKey(null);
    // A key with no host reads only unhosted workers, so the door hands it nothing here: ask the enrichment.
    const ticker = await db.ticker.findFirstOrThrow({ where: { appId: f.app.id } });
    expect(await enrich(ctx, w.id, ticker.id)).toEqual({ code: 'tick.shared', state: 'WITHHELD' });
  });

  it.each(['another host', 'no host', 'a lost registration', 'a revoked host scope'])('stays withheld for a worker on %s', async (where) => {
    const { w, t } = await due({ held: false });
    const key = await appKey(HOST);
    await register(HOST, where === 'a lost registration' || where === 'a revoked host scope' ? [w.id] : []);
    if (where === 'another host') await register('hy', [w.id]);
    if (where === 'a lost registration') await db.hostRegistration.updateMany({ where: { appId: f.app.id, hostId: HOST }, data: { lostAt: new Date() } });
    if (where === 'a revoked host scope') await db.appKeyScope.updateMany({ where: { appKeyId: key.id, scope: 'host:operate' }, data: { revokedAt: new Date(), revokedByUserId: f.admin.id } });
    expect(await enrich(key.ctx, w.id, t.id)).toEqual({ code: 'tick.shared', state: 'WITHHELD' });
  });

  it.each(['unmapped', 'unresolved'])('keeps %s withheld from a key that cannot read the chain', async (state) => {
    // The Team Agent's chain reaches a base the key cannot read, as the worker's chain does.
    if (state === 'unmapped') await db.agent.update({ where: { id: f.team.id }, data: { extendsAgentId: f.base.id } });
    const { w } = await due(state === 'unmapped' ? { entry: false } : { task: false });
    const key = await appKey(HOST);
    await register(HOST, [w.id]);
    const got = await read(key.ctx);
    expect(got.action).toEqual(withheld);
    expect(got.raw).not.toContain(tickTaskLoc2733);
  });

  it('still tells the key an unmapped answer it could already read', async () => {
    const { w } = await due({ entry: false });
    const key = await appKey(HOST);
    await register(HOST, [w.id]);
    expect((await read(key.ctx)).action).toEqual({ code: 'tick.shared', state: 'UNMAPPED', taskLoc: null, taskUrn: null });
  });

  it.each(['team', 'task'])('withholds a re-handed task once the holder loses the %s memory', async (which) => {
    const { w } = await due();
    const key = await appKey(HOST);
    await register(HOST, [w.id]);
    expect((await read(key.ctx)).action).toEqual(mapped());
    const lost = which === 'team' ? f.team.systemMemoryId : f.roleA.systemMemoryId;
    const original = memoryGate.canReadMemory;
    const originalMany = memoryGate.filterReadableMemoryIds;
    vi.spyOn(memoryGate, 'canReadMemory').mockImplementation((client, auth, id, o) =>
      (auth as { userId?: string }).userId === f.member.id && id === lost ? Promise.resolve(false) : original(client, auth, id, o));
    vi.spyOn(memoryGate, 'filterReadableMemoryIds').mockImplementation(async (client, auth, ids) => {
      const readable = await originalMany(client, auth, ids);
      if ((auth as { userId?: string }).userId === f.member.id) readable.delete(lost);
      return readable;
    });
    const got = await read(key.ctx);
    expect(got.action).toEqual(withheld);
    expect(got.raw).not.toContain(taskUrn);
  });

  it('does not name the task for a holder who does not participate in the App', async () => {
    const { w, t } = await due({ held: false });
    await db.worker.update({ where: { id: w.id }, data: { heldByUserId: f.outside.id, heldAt: new Date() } });
    const key = await appKey(HOST);
    await register(HOST, [w.id]);
    expect(await enrich(key.ctx, w.id, t.id)).toEqual({ code: 'tick.shared', state: 'WITHHELD' });
  });

  it('does not name the task to another App\'s host key for the same host id', async () => {
    const { w, t } = await due({ held: false });
    await register(HOST, [w.id]);
    const other = await db.app.create({ data: { organizationId: f.org.id, name: 'Other', urn: f.org.urn + ':other' } });
    const id = generateId();
    await db.appKey.create({ data: { id, appId: other.id, label: 'host', keyHash: id, keyPreview: 'test' } });
    await db.appKeyScope.create({ data: { id: generateId(), appKeyId: id, scope: 'host:operate', hostId: HOST, grantedByUserId: f.admin.id } });
    const ctx = { db, roles: [], appId: other.id, appKeyId: id, organizationId: f.org.id } as Context;
    expect(await enrich(ctx, w.id, t.id)).toEqual({ code: 'tick.shared', state: 'WITHHELD' });
  });

  it('answers a person who can read the chain as before', async () => {
    await due();
    expect((await read(f.context())).action).toEqual(mapped());
  });
});
