/** #4635, cor:sec:010:05: the REVEAL and auto-delete DELETE events name the reader, session and read client (never a value). */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { withGrantsTriggerOff } from '../../../test/secretAutoDeleteTrigger.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { upsertPlatformActions } from '../../../lib/grants/actions.js';
import { createPendingGrant } from '../../../lib/grants/create.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { insertSoftPasskey, softPasskey } from '../../../../auth/test/softPasskey.js';
import { createGrantSigningRequestInTransaction } from '../../../lib/signing/grantRequests.js';
import { openGrantProofCeremony, proveForGrantSigning, currentGrantSigningChallenge, completeGrantSigning } from '../../../lib/signing/grantCeremony.js';
import { secretSweepTick } from '../../../jobs/secretSweep.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

let ownerId: string, appId: string, secretId: string, workerId: string;
let SESSION = '';
const ctx = (): Context => ({ db, userId: ownerId, sessionId: SESSION, roles: [] });
const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const reveal = (clientId: string) => runAsActor({ workerId, agentId: null }, () => resolvers.Mutation.revealSecret({}, { clientId }, ctx()));
const failure = (p: Promise<unknown>) => p.then(() => 'OK', e => e.extensions?.code ?? e.code ?? String(e));

beforeEach(async () => {
  vi.stubEnv('SECRET_ROOT_KEY', '22'.repeat(32));
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  vi.stubEnv('PASSKEY_RP_ID', 'example.test');
  vi.stubEnv('SIGNING_CEREMONY_ORIGINS', 'https://sign.example.test');
  await cleanDb(db); await upsertPlatformActions(db);
  ownerId = (await db.user.create({ data: { handle: `s6-${generateId()}` } })).id;
  appId = (await db.app.create({ data: { name: 'S6', ownerUserId: ownerId, urn: `${generateId().toLowerCase()}.test:s6` } })).id;
  const agent = await db.agent.create({ data: { ownerUserId: ownerId, name: 'S6', urn: `${generateId().toLowerCase()}:ag` } });
  workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId: agent.id, name: 's6', slug: 's6' } })).id;
  SESSION = (await db.session.create({ data: { id: generateId(), appId, workerId, agentId: agent.id } as never })).id;
  secretId = (await resolvers.Mutation.createSecret({}, { ownerType: 'app', ownerRef: appId, name: 'tok', kind: 'generic', value: 's6-canary' }, ctx())).id;
  await resolvers.Mutation.updateSecret({}, { ref: secretId, value: 's6-latest' }, ctx());
});
afterEach(() => vi.unstubAllEnvs());

/** Generic grant door intentionally used: runtime pins must reach the read on the S3 baseline. No trigger bypass. */
async function client(mark = 'delete', maxUses: number | null = 1, expiresAt: Date | null = null, signed = true) {
  const grantId = await db.$transaction(tx => createPendingGrant(tx, { appId, requester: { userId: ownerId, workerId: null, sessionId: null },
    holder: { kind: 'worker', id: workerId }, action: 'secret.reveal', values: { secret: secretId, 'auto-delete': mark },
    maxUses, expiresAt, reason: 'S6 acceptance', canReadMemory: async () => false }));
  if (signed) await sign(grantId);
  if (!signed) await db.secretReadClient.create({ data: { id: generateId(), appId, grantId, secretId, secretName: 'tok', issuerUserId: ownerId, selfIssued: false } });
  const row = await db.secretReadClient.findUnique({ where: { grantId } });
  return { grantId, clientId: row?.id ?? '' };
}
async function sign(grantId: string) {
    const key = softPasskey(); await insertSoftPasskey(db, ownerId, key, { rpId: 'example.test' });
    const request = await db.$transaction(tx => createGrantSigningRequestInTransaction(tx, grantId, { appId, requester: { userId: ownerId, appId: null, workerId: null, sessionId: null } }));
    const requestId = request.id;
    const browserNonceHash = hash(generateId());
    const proof = await openGrantProofCeremony(db, { requestId, browserNonceHash });
    const assertion = (challenge: string, counter: number) => key.assert({ payload: Buffer.alloc(0), rawChallenge: Buffer.from(challenge, 'base64url'), origin: 'https://sign.example.test', rpId: 'example.test', counter });
    const proved = await proveForGrantSigning(db, { requestId, ceremonyId: proof.ceremonyId, browserNonceHash, credentialId: key.credentialId,
      assertion: assertion(proof.challenge, 1), rpId: 'example.test', origins: ['https://sign.example.test'] });
    if (proved.outcome !== 'open' || !proved.canSign || !proved.sessionNonce) throw new Error('S6 signing proof refused: ' + JSON.stringify(proved));
    const nonce = hash(proved.sessionNonce);
    const challenge = await currentGrantSigningChallenge(db, { requestId, browserNonceHash: nonce, rpId: 'example.test' });
    await completeGrantSigning(db, { requestId, ceremonyId: challenge.ceremonyId, browserNonceHash: nonce, credentialId: key.credentialId, assertion: assertion(challenge.challenge, 2) });
}

