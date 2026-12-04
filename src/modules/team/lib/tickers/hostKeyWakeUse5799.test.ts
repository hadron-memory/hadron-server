/**
 * #5799 (cor:agt:070:07): a host key's calls to the GraphQL `dueWakes` and `acknowledgeWakes` doors each leave exactly one
 * `host_key_uses` row: action `read` for `dueWakes` (count = distinct workers shown) and `wake_ack` for `acknowledgeWakes`
 * (count = newly acknowledged, not unchanged). A refusal is recorded apart from the refused transaction, with its code and
 * `count: null`. A key that never held `host:operate` and a person record nothing. The existing `appKeyWakeRead` record is
 * unchanged. The MCP ticker tools are disabled (#3082) and out of scope.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { ensureChannelWithRoot } from '../../../platform/lib/channels.js';
import { appendChatMessage } from '../../../platform/lib/chatRoot.js';
import { getMemoryEncryptionInfo } from '../../../core/lib/nodeCrypto.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { registerHost } from '../agentTasks/hosts.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
vi.mock('../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;
const HOST = 'hx';

type World = {
  orgId: string; appId: string; userId: string; otherAppId: string;
  hostKeyId: string; otherHostKeyId: string; plainKeyId: string;
  workers: Array<{ id: string; slug: string }>;
  channel: { id: string; memoryId: string; loc: string; chatRootNodeId: string };
};
let w: World;

const keyCtx = (keyId: string, extra: Partial<Context> = {}): Context => ({ db, roles: [], appId: w.appId, appKeyId: keyId, organizationId: w.orgId, ...extra }) as Context;
const settle = <T>(p: Promise<T>) => p.then((value) => ({ value, error: null as unknown }), (error: unknown) => ({ value: null as T | null, error }));
const codeOf = (e: unknown) => (e as { extensions?: { code?: string } } | null)?.extensions?.code;
const uses = (keyId: string) => db.hostKeyUse.findMany({ where: { appKeyId: keyId }, orderBy: { usedAt: 'asc' } });
const reads = (keyId: string) => db.appKeyWakeRead.count({ where: { appKeyId: keyId } });
const due = (c: Context, a: Record<string, unknown> = {}) => Q.dueWakes({}, { appRef: w.appId, ...a }, c);
const ack = (c: Context, proofs: string[]) => M.acknowledgeWakes({}, { proofs }, c);

async function build(): Promise<void> {
  await cleanDb(db);
  const suffix = generateId();
  const org = await db.organization.create({ data: { name: 'hku5799', urn: `hku5799-${suffix}.example` } });
  const user = await db.user.create({ data: { githubId: 5799001, githubUsername: `hku5799-${suffix}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  const agent = await db.agent.create({ data: { organizationId: org.id, name: 'Role', urn: `${org.urn}:role`, visibility: 'ORGANIZATION' } });
  const mkApp = async (n: string) => {
    const app = await db.app.create({ data: { organizationId: org.id, name: n, urn: `${org.urn}:${n}`, wakeDailyBudget: 50 } });
    await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
    await db.appMember.create({ data: { appId: app.id, userId: user.id, role: 'member' } });
    return app;
  };
  const app = await mkApp('team');
  const other = await mkApp('other');
  const memory = await db.memory.create({ data: { organizationId: org.id, urn: `${org.urn}:shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agent.id } });
  const made = await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'chats:team', createdBy: user.id });
  const channel = { id: made.channel.id, memoryId: memory.id, loc: 'chats:team', chatRootNodeId: made.rootId };
  const workers: World['workers'] = [];
  for (const n of [0, 1]) {
    const id = generateId();
    await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id, appId: app.id, agentId: agent.id, name: `W${n}`, slug: `w${n}`, heldByUserId: user.id, heldAt: new Date() } });
    await db.registerEntry.create({ data: { id: generateId(), appId: app.id, channelId: channel.id, attendeeWorkerId: id, role: 'BOTH' } });
    workers.push({ id, slug: `w${n}` });
  }
  const mkKey = async (host: string | null) => {
    const id = generateId();
    const key = await db.appKey.create({ data: { appId: app.id, label: host ? 'host reader' : 'wake reader', keyHash: id, keyPreview: id.slice(-4) } });
    await db.appKeyScope.create({ data: { id: generateId(), appKeyId: key.id, scope: 'attention:deliver', grantedByUserId: user.id } });
    if (host) await db.appKeyScope.create({ data: { id: generateId(), appKeyId: key.id, scope: 'host:operate', hostId: host, grantedByUserId: user.id } });
    return key.id;
  };
  w = { orgId: org.id, appId: app.id, otherAppId: other.id, userId: user.id, workers, channel,
    hostKeyId: await mkKey(HOST), otherHostKeyId: await mkKey('hy'), plainKeyId: await mkKey(null) };
  await registerHost(db, { appId: w.appId, hostId: HOST, label: HOST, pollIntervalSeconds: 600, workers: workers.map((x) => ({ workerId: x.id, family: 'claude' })) });
  await registerHost(db, { appId: w.appId, hostId: 'hy', label: 'hy', pollIntervalSeconds: 600, workers: [] });
}

async function mention(...slugs: string[]) {
  const enc = await getMemoryEncryptionInfo(db, w.channel.memoryId);
  return appendChatMessage(db, { id: w.channel.chatRootNodeId, memoryId: w.channel.memoryId, loc: w.channel.loc }, enc, async ({ tx, seq, msgNum }) =>
    tx.node.create({ data: { id: generateId(), memoryId: w.channel.memoryId, loc: `${w.channel.loc}:messages:${msgNum}`, name: msgNum, nodeType: 'chat-message', seq,
      messageChannelId: w.channel.id, content: 'hi', data: { mentions: slugs } } }), { asChannel: true });
}

beforeEach(async () => { await build(); });
afterEach(() => { vi.useRealTimers(); });

describe('#5799 dueWakes by a host key', () => {
  it('records one read with count = the distinct workers shown (admitted)', async () => {
    await mention('w0', 'w1');
    const out = await due(keyCtx(w.hostKeyId));
    expect(out.wakes.length).toBe(2);
    const rows = await uses(w.hostKeyId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ appKeyId: w.hostKeyId, appId: w.appId, hostId: HOST, action: 'read', count: 2, refusedCode: null, operationId: null });
    expect(await reads(w.hostKeyId)).toBe(1);
  });

  it('records one read with count 0 for an empty page and for an empty preview', async () => {
    await due(keyCtx(w.hostKeyId));
    await due(keyCtx(w.hostKeyId), { preview: true });
    const rows = await uses(w.hostKeyId);
    expect(rows.map((r) => [r.action, r.count, r.refusedCode])).toEqual([['read', 0, null], ['read', 0, null]]);
    expect(await reads(w.hostKeyId)).toBe(2);
  });

  it('a preview counts the distinct workers it returns', async () => {
    await mention('w0');
    await due(keyCtx(w.hostKeyId), { preview: true });
    expect((await uses(w.hostKeyId)).map((r) => [r.action, r.count])).toEqual([['read', 1]]);
  });

  it('a key that never held host:operate and a person record nothing', async () => {
    await due(keyCtx(w.plainKeyId));
    await Q.dueWakes({}, { appRef: w.appId }, { db, roles: [], userId: w.userId, appId: w.appId } as Context);
    expect(await db.hostKeyUse.count()).toBe(0);
  });

  it('a refusal is recorded apart, under the calling key and its own App, with its code', async () => {
    const cases: Array<[string, () => Promise<unknown>, string]> = [
      ['foreign App', () => due(keyCtx(w.hostKeyId), { appRef: w.otherAppId }), 'APP_NOT_FOUND'],
      ['unknown App', () => due(keyCtx(w.hostKeyId), { appRef: 'no-such-app.example:nope' }), 'APP_NOT_FOUND'],
      ['bound session', () => due(keyCtx(w.hostKeyId, { sessionId: 's1' })), 'APP_KEY_SESSION_BOUND'],
    ];
    for (const [name, call, code] of cases) {
      const r = await settle(call());
      expect(codeOf(r.error), name).toBe(code);
    }
    const rows = await uses(w.hostKeyId);
    expect(rows.map((r) => [r.appId, r.hostId, r.action, r.count, r.refusedCode])).toEqual([
      [w.appId, HOST, 'read', null, 'APP_NOT_FOUND'],
      [w.appId, HOST, 'read', null, 'APP_NOT_FOUND'],
      [w.appId, HOST, 'read', null, 'APP_KEY_SESSION_BOUND'],
    ]);
    expect(await reads(w.hostKeyId)).toBe(0);
  });

  it('a key that lost attention:deliver is refused APP_KEY_SCOPE_REQUIRED and recorded', async () => {
    await db.appKeyScope.updateMany({ where: { appKeyId: w.hostKeyId, scope: 'attention:deliver' }, data: { revokedAt: new Date(), revokedByUserId: w.userId } });
    const r = await settle(due(keyCtx(w.hostKeyId)));
    expect(codeOf(r.error)).toBe('APP_KEY_SCOPE_REQUIRED');
    expect((await uses(w.hostKeyId)).map((x) => [x.action, x.count, x.refusedCode])).toEqual([['read', null, 'APP_KEY_SCOPE_REQUIRED']]);
  });

  it('the in-transaction authority re-check (WORKER_NOT_FOUND) is recorded and survives the rolled-back transaction', async () => {
    await mention('w0');
    // Retire the selected worker after the answer is computed and before the deciding transaction starts.
    const racing = new Proxy(db, {
      get(t, p) {
        if (p === '$transaction') {
          return async (...args: any[]) => {
            await db.worker.update({ where: { id: w.workers[0].id }, data: { retiredAt: new Date() } });
            return (t.$transaction as any)(...args);
          };
        }
        const v = Reflect.get(t, p);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    }) as Context['db'];
    const r = await settle(due(keyCtx(w.hostKeyId, { db: racing })));
    expect(codeOf(r.error)).toBe('WORKER_NOT_FOUND');
    expect((await uses(w.hostKeyId)).map((x) => [x.action, x.count, x.refusedCode])).toEqual([['read', null, 'WORKER_NOT_FOUND']]);
    expect(await reads(w.hostKeyId)).toBe(0);
  });

  it('a call that is admitted and then fails after its record is not recorded twice', async () => {
    await mention('w0');
    // Fails only once the call's own record exists, i.e. after the deciding transaction committed.
    const failing = new Proxy(db, {
      get(t, p) {
        if (p === 'channel') {
          return { findMany: async (...args: any[]) => {
            if ((await db.hostKeyUse.count()) > 0) throw Object.assign(new Error('boom'), { extensions: { code: 'LATE_FAILURE' } });
            return (t.channel.findMany as any)(...args);
          } };
        }
        const v = Reflect.get(t, p);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    }) as Context['db'];
    const r = await settle(due(keyCtx(w.hostKeyId, { db: failing })));
    expect(codeOf(r.error)).toBe('LATE_FAILURE');
    const rows = await uses(w.hostKeyId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'read', refusedCode: null });
  });
});

describe('#5799 acknowledgeWakes by a host key', () => {
  it('an accepted empty acknowledgement records one wake_ack with count 0', async () => {
    const out = await ack(keyCtx(w.hostKeyId), []);
    expect(out).toMatchObject({ acknowledged: 0, unchanged: 0 });
    const rows = await uses(w.hostKeyId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'wake_ack', count: 0, refusedCode: null, operationId: null, hostId: HOST });
  });

  it('count is the newly acknowledged proofs only, not the unchanged ones', async () => {
    await mention('w0');
    const first = await due(keyCtx(w.hostKeyId));
    const pA = first.wakes[0].proof as string;
    expect(await ack(keyCtx(w.hostKeyId), [pA])).toMatchObject({ acknowledged: 1, unchanged: 0 });
    await mention('w1');
    const second = await due(keyCtx(w.hostKeyId));
    const pB = second.wakes.find((x: any) => x.worker.slug === 'w1')!.proof as string;
    const out = await ack(keyCtx(w.hostKeyId), [pA, pB]);
    expect(out).toMatchObject({ acknowledged: 1, unchanged: 1 });
    const acks = (await uses(w.hostKeyId)).filter((r) => r.action === 'wake_ack');
    expect(acks.map((r) => [r.count, r.refusedCode])).toEqual([[1, null], [1, null]]);
    // the existing records are untouched: the wake reads, and the effectful acknowledgements' own receipts, attributed to the key
    expect(await reads(w.hostKeyId)).toBe(2);
    const receipts = await db.workerWakeAck.findMany({ where: { workerId: { in: w.workers.map((x) => x.id) } } });
    expect(receipts).toHaveLength(2);
    expect(receipts.every((x) => x.ackedByAppKeyId === w.hostKeyId)).toBe(true);
  });

  it('a key that never held host:operate and a person record nothing', async () => {
    await ack(keyCtx(w.plainKeyId), []);
    await ack({ db, roles: [], userId: w.userId } as Context, []);
    expect(await db.hostKeyUse.count()).toBe(0);
  });

  it('every refusal is recorded apart, as wake_ack, with its code and count null', async () => {
    await mention('w0');
    const mine = (await due(keyCtx(w.hostKeyId))).wakes[0].proof as string;
    const cases: Array<[string, () => Promise<unknown>, string]> = [
      ['invalid proof', () => ack(keyCtx(w.hostKeyId), ['not-a-proof']), 'WAKE_PROOF_INVALID'],
      ['oversized batch', () => ack(keyCtx(w.hostKeyId), Array.from({ length: 201 }, () => mine)), 'BAD_USER_INPUT'],
      ['bound session', () => ack(keyCtx(w.hostKeyId, { sessionId: 's1' }), [mine]), 'APP_KEY_SESSION_BOUND'],
    ];
    for (const [name, call, code] of cases) {
      const r = await settle(call());
      expect(codeOf(r.error), name).toBe(code);
    }
    const rows = (await uses(w.hostKeyId)).filter((r) => r.action === 'wake_ack');
    expect(rows.map((r) => [r.count, r.refusedCode])).toEqual([[null, 'WAKE_PROOF_INVALID'], [null, 'BAD_USER_INPUT'], [null, 'APP_KEY_SESSION_BOUND']]);
  });

  it('a proof issued to another key is refused WAKE_PROOF_REQUESTER_MISMATCH and recorded', async () => {
    await mention('w0');
    const mine = (await due(keyCtx(w.hostKeyId))).wakes[0].proof as string;
    const r = await settle(ack(keyCtx(w.otherHostKeyId), [mine]));
    expect(codeOf(r.error)).toBe('WAKE_PROOF_REQUESTER_MISMATCH');
    expect((await uses(w.otherHostKeyId)).map((x) => [x.action, x.count, x.refusedCode])).toEqual([['wake_ack', null, 'WAKE_PROOF_REQUESTER_MISMATCH']]);
  });

  it('a stale proof is refused WAKE_PROOF_STALE and recorded', async () => {
    await mention('w0');
    const mine = (await due(keyCtx(w.hostKeyId))).wakes[0].proof as string;
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 16 * 60 * 1000 });
    const r = await settle(ack(keyCtx(w.hostKeyId), [mine]));
    vi.useRealTimers();
    expect(codeOf(r.error)).toBe('WAKE_PROOF_STALE');
    expect((await uses(w.hostKeyId)).filter((x) => x.action === 'wake_ack').map((x) => [x.count, x.refusedCode])).toEqual([[null, 'WAKE_PROOF_STALE']]);
  });

  it('the in-transaction re-check refusal is recorded and survives its rolled-back transaction', async () => {
    await mention('w0');
    const mine = (await due(keyCtx(w.hostKeyId))).wakes[0].proof as string;
    // a proof of this App but for a worker the key can no longer reach: retire it before the acknowledgement
    await db.worker.update({ where: { id: w.workers[0].id }, data: { retiredAt: new Date() } });
    const r = await settle(ack(keyCtx(w.hostKeyId), [mine]));
    expect(codeOf(r.error)).toBe('WAKE_PROOF_REQUESTER_MISMATCH');
    const rows = (await uses(w.hostKeyId)).filter((x) => x.action === 'wake_ack');
    expect(rows.map((x) => [x.count, x.refusedCode])).toEqual([[null, 'WAKE_PROOF_REQUESTER_MISMATCH']]);
  });
});

/** A db whose transactions cannot write a host_key_uses row: the audit insert throws, with no code. */
function failingAudit(): Context['db'] {
  const wrapTx = (tx: any) => new Proxy(tx, {
    get(t, p) {
      if (p === 'hostKeyUse') return { ...Reflect.get(t, p), create: async () => { throw new Error('audit insert failed'); } };
      const v = Reflect.get(t, p);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
  return new Proxy(db, {
    get(t, p) {
      if (p === '$transaction') return (fn: any, ...rest: any[]) => (t.$transaction as any)((tx: any) => fn(wrapTx(tx)), ...rest);
      const v = Reflect.get(t, p);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  }) as Context['db'];
}

describe('#5799 an admitted call never answers without its record (blind P2, P3)', () => {
  it('dueWakes: a failed audit insert fails the call and leaves no appKeyWakeRead row', async () => {
    await mention('w0');
    const r = await settle(due(keyCtx(w.hostKeyId, { db: failingAudit() })));
    expect(r.error).toBeTruthy();
    expect(await reads(w.hostKeyId)).toBe(0);
    expect(await db.hostKeyUse.count()).toBe(0);
  });

  it('acknowledgeWakes, empty batch: a failed audit insert fails the call', async () => {
    const r = await settle(ack(keyCtx(w.hostKeyId, { db: failingAudit() }), []));
    expect(r.error).toBeTruthy();
    expect(await db.hostKeyUse.count()).toBe(0);
  });

  it('acknowledgeWakes, nonempty batch: a failed audit insert rolls the acknowledgement back, and it can be repeated', async () => {
    await mention('w0');
    const proof = (await due(keyCtx(w.hostKeyId))).wakes[0].proof as string;
    const before = await db.hostKeyUse.count();
    const r = await settle(ack(keyCtx(w.hostKeyId, { db: failingAudit() }), [proof]));
    expect(r.error).toBeTruthy();
    expect(await db.hostKeyUse.count()).toBe(before);
    // Nothing was acknowledged: the same proof is still newly acknowledged by a later, healthy call.
    expect(await ack(keyCtx(w.hostKeyId), [proof])).toMatchObject({ acknowledged: 1, unchanged: 0 });
  });
});

describe('#5799 the historical host grant and the plain key (blind P3)', () => {
  it('a formerly scoped host key is refused and recorded under its latest grant\'s host', async () => {
    await db.appKeyScope.updateMany({ where: { appKeyId: w.hostKeyId, scope: 'host:operate' }, data: { revokedAt: new Date(), revokedByUserId: w.userId } });
    const r = await settle(due(keyCtx(w.hostKeyId)));
    expect(codeOf(r.error)).toBe('APP_KEY_SCOPE_REQUIRED');
    const r2 = await settle(ack(keyCtx(w.hostKeyId), []));
    expect(codeOf(r2.error)).toBe('APP_KEY_SCOPE_REQUIRED');
    expect((await uses(w.hostKeyId)).map((x) => [x.hostId, x.action, x.count, x.refusedCode])).toEqual([
      [HOST, 'read', null, 'APP_KEY_SCOPE_REQUIRED'],
      [HOST, 'wake_ack', null, 'APP_KEY_SCOPE_REQUIRED'],
    ]);
  });

  it('#5895: a plain key successfully acknowledging a nonempty batch records no host-key use', async () => {
    // Plain keys may reach only workers registered on no host.
    await registerHost(db, { appId: w.appId, hostId: HOST, label: HOST, pollIntervalSeconds: 600, workers: [] });
    await mention('w1');
    const wakes = (await due(keyCtx(w.plainKeyId))).wakes;
    expect(wakes).toHaveLength(1);
    expect(wakes[0].worker.id).toBe(w.workers[1].id);
    const proof = wakes[0].proof as string;
    // Issuing the proof records its ordinary App-key read; acknowledging it must add no read audit.
    expect(await reads(w.plainKeyId)).toBe(1);

    await expect(ack(keyCtx(w.plainKeyId), [proof])).resolves.toEqual({ acknowledged: 1, unchanged: 0 });
    const receipts = await db.workerWakeAck.findMany({ where: { workerId: w.workers[1].id } });
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ ackedByAppKeyId: w.plainKeyId });
    expect(await ack(keyCtx(w.plainKeyId), [proof])).toEqual({ acknowledged: 0, unchanged: 1 });
    expect(await reads(w.plainKeyId)).toBe(1);
    expect(await db.hostKeyUse.count()).toBe(0);
  });

  it('a plain key with an invalid nonempty proof is refused and records no host-key use', async () => {
    await mention('w1');
    const proof = (await due(keyCtx(w.plainKeyId))).wakes;
    // a plain key reads the workers registered on no host; the two workers are on HOST, so it has none to acknowledge
    expect(proof).toHaveLength(0);
    const r = await settle(ack(keyCtx(w.plainKeyId), ['not-a-proof']));
    expect(codeOf(r.error)).toBe('WAKE_PROOF_INVALID');
    expect(await db.hostKeyUse.count()).toBe(0);
  });
});
