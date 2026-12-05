/**
 * #4434 (follow-up of #4198, cor:sec:060:02 R5, cor:acl:140:06): an AGENT-held `secret.reveal` grant is read through the role agent's
 * live workers in the client's App. Everything else about the read stays as S3 built it (one use per read, USE + REVEAL events, the
 * uniform not-found, a refused read on a known client recorded).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { PLATFORM_ACTIONS, upsertPlatformActions } from '../../../lib/grants/actions.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { lockAuthorityAnchors } from '../../../../auth/lib/auth/authorityAnchors.js';
import { endHeldGrants } from '../../../lib/grants/departure.js';
import { grantTermsBytes } from '../../../lib/grants/terms.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

let ownerId: string; let appId: string; let app2Id: string; let secretId: string;
let roleAgentId: string; let otherAgentId: string; let childAgentId: string;
let w1: string; let w2: string; let otherAppWorkerId: string; let otherAgentWorker: string; let childWorker: string;
const ctxOf = (userId: string): Context => ({ db, userId, roles: [] } as unknown as Context);
const asWorker = (id: string | null, p: () => Promise<unknown>) => runAsActor({ workerId: id, agentId: null }, p);
const reveal = (workerId: string | null, clientId: string): Promise<any> => asWorker(workerId, () => resolvers.Mutation.revealSecret({}, { clientId }, ctxOf(ownerId)));
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: { extensions?: { code?: string } }) => e.extensions?.code ?? String(e));

async function activate(id: string) {
  await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('ALTER TABLE grants DISABLE TRIGGER grants_guard');
    await tx.$executeRawUnsafe(`UPDATE grants SET activated_at = (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 minute', verification_kind = 'passkey', verified_by = $2, issuer_user_id = $2 WHERE id = $1`, id, ownerId);
    await tx.$executeRawUnsafe('ALTER TABLE grants ENABLE TRIGGER grants_guard');
  });
}
const issue = (holderKind: 'AGENT' | 'APP' | 'USER' | 'WORKER', holderRef: string | null, maxReads = 3): Promise<any> =>
  resolvers.Mutation.issueSecretReadClient({}, { input: { secretRef: secretId, holderKind, holderRef, autoDelete: false, maxReads, reason: 'need it' } }, ctxOf(ownerId));

const savedEnv = { enc: process.env.HADRON_ENCRYPTION_KEY, root: process.env.SECRET_ROOT_KEY };
afterEach(() => {
  for (const [k, v] of [['HADRON_ENCRYPTION_KEY', savedEnv.enc], ['SECRET_ROOT_KEY', savedEnv.root]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

beforeEach(async () => {
  process.env.HADRON_ENCRYPTION_KEY = '11'.repeat(32);
  process.env.SECRET_ROOT_KEY = '22'.repeat(32);
  await cleanDb(db); await upsertPlatformActions(db);
  ownerId = (await db.user.create({ data: { email: `${generateId()}@s4.test` } })).id;
  const mkApp = async (name: string) => (await db.app.create({ data: { name, ownerUserId: ownerId, urn: `${generateId().toLowerCase()}:${name}` } })).id;
  appId = await mkApp('ahr'); app2Id = await mkApp('ahr2');
  const mkAgent = async (slug: string, extra: Record<string, unknown> = {}) =>
    (await db.agent.create({ data: { ownerUserId: ownerId, name: slug, urn: `${generateId().toLowerCase()}:${slug}`, ...extra } as never })).id;
  roleAgentId = await mkAgent('role'); otherAgentId = await mkAgent('other'); childAgentId = await mkAgent('child', { extendsAgentId: roleAgentId });
  for (const a of [roleAgentId, otherAgentId, childAgentId]) await db.appAgent.create({ data: { appId, agentId: a } });
  await db.appAgent.create({ data: { appId: app2Id, agentId: roleAgentId } });
  const mkWorker = async (app: string, agent: string, slug: string) => (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app, agentId: agent, name: slug, slug } })).id;
  w1 = await mkWorker(appId, roleAgentId, 'w1'); w2 = await mkWorker(appId, roleAgentId, 'w2');
  otherAppWorkerId = await mkWorker(app2Id, roleAgentId, 'w-app2');
  otherAgentWorker = await mkWorker(appId, otherAgentId, 'w-other');
  childWorker = await mkWorker(appId, childAgentId, 'w-child');
  secretId = (await resolvers.Mutation.createSecret({}, { ownerType: 'app', ownerRef: appId, name: 'tok', kind: 'generic', value: 'hunter2' }, ctxOf(ownerId))).id;
});

describe('#4434 agent-held secret.reveal', () => {
  it('declares secret.reveal with the reach WORKER_OR_ROLE_AGENT', () => {
    expect(PLATFORM_ACTIONS.find((a) => a.name === 'secret.reveal')?.reach).toBe('WORKER_OR_ROLE_AGENT');
  });

  it('a live worker of the role agent reads once: one use, one USE grant event, one REVEAL secret event; a sibling worker reads under the same grant', async () => {
    const r = await issue('AGENT', roleAgentId);
    await activate(r.grantId);
    expect(await reveal(w1, r.clientId)).toMatchObject({ secretName: 'tok', value: JSON.stringify('hunter2'), readsLeft: 2 });
    expect((await db.grant.findUniqueOrThrow({ where: { id: r.grantId } })).useCount).toBe(1);
    expect(await db.grantEvent.count({ where: { grantId: r.grantId, action: 'USE' } })).toBe(1);
    expect(await db.secretEvent.count({ where: { secretId, kind: 'REVEAL', outcome: 'OK' } })).toBe(1);
    expect(await code(reveal(w2, r.clientId))).toBe('OK');
    expect((await db.grant.findUniqueOrThrow({ where: { id: r.grantId } })).useCount).toBe(2);
  });

  it.each([
    ['a worker of the same role agent bound in a DIFFERENT App', () => otherAppWorkerId],
    ['a worker of a different agent', () => otherAgentWorker],
    ['a worker of an agent that EXTENDS the holder agent, in the same App (cor:acl:140:06 S6)', () => childWorker],
  ])('refuses %s with the uniform not-found, spends nothing, and records the refusal on the known client', async (_n, who) => {
    const r = await issue('AGENT', roleAgentId);
    await activate(r.grantId);
    expect(await code(reveal(who(), r.clientId))).toBe('SECRET_READ_CLIENT_NOT_FOUND');
    expect((await db.grant.findUniqueOrThrow({ where: { id: r.grantId } })).useCount).toBe(0);
    expect(await db.grantEvent.count({ where: { grantId: r.grantId, action: 'USE' } })).toBe(0);
    expect(await db.secretEvent.count({ where: { secretId, kind: 'REVEAL', outcome: 'SECRET_READ_CLIENT_NOT_FOUND' } })).toBe(1);
  });

  it('refuses a RETIRED worker of the holder agent the same way', async () => {
    const r = await issue('AGENT', roleAgentId);
    await activate(r.grantId);
    await db.worker.update({ where: { id: w2 }, data: { retiredAt: new Date() } });
    expect(await code(reveal(w2, r.clientId))).toBe('SECRET_READ_CLIENT_NOT_FOUND');
    expect((await db.grant.findUniqueOrThrow({ where: { id: r.grantId } })).useCount).toBe(0);
    expect(await code(reveal(w1, r.clientId))).toBe('OK');
  });

  it('stops reaching the workers once the agent is uninstalled from the App (judged at the read, not at issue)', async () => {
    const r = await issue('AGENT', roleAgentId);
    await activate(r.grantId);
    await db.appAgent.delete({ where: { appId_agentId: { appId, agentId: roleAgentId } } });
    expect(await code(reveal(w1, r.clientId))).toBe('SECRET_READ_CLIENT_NOT_FOUND');
    expect((await db.grant.findUniqueOrThrow({ where: { id: r.grantId } })).useCount).toBe(0);
  });

  it('stops reaching the workers once the agent is no longer LICENSED in the App, with the agent still installed and its worker live', async () => {
    const lessor = (await db.user.create({ data: { email: `${generateId()}@s4.test` } })).id;
    const licensed = (await db.agent.create({ data: { ownerUserId: lessor, name: 'lic', urn: `${generateId().toLowerCase()}:lic` } as never })).id;
    await db.appAgent.create({ data: { appId, agentId: licensed } });
    await db.agentSubscription.create({ data: { userId: ownerId, agentId: licensed, activatedAt: new Date() } });
    const worker = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId: licensed, name: 'wl', slug: 'wl' } })).id;
    const r = await issue('AGENT', licensed);
    await activate(r.grantId);
    expect(await code(reveal(worker, r.clientId))).toBe('OK');
    await db.agentSubscription.update({ where: { userId_agentId: { userId: ownerId, agentId: licensed } }, data: { revokedAt: new Date() } });
    expect(await db.appAgent.count({ where: { appId, agentId: licensed } })).toBe(1);
    expect(await code(reveal(worker, r.clientId))).toBe('SECRET_READ_CLIENT_NOT_FOUND');
    expect((await db.grant.findUniqueOrThrow({ where: { id: r.grantId } })).useCount).toBe(1);
    expect(await db.secretEvent.count({ where: { secretId, kind: 'REVEAL', outcome: 'SECRET_READ_CLIENT_NOT_FOUND' } })).toBe(1);
  });

  it('an agent-held secret.reveal grant is signable: its terms bytes name the agent holder (the activation ceremony is holder-neutral)', async () => {
    const r = await issue('AGENT', roleAgentId);
    const g = await db.grant.findUniqueOrThrow({ where: { id: r.grantId } });
    const bytes = grantTermsBytes({ appId, holder: { kind: 'agent', id: roleAgentId }, action: 'secret.reveal',
      values: g.values as Record<string, unknown>, startsAt: g.startsAt, expiresAt: g.expiresAt, maxUses: g.maxUses, reason: g.reason });
    expect(Buffer.from(bytes as never).toString('utf8')).toContain(roleAgentId);
    expect(g.agentId).toBe(roleAgentId);
    expect(g.workerId).toBeNull();
  });

  it('issuing an AGENT-held client takes the agent authority anchor: a revoker holding it exclusively makes the issue wait, and a worker-held issue does not wait', async () => {
    const settled = async (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => true, () => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);
    let agentIssue: Promise<any> | undefined; let waited: boolean | undefined; let workerIssueDone: boolean | undefined;
    await db.$transaction(async (tx) => {
      await lockAuthorityAnchors(tx, [{ kind: 'agent', id: roleAgentId }], 'exclusive');
      agentIssue = issue('AGENT', roleAgentId);
      const workerIssue = issue('WORKER', w1);
      workerIssueDone = await settled(workerIssue, 5000);
      expect((await workerIssue)?.clientId).toBeTruthy(); // the control must have SUCCEEDED, not merely settled
      // Parked on a lock, observed in the database (not inferred from a timeout, which a slow issue would also satisfy).
      let parked = 0;
      for (let i = 0; i < 100 && parked === 0; i++) {
        await new Promise((res) => setTimeout(res, 50));
        parked = Number((await tx.$queryRaw<Array<{ n: bigint }>>`SELECT count(*)::bigint AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`)[0].n);
      }
      waited = parked === 0;
    }, { timeout: 30000 });
    expect(workerIssueDone).toBe(true);
    expect(waited).toBe(false);
    expect((await agentIssue)?.clientId).toBeTruthy();
  });

  it('an agent-held client is refused to a person (no worker bound) with the same uniform answer', async () => {
    const r = await issue('AGENT', roleAgentId);
    await activate(r.grantId);
    expect(await code(reveal(null, r.clientId))).toBe('SECRET_READ_CLIENT_NOT_FOUND');
  });

  it('an agent that is not installed in the App is refused at request, as is an unknown agent id', async () => {
    const stranger = (await db.agent.create({ data: { ownerUserId: ownerId, name: 's', urn: `${generateId().toLowerCase()}:s` } as never })).id;
    expect(await code(issue('AGENT', stranger))).toBe('GRANT_HOLDER_NOT_ALLOWED');
    expect(await code(issue('AGENT', 'nosuchagent'))).toBe('GRANT_HOLDER_NOT_ALLOWED');
    expect(await db.secretReadClient.count({ where: { secretId } })).toBe(0);
  });

  it('an App-held reveal client is still refused at request, and leaves nothing', async () => {
    expect(await code(issue('APP', appId))).toBe('GRANT_HOLDER_NOT_ALLOWED');
    // Nor may an APP kind carry a live worker's or agent's id through to a worker- or agent-held grant.
    expect(await code(issue('APP', w1))).toBe('GRANT_HOLDER_NOT_ALLOWED');
    expect(await code(issue('APP', roleAgentId))).toBe('GRANT_HOLDER_NOT_ALLOWED');
    expect(await db.secretReadClient.count({ where: { secretId } })).toBe(0);
    expect(await db.grant.count({ where: { appId } })).toBe(0);
  });

  it('a person-held grant still reaches no worker', async () => {
    const r = await issue('USER', null);
    await activate(r.grantId);
    expect(await code(reveal(w1, r.clientId))).toBe('SECRET_READ_CLIENT_NOT_FOUND');
    expect((await db.grant.findUniqueOrThrow({ where: { id: r.grantId } })).useCount).toBe(0);
  });
});

// BLIND review of #4679 at 98bee1b6 (F1, F2, F6): the reach read is not the only judge of a read. The grant ROW is the serialization point,
// because every departure writes holder_departed_at on it under its lock and the reveal takes the same row FOR UPDATE and refuses a grant
// that is no longer live.
describe('#4434 reach and departure on the reveal door', () => {
  it('a WORKER-held grant is unusable by a sibling worker of the same agent (the agent branch must not widen it)', async () => {
    const r = await issue('WORKER', w1);
    await activate(r.grantId);
    expect(await code(reveal(w2, r.clientId))).toBe('SECRET_READ_CLIENT_NOT_FOUND');
    expect((await db.grant.findUniqueOrThrow({ where: { id: r.grantId } })).useCount).toBe(0);
    expect(await code(reveal(w1, r.clientId))).toBe('OK');
    expect((await db.grant.findUniqueOrThrow({ where: { id: r.grantId } })).useCount).toBe(1);
  });

  it('refuses every worker once the holder agent is deleted after the issue, and spends nothing', async () => {
    const r = await issue('AGENT', roleAgentId);
    await activate(r.grantId);
    // deleteAgent itself refuses an agent with live workers and installs, so run the departure it performs: the soft delete, then endHeldGrants
    // (the grants guard accepts the departure stamp only with that cause present).
    await db.$transaction(async (tx) => {
      await tx.agent.update({ where: { id: roleAgentId }, data: { deletedAt: new Date() } });
      await endHeldGrants(tx, 'agent', roleAgentId, 'AGENT_DELETED');
    });
    for (const who of [w1, w2]) expect(await code(reveal(who, r.clientId))).toBe('SECRET_READ_CLIENT_NOT_FOUND'); // reach already sees the agent gone
    const g = await db.grant.findUniqueOrThrow({ where: { id: r.grantId } });
    expect(g.useCount).toBe(0);
    expect(g.holderDepartedAt).not.toBeNull();
  });

  it('a departure that holds the grant row first wins: a reveal started while it is held waits, then refuses and spends nothing', async () => {
    const r = await issue('AGENT', roleAgentId);
    await activate(r.grantId);
    let pending: Promise<string> | undefined;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM grants WHERE id = ${r.grantId} FOR UPDATE`;
      pending = code(reveal(w1, r.clientId));
      // Prove the reveal is parked on a lock (not merely slow) before the departure commits.
      let parked = 0;
      for (let i = 0; i < 100 && parked === 0; i++) {
        await new Promise((res) => setTimeout(res, 50));
        parked = Number((await tx.$queryRaw<Array<{ n: bigint }>>`SELECT count(*)::bigint AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`)[0].n);
      }
      expect(parked).toBeGreaterThan(0);
      await tx.agent.update({ where: { id: roleAgentId }, data: { deletedAt: new Date() } });
      await endHeldGrants(tx, 'agent', roleAgentId, 'AGENT_DELETED');
    });
    // REVOKED is the grant row's own verdict (a departed holder): the reach read ran while the agent still looked live, so only the
    // locked grant row can have refused it. That is the serialization point the reach read relies on.
    expect(await pending).toBe('SECRET_READ_CLIENT_REVOKED');
    expect((await db.grant.findUniqueOrThrow({ where: { id: r.grantId } })).useCount).toBe(0);
    expect(await db.grantEvent.count({ where: { grantId: r.grantId, action: 'USE' } })).toBe(0);
  });
});

describe('#3999 N3: AGENT holder on a protected secret, issuer = the person who protected it', () => {
  beforeEach(async () => { await db.secret.update({ where: { id: secretId }, data: { protected: true } }); });

  it('control: a self-issued USER client on the protected secret is refused by the two-person rule', async () => {
    expect((await db.secret.findUniqueOrThrow({ where: { id: secretId } })).protected).toBe(true);
    expect(await code(issue('USER', null))).toBe('SECRET_PROTECTED_TWO_PERSON_REQUIRED');
  });

  it('an AGENT client is issued; the grant names no person; its live worker reads; the issuer as a person cannot read it', async () => {
    const r = await issue('AGENT', roleAgentId);
    const g = await db.grant.findUniqueOrThrow({ where: { id: r.grantId } });
    expect(g.agentId).toBe(roleAgentId); expect(g.userId).toBeNull(); expect(g.workerId).toBeNull();
    expect(r.selfIssued).toBe(false);
    await activate(r.grantId);
    expect(await code(reveal(null, r.clientId))).toBe('SECRET_READ_CLIENT_NOT_FOUND');
    expect(await code(reveal(w1, r.clientId))).toBe('OK');
  });

  it('parity: a WORKER client the issuer gives on the protected secret is issued the same way (open question 28)', async () => {
    const r = await issue('WORKER', w1);
    await activate(r.grantId);
    expect(await code(reveal(w1, r.clientId))).toBe('OK');
  });
});