const eventsOf = (kind: string) => db.secretEvent.findMany({ where: { secretId, kind }, orderBy: [{ at: 'asc' }, { seq: 'asc' }] });
async function dbDeadline(seconds: number): Promise<Date> {
  const [row] = await db.$queryRaw<Array<{ deadline: Date }>>`SELECT (clock_timestamp() AT TIME ZONE 'UTC') + ${seconds} * interval '1 second' AS deadline`;
  return row.deadline;
}
/** Makes a SIGNED grant's window already over, after signing succeeded with a generous window (no race with setup time). */
const makeDue = (grantId: string, agoSeconds: number) => withGrantsTriggerOff('grants_guard', (tx) =>
  tx.$executeRaw`UPDATE grants SET expires_at = (clock_timestamp() AT TIME ZONE 'UTC') - ${agoSeconds} * interval '1 second' WHERE id = ${grantId}`);

describe('#4635 event attribution (cor:sec:010:05)', () => {
  it('(1) a last-read reveal: the REVEAL and the DELETE rows carry the same actor, session, worker and client', async () => {
    const a = await client();
    await reveal(a.clientId);
    const [rev] = await eventsOf('REVEAL'); const [del] = await eventsOf('DELETE');
    expect(rev).toMatchObject({ outcome: 'OK', actorUserId: ownerId, workerId, sessionId: SESSION, clientId: a.clientId });
    expect(del).toMatchObject({ actorUserId: ownerId, workerId, sessionId: SESSION, clientId: a.clientId });
  });

  it('(1) a refused read of a known client names the client too', async () => {
    const a = await client('keep', 1); await reveal(a.clientId);
    expect(await failure(reveal(a.clientId))).toBe('SECRET_READ_CLIENT_SPENT');
    const rows = await eventsOf('REVEAL');
    expect(rows.map(r => r.outcome)).toEqual(['OK', 'SECRET_READ_CLIENT_SPENT']);
    expect(rows.every(r => r.clientId === a.clientId)).toBe(true);
  });

  it('(3) a sweep DELETE names the client whose signed window made the secret due, and no actor', async () => {
    const a = await client('delete', null, await dbDeadline(600));
    expect((await db.grant.findUniqueOrThrow({ where: { id: a.grantId } })).signatureId).not.toBeNull();
    await makeDue(a.grantId, 2);
    expect(await secretSweepTick(db)).toMatchObject({ deleted: 1 });
    const [del] = await eventsOf('DELETE');
    expect(del).toMatchObject({ actorUserId: null, workerId: null, sessionId: null, runId: null, clientId: a.clientId });
  }, 30_000);

  it('(3) with two due signed windows the sweep names the one that ended first', async () => {
    const early = await client('delete', null, await dbDeadline(600));
    const late = await client('delete', null, await dbDeadline(600));
    await makeDue(late.grantId, 3600); await makeDue(early.grantId, 7200);
    expect(await secretSweepTick(db)).toMatchObject({ deleted: 1 });
    const dels = await eventsOf('DELETE');
    expect(dels).toHaveLength(1);
    expect(dels[0].clientId).toBe(early.clientId);
  }, 30_000);

  it('(1) a wrong holder gets the uniform not-found, and the row names the real client; an unknown client leaves no row', async () => {
    const a = await client('keep', 5);
    const other = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId: (await db.worker.findUniqueOrThrow({ where: { id: workerId } })).agentId, name: 'other', slug: 'other' } })).id;
    const asOther = (id: string) => runAsActor({ workerId: other, agentId: null }, () => resolvers.Mutation.revealSecret({}, { clientId: id }, ctx()));
    expect(await failure(asOther(a.clientId))).toBe('SECRET_READ_CLIENT_NOT_FOUND');
    const rows = await eventsOf('REVEAL');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'SECRET_READ_CLIENT_NOT_FOUND', clientId: a.clientId });
    expect(await failure(asOther(generateId()))).toBe('SECRET_READ_CLIENT_NOT_FOUND');
    expect(await eventsOf('REVEAL')).toHaveLength(1);
  });

  it('(5) a manual delete with no read client keeps a null client, and keeps its actor', async () => {
    await client('keep', 5);
    await resolvers.Mutation.deleteSecret({}, { ref: secretId }, { db, userId: ownerId, roles: [] });
    const [del] = await eventsOf('DELETE');
    expect(del).toMatchObject({ clientId: null, actorUserId: ownerId });
  });

  it('(4) no event holds a value', async () => {
    const a = await client(); await reveal(a.clientId);
    const text = JSON.stringify(await db.secretEvent.findMany({ where: { secretId } }), (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    expect(text).not.toContain('s6-canary'); expect(text).not.toContain('s6-latest');
  });
});
