/**
 * #5455 P3-5: a `memory.read` or `memory.write` grant for an App that has been uninstalled is refused at creation, with the refusal
 * a deleted App gets. Enforcement already re-checks `uninstalledAt` at every use, so this is consistency: nothing is signed that the
 * judge would refuse.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../integrations/db/client.js';
import { cleanDb } from '../../test/helpers.js';
import { generateId } from '../id.js';
import { upsertPlatformActions } from './actions.js';
import { createPendingGrant, GrantCreateRefusal } from './create.js';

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

beforeEach(async () => { await cleanDb(db); await upsertPlatformActions(db); vi.stubEnv('MEMORY_READ_GRANT_OPTIONS_ENABLED', 'true'); });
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

  // The lock that makes the holder gate's answer hold through the insert: an uninstall (an UPDATE of the apps row) waits for it.
  it('an uninstall cannot commit while a grant creation for the App is open (the App row is held FOR SHARE; the UPDATE is tried after the lookup and before the insert commits)', async () => {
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
});
