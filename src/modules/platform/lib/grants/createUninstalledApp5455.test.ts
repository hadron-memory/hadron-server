/**
 * #5455 P3-5: a `memory.read` or `memory.write` grant for an App that has been uninstalled is refused at creation, with the refusal
 * a deleted App gets. Enforcement already re-checks `uninstalledAt` at every use, so this is consistency: nothing is signed that the
 * judge would refuse.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { upsertPlatformActions } from './actions.js';
import { createPendingGrant, GrantCreateRefusal } from './create.js';
import { addAppSecretVersion } from '../secrets/appSecrets.js';

async function fixture() {
  const tag = generateId().slice(-8).toLowerCase();
  const org = await db.organization.create({ data: { name: 'W', urn: `w5455u-${tag}.test` } });
  const mgr = await db.user.create({ data: { handle: `mgr-${tag}` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: mgr.id, role: 'ADMIN' } });
  const app = await db.app.create({ data: { name: 'A', urn: `${org.urn}:app`, organizationId: org.id } });
  const memory = await db.memory.create({
    data: { name: 'm', urn: `${org.urn}:m`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: org.id } as never,
  });
  return { org, mgr, app, memory };
}

const create = (f: Awaited<ReturnType<typeof fixture>>, action: string, values: unknown) => db.$transaction((tx) => createPendingGrant(tx, {
  appId: f.app.id, requester: { userId: f.mgr.id, workerId: null, sessionId: null }, holder: { kind: 'app', id: f.app.id },
  action, values, reason: 'r', canReadMemory: async () => true,
} as never));
const outcome = (p: Promise<unknown>) => p.then(() => 'OK', (e) => (e instanceof GrantCreateRefusal ? e.code : String(e)));

beforeEach(async () => {
  await cleanDb(db); await upsertPlatformActions(db); vi.stubEnv('MEMORY_READ_GRANT_OPTIONS_ENABLED', 'true'); vi.stubEnv('SECRET_ROOT_KEY', '22'.repeat(32));
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('#5455 P3-5: an uninstalled App signs nothing', () => {
  const forms = (f: Awaited<ReturnType<typeof fixture>>) => [
    ['memory.write', { memory: f.memory.id, prefix: '*' }],
    ['memory.read', { memory: f.memory.id }],
    ['memory.read', { memory: f.org.id }],
    ['memory.read', { memory: f.memory.id, branch: 'docs' }],
  ] as const;

  it('a live, installed App is accepted for each form (control)', async () => {
    const f = await fixture();
    for (const [action, values] of forms(f)) expect(await outcome(create(f, action, values))).toBe('OK');
  });

  it('an uninstalled App is refused with the refusal a deleted App gets, form by form', async () => {
    const f = await fixture();
    const g = await fixture();
    await db.app.update({ where: { id: g.app.id }, data: { deletedAt: new Date() } });
    await db.app.update({ where: { id: f.app.id }, data: { uninstalledAt: new Date() } });
    const deletedForms = forms(g);
    for (const [i, [action, values]] of forms(f).entries()) {
      // Paired by index: the same grant form for the deleted App and the uninstalled one, each with the named refusal.
      expect(await outcome(create(g, deletedForms[i]![0], deletedForms[i]![1]))).toBe('GRANT_HOLDER_NOT_ALLOWED');
      expect(await outcome(create(f, action, values))).toBe('GRANT_HOLDER_NOT_ALLOWED');
    }
  });

  // #6001 pin 2: this case tries the UPDATE after createPendingGrant has returned, so the insert guard's own FOR SHARE on the apps row
  // (prisma/grant-invariants.sql) holds it too: it pins that the creation AS A WHOLE holds the App row, not which lock does. The holder
  // gate's own lock is pinned by the interleaved case below.
  it('an uninstall cannot commit while a grant creation for the App is open (the creation as a whole holds the App row until it commits)', async () => {
    const f = await fixture();
    let uninstallOutcome = 'pending';
    await db.$transaction(async (tx) => {
      await createPendingGrant(tx, {
        appId: f.app.id, requester: { userId: f.mgr.id, workerId: null, sessionId: null }, holder: { kind: 'app', id: f.app.id },
        action: 'memory.write', values: { memory: f.memory.id, prefix: '*' }, reason: 'r', canReadMemory: async () => true,
      } as never);
      uninstallOutcome = await db.$transaction(async (other) => {
        await other.$executeRawUnsafe("SET LOCAL lock_timeout = '300ms'");
        return other.$executeRawUnsafe('UPDATE apps SET uninstalled_at = now() WHERE id = $1', f.app.id).then(() => 'committed', (e) => `${e?.meta?.code ?? ''} ${String(e?.message ?? e)}`);
      });
    });
    expect(uninstallOutcome).not.toBe('committed');
    expect(uninstallOutcome).toContain('55P03'); // lock_not_available: the competing UPDATE waited on the creation's lock and gave up
  });

  // #6001 pin 2 (interleaved): the uninstall is tried BETWEEN the holder gate and the insert, from inside canReadMemory, which
  // createPendingGrant calls after the holder gate and before the insert guard takes its own lock. Only the holder gate's FOR SHARE
  // holds the row at that point: without it the uninstall commits and a grant for an uninstalled App is inserted.
  it('an uninstall tried between the holder gate and the insert waits on the holder gate\'s FOR SHARE', async () => {
    const f = await fixture();
    let uninstallOutcome = 'not tried';
    await db.$transaction(async (tx) => {
      await createPendingGrant(tx, {
        appId: f.app.id, requester: { userId: f.mgr.id, workerId: null, sessionId: null }, holder: { kind: 'app', id: f.app.id },
        action: 'memory.write', values: { memory: f.memory.id, prefix: '*' }, reason: 'r',
        canReadMemory: async () => {
          uninstallOutcome = await db.$transaction(async (other) => {
            await other.$executeRawUnsafe("SET LOCAL lock_timeout = '300ms'");
            return other.$executeRawUnsafe('UPDATE apps SET uninstalled_at = now() WHERE id = $1', f.app.id)
              .then(() => 'committed', (e) => `${e?.meta?.code ?? ''} ${String(e?.message ?? e)}`);
          }).catch((e) => `${e?.meta?.code ?? ''} ${String(e?.message ?? e)}`);
          return true;
        },
      } as never);
    });
    expect(uninstallOutcome).not.toBe('not tried'); // the hook ran: the interleaving point exists
    expect(uninstallOutcome).not.toBe('committed');
    expect(uninstallOutcome).toContain('55P03'); // lock_not_available: held by the holder gate, the only lock taken so far
    expect((await db.app.findUniqueOrThrow({ where: { id: f.app.id } })).uninstalledAt).toBeNull();
  });
});

// #6001 pin 1: `secret.use` keeps the rule it had before #5455 (a deleted App is refused, an uninstalled one is not), the exemption in
// the holder gate's `(uninstalled_at IS NULL OR isSecretUse)`. Every other App-held action is refused for an uninstalled App (above).
describe('#6001: the holder gate exempts secret.use from the uninstalled refusal', () => {
  async function withSecret(f: Awaited<ReturnType<typeof fixture>>) {
    const secretId = generateId();
    await db.$executeRaw`INSERT INTO secrets (id, owner_type, owner_id, name, kind, metadata, updated_at) VALUES (${secretId}, 'app', ${f.app.id}, 'api', 'webfetch-auth', '{"type":"bearer","urlPrefix":"https://api.example.test/"}'::jsonb, now())`;
    const payload = JSON.stringify({ type: 'bearer', token: 'synthetic' });
    await db.$transaction((tx) => addAppSecretVersion(tx, { id: secretId, ownerId: f.app.id }, payload, Buffer.byteLength(payload), { userId: f.mgr.id, workerId: null, sessionId: null }));
    return { secret: secretId, 'auto-delete': 'keep', 'binding-prefix': 'https://api.example.test/v1', 'binding-header': 'Authorization' };
  }

  it('an uninstalled App is accepted for secret.use, while memory.read and memory.write are refused for the same App', async () => {
    const f = await fixture();
    const values = await withSecret(f);
    expect(await outcome(create(f, 'secret.use', values))).toBe('OK'); // control: installed
    await db.app.update({ where: { id: f.app.id }, data: { uninstalledAt: new Date() } });
    expect(await outcome(create(f, 'secret.use', values))).toBe('OK');
    expect(await db.grant.count({ where: { action: 'secret.use', granteeAppId: f.app.id } })).toBe(2);
    expect(await outcome(create(f, 'memory.read', { memory: f.memory.id }))).toBe('GRANT_HOLDER_NOT_ALLOWED');
    expect(await outcome(create(f, 'memory.write', { memory: f.memory.id, prefix: '*' }))).toBe('GRANT_HOLDER_NOT_ALLOWED');
  });

  it('a deleted App is still refused for secret.use (the exemption covers uninstalled, never deleted)', async () => {
    const f = await fixture();
    const values = await withSecret(f);
    await db.app.update({ where: { id: f.app.id }, data: { deletedAt: new Date() } });
    expect(await outcome(create(f, 'secret.use', values))).toBe('GRANT_HOLDER_NOT_ALLOWED');
  });
});
