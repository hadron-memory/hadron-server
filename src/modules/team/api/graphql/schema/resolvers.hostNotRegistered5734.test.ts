/**
 * #5734 / #5790 — HOST_NOT_REGISTERED: a host key that holds both scopes and its binding but has no live
 * registration is refused on due wakes, wake acknowledgement and batch reads, with no side effect and one message.
 * Scope and binding are judged before registration. cor:agt:070:01, cor:agt:080:22.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { randomBytes } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { waitForLockWaitersOfType } from '../../../../../shared/test/lockWait.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { ensureChannelWithRoot } from '../../../../platform/lib/channels.js';
import { appendChatMessage } from '../../../../platform/lib/chatRoot.js';
import { getMemoryEncryptionInfo } from '../../../../core/lib/nodeCrypto.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { joinHostForKey } from '../../../test/agentTeamHost.js';
import { batchKeyEntry } from './resolvers.deliveryBatch.js';
import { authorizeLegacyWakeWorkers, legacyWakeKeyScope } from '../../../lib/tickers/wakeKeyScope.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;

const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
async function code(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    return (e as GraphQLError).extensions?.code as string;
  }
  return undefined;
}

const appDeliveryChannels = () => db.workerDeliveryChannel.count({ where: { worker: { appId: app.id } } });
const NOT_REGISTERED_MESSAGE = 'Host has no live registration. Register the host and retry.';
async function refusal(p: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    return { code: (e as GraphQLError).extensions?.code as string, message: (e as GraphQLError).message };
  }
  throw new Error('expected the request to be refused');
}

let org: { id: string; urn: string };
let app: { id: string; urn: string };
let otherApp: { id: string };
let agentId: string;
let manager: { id: string };
let kit: { id: string; name: string };
let rook: { id: string; name: string };
let channel: { id: string; memoryId: string; loc: string; chatRootNodeId: string };
let hostKey: { id: string };   // attention:deliver + host:operate(orca1)
let otherHostKey: { id: string }; // attention:deliver + host:operate(orca2)
let bareKey: { id: string };   // attention:deliver only
let opOnlyKey: { id: string }; // host:operate only
let foreignKey: { id: string };
let neverKey: { id: string };

async function mkKey(appId: string, label: string) {
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  return db.appKey.create({ data: { id: generateId(), appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label }, select: { id: true } });
}
const keyCtx = (k: { id: string }, appId = app.id, extra: Partial<Context> = {}): Context =>
  ({ db, appId, appKeyId: k.id, organizationId: org.id, roles: [], ...extra }) as Context;
const read = (k: { id: string }, extra: Record<string, unknown> = {}, appId = app.id) =>
  Q.deliveryBatches({}, { appRef: appId, ...extra }, keyCtx(k, appId));

async function say(body: string, data: Record<string, unknown> = {}) {
  const enc = await getMemoryEncryptionInfo(db, channel.memoryId);
  return appendChatMessage(db, { id: channel.chatRootNodeId, memoryId: channel.memoryId, loc: channel.loc }, enc, async ({ tx, seq, msgNum }) =>
    tx.node.create({ data: { id: generateId(), memoryId: channel.memoryId, loc: `${channel.loc}:messages:${msgNum}`, name: msgNum, nodeType: 'chat-message', seq, messageChannelId: channel.id, content: body, data: { authorName: 'Ada', mentions: [], ...data } } }),
    { asChannel: true });
}

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Batches', urn: `batches-${n}.example` }, select: { id: true, urn: true } });
  manager = await db.user.create({ data: { githubId: 81_000_000 + n, githubUsername: `bt-m-${n}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(manager.id))).id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, urn: true } });
  otherApp = await db.app.create({ data: { organizationId: org.id, name: 'Other', urn: `${org.urn}:other` }, select: { id: true } });
  kit = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name: 'Kit', slug: 'kit' }, select: { id: true, name: true } });
  rook = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name: 'Rook', slug: 'rook' }, select: { id: true, name: true } });
  const memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agentId } });
  const made = await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'team', createdBy: manager.id });
  channel = { id: made.channel.id, memoryId: memory.id, loc: 'chats:team', chatRootNodeId: made.rootId };
  for (const w of [kit, rook]) await db.registerEntry.create({ data: { id: generateId(), appId: app.id, channelId: channel.id, attendeeWorkerId: w.id, role: 'BOTH' } });
  hostKey = await mkKey(app.id, 'orca1');
  otherHostKey = await mkKey(app.id, 'orca2');
  bareKey = await mkKey(app.id, 'bare');
  opOnlyKey = await mkKey(app.id, 'op-only');
  foreignKey = await mkKey(otherApp.id, 'foreign');
  neverKey = await mkKey(app.id, 'never-registered');
  // #5259: a host key is granted only for a host joined to the App.
  const grant = async (k: { id: string }, scope: string, hostId?: string) => {
    if (hostId) await joinHostForKey(db, k.id, hostId);
    return M.grantAppKeyScope({}, { id: k.id, scope, ...(hostId ? { hostId } : {}) }, ctx(manager.id));
  };
  await grant(hostKey, 'attention:deliver'); await grant(hostKey, 'host:operate', 'orca1');
  await grant(otherHostKey, 'attention:deliver'); await grant(otherHostKey, 'host:operate', 'orca2');
  await grant(bareKey, 'attention:deliver');
  await grant(opOnlyKey, 'host:operate', 'orca1');
  await grant(neverKey, 'attention:deliver'); await grant(neverKey, 'host:operate', 'never');
  // orca1 launches Kit only; orca2 launches Rook only.
  await M.registerHost({}, { input: { appRef: app.id, label: 'Orca 1', pollIntervalSeconds: 60, workers: [{ worker: kit.id, family: 'claude', worktrees: [] }] } }, keyCtx(hostKey));
  await M.registerHost({}, { input: { appRef: app.id, label: 'Orca 2', pollIntervalSeconds: 60, workers: [{ worker: rook.id, family: 'claude', worktrees: [] }] } }, keyCtx(otherHostKey));
});

// Both workers are mentioned, and the window (the app floor) has long passed.
async function postForBoth() {
  await say('hello @kit and @rook', { mentions: ['kit', 'rook'] });
  await db.node.updateMany({ where: { messageChannelId: channel.id }, data: { createdAt: new Date(Date.now() - 3600_000) } });
}

describe('#5734 host registration refusal', () => {
  const lose = () => db.hostRegistration.updateMany({ where: { appId: app.id, hostId: 'orca1' }, data: { lostAt: new Date() } });
  const due = (preview = false, key = hostKey) => Q.dueWakes({}, { appRef: app.id, preview }, keyCtx(key));
  const ackBatches = (ids: string[]) => M.acknowledgeDeliveryBatches({}, { batchIds: ids }, keyCtx(hostKey));

  it.each(['lost', 'never'] as const)('a %s registered host gets the new refusal on due wakes', async state => {
    if (state === 'lost') await lose();
    else expect(await db.hostRegistration.count({ where: { appId: app.id, hostId: 'never' } })).toBe(0);
    const used = state === 'never' ? neverKey : hostKey;
    const before = await db.appKeyWakeRead.count({ where: { appKeyId: used.id } });
    expect(await refusal(due(false, used))).toEqual({ code: 'HOST_NOT_REGISTERED', message: NOT_REGISTERED_MESSAGE });
    expect(await db.appKeyWakeRead.count({ where: { appKeyId: used.id } })).toBe(before);
  });

  it('preview refuses a lost host', async () => {
    await lose();
    await expect(due(true)).rejects.toMatchObject({ message: expect.stringMatching(/register/i), extensions: { code: 'HOST_NOT_REGISTERED' } });
  });

  it('a lost host cannot acknowledge a wake proof issued before loss', async () => {
    await postForBoth();
    const page = await due();
    expect(page.wakes.length).toBeGreaterThan(0);
    await lose();
    expect(await code(M.acknowledgeWakes({}, { proofs: [page.wakes[0].proof] }, keyCtx(hostKey)))).toBe('HOST_NOT_REGISTERED');
    expect(await db.workerWakeAck.count()).toBe(0);
  });

  it.each(['lost', 'never'] as const)('a %s registered host gets the new refusal on batch read', async state => {
    if (state === 'lost') await lose();
    else expect(await db.hostRegistration.count({ where: { appId: app.id, hostId: 'never' } })).toBe(0);
    const used = state === 'never' ? neverKey : hostKey;
    const before = await appDeliveryChannels();
    expect(await refusal(read(used))).toEqual({ code: 'HOST_NOT_REGISTERED', message: NOT_REGISTERED_MESSAGE });
    expect(await appDeliveryChannels()).toBe(before);
    expect(before).toBe(0);
  });

  it('a lost host gets the new refusal on an empty batch acknowledgement and records it', async () => {
    await lose();
    expect(await code(ackBatches([]))).toBe('HOST_NOT_REGISTERED');
    const uses = await db.hostKeyUse.findMany({ where: { appKeyId: hostKey.id, action: 'deliver' } });
    expect(uses).toHaveLength(1);
    expect(uses[0].refusedCode).toBe('HOST_NOT_REGISTERED');
  });

  it('rechecks registration after entry for both deciding transactions', async () => {
    const key = { appKeyId: hostKey.id, appId: app.id };
    const wakeEntry = await legacyWakeKeyScope(db, key);
    const batchEntry = await batchKeyEntry(keyCtx(hostKey), app.id);
    await lose();
    expect(await code(db.$transaction(tx => authorizeLegacyWakeWorkers(tx, key, wakeEntry.hostId, [])))).toBe('HOST_NOT_REGISTERED');
    expect(await code(db.$transaction(tx => batchEntry.authorize(tx)))).toBe('HOST_NOT_REGISTERED');
    expect(await db.appKeyWakeRead.count({ where: { appKeyId: hostKey.id } })).toBe(0);
  });

  // #5790 F3: not a transaction count. The proxy hands each transaction callback a client that watches for the deciding
  // registration read (the raw `host_registrations ... FOR SHARE` read, matched by that shape) and loses the registration
  // just before it runs. Any other read of that table is recorded as 'other-registration-read'; the order assertions
  // fail if one came first, and fail loudly (no 'lose') if the read moves to a form this proxy cannot see.
  function loseBeforeRegistrationRead(events: string[]) {
    const original = db.$transaction.bind(db);
    const wrapTx = (tx: any) => new Proxy(tx, { get(target, prop) {
      const value = Reflect.get(target, prop);
      if (prop !== '$queryRaw' || typeof value !== 'function') return value;
      return async (...args: any[]) => {
        const text = Array.isArray(args[0]) ? args[0].join('') : String((args[0] as any)?.sql ?? args[0]);
        const registrationRead = /host_registrations/i.test(text);
        const deciding = registrationRead && /FOR\s+SHARE/i.test(text);
        if (registrationRead && !deciding) events.push('other-registration-read');
        if (deciding && !events.includes('lose')) { await lose(); events.push('lose'); }
        if (deciding) events.push('deciding-read');
        return value.apply(target, args);
      };
    } });
    return (async (...args: any[]) => {
      if (typeof args[0] !== 'function') return (original as any)(...args);
      const fn = args[0];
      return (original as any)((tx: any) => { events.push('tx-begin'); return fn(wrapTx(tx)); }, ...args.slice(1));
    }) as typeof db.$transaction;
  }
  const orderOf = (events: string[]) => {
    const lost = events.indexOf('lose');
    expect(lost).toBeGreaterThan(-1);
    // The loss came inside a transaction that had begun, with no other registration read before it, and the FOR SHARE
    // read that decides came after it (so the window was exercised, not an earlier liveness read).
    expect(events.slice(0, lost)).toContain('tx-begin');
    expect(events.slice(0, lost)).not.toContain('other-registration-read');
    expect(events.slice(0, lost)).not.toContain('deciding-read');
    expect(events.indexOf('deciding-read')).toBeGreaterThan(lost);
  };

  it('due-wake read refuses a host lost after selection but before the deciding registration read', async () => {
    await postForBoth();
    const events: string[] = [];
    const watching = loseBeforeRegistrationRead(events); // binds the real $transaction before the spy replaces it
    const spy = vi.spyOn(db, '$transaction').mockImplementation(watching);
    try {
      expect(await refusal(due())).toEqual({ code: 'HOST_NOT_REGISTERED', message: NOT_REGISTERED_MESSAGE });
    } finally { spy.mockRestore(); }
    orderOf(events);
    expect(await db.appKeyWakeRead.count({ where: { appKeyId: hostKey.id } })).toBe(0);
  });

  it('batch read refuses a host lost after entry but before its deciding registration read', async () => {
    const events: string[] = [];
    const wrapped = new Proxy(db, { get(target, prop) {
      return prop === '$transaction' ? loseBeforeRegistrationRead(events) : Reflect.get(target, prop);
    } });
    expect(await refusal(Q.deliveryBatches({}, { appRef: app.id }, keyCtx(hostKey, app.id, { db: wrapped })))).toEqual({ code: 'HOST_NOT_REGISTERED', message: NOT_REGISTERED_MESSAGE });
    orderOf(events);
    expect(await appDeliveryChannels()).toBe(0);
  });

  it.each(['attention:deliver', 'host:operate'] as const)('missing %s wins over both live and lost registration', async scope => {
    await M.revokeAppKeyScope({}, { id: hostKey.id, scope }, ctx(manager.id));
    for (const lost of [false, true]) {
      if (lost) await lose();
      expect(await code(due())).toBe('APP_KEY_SCOPE_REQUIRED');
      expect(await code(read(hostKey))).toBe('APP_KEY_SCOPE_REQUIRED');
    }
  });

  it('a changed host binding wins over a lost registration', async () => {
    const key = { appKeyId: hostKey.id, appId: app.id };
    const wakeEntry = await legacyWakeKeyScope(db, key);
    const batchEntry = await batchKeyEntry(keyCtx(hostKey), app.id);
    await M.revokeAppKeyScope({}, { id: hostKey.id, scope: 'host:operate' }, ctx(manager.id));
    await lose();
    expect(await code(db.$transaction(tx => authorizeLegacyWakeWorkers(tx, key, wakeEntry.hostId, [])))).toBe('APP_KEY_SCOPE_REQUIRED');
    expect(await code(db.$transaction(tx => batchEntry.authorize(tx)))).toBe('APP_KEY_SCOPE_REQUIRED');
  });

  // #5792: coverage pin for the compare `scope.hostId !== expectedHostId` in authorizeLegacyWakeWorkers. The control above revokes
  // host:operate, so legacyWakeKeyScope throws before the compare. Only a LIVE host:operate for a DIFFERENT host reaches it; with the
  // compare removed the answer here becomes HOST_NOT_REGISTERED (host B has a record but no registration), so this fails on that mutant.
  it('wake authorize rejects a live host binding moved after entry', async () => {
    const key = { appKeyId: hostKey.id, appId: app.id };
    const wakeEntry = await legacyWakeKeyScope(db, key);
    expect(wakeEntry.hostId).toBe('orca1');
    await M.revokeAppKeyScope({}, { id: hostKey.id, scope: 'host:operate' }, ctx(manager.id));
    // The suite's grant path: a host record for B (joinHostForKey), so the re-grant is not HOST_NOT_FOUND. B is not orca2 and has no registration.
    await joinHostForKey(db, hostKey.id, 'orca3');
    await M.grantAppKeyScope({}, { id: hostKey.id, scope: 'host:operate', hostId: 'orca3' }, ctx(manager.id));
    expect(await db.hostRegistration.count({ where: { appId: app.id, hostId: 'orca3' } })).toBe(0);
    await lose();
    expect(await code(db.$transaction(tx => authorizeLegacyWakeWorkers(tx, key, wakeEntry.hostId, [])))).toBe('APP_KEY_SCOPE_REQUIRED');
  });

  it('the same key works again after host registration', async () => {
    await lose();
    await M.registerHost({}, { input: { appRef: app.id, label: 'Orca 1', pollIntervalSeconds: 60, workers: [{ worker: kit.id, family: 'claude', worktrees: [] }] } }, keyCtx(hostKey));
    expect(await code(due())).toBeUndefined();
    expect(await code(read(hostKey))).toBeUndefined();
    expect(await code(ackBatches([]))).toBeUndefined();
  });

  it('a batch proof from before loss still refuses with requester mismatch and moves nothing', async () => {
    await postForBoth();
    const [batch] = (await read(hostKey)).batches;
    await lose();
    expect(await code(ackBatches([batch.id]))).toBe('WAKE_PROOF_REQUESTER_MISMATCH');
    expect(await db.workerDeliveryChannel.count()).toBe(0);
  });
});
