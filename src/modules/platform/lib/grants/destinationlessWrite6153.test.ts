/**
 * #6153 follow-up (SECURITY's P3 on hadron-server#6347): the write gate asks an App's `memory.write` grant only for a write that
 * names its DESTINATION. `canWriteToMemory` (core/mcp/access-control.ts) reaches `userlessRunHoldsMemoryWriteGrant` behind
 * `opts.destination &&`; every verb that names no destination (delete, move, edges, settings, stored files) must not be admitted by
 * a grant, even one covering the whole memory, and must be REFUSED, not thrown.
 *
 * The world is SECURITY's probe: a userless run of an App whose App holds an active whole-memory `memory.write` grant on the App's
 * own team space. With a destination the gate answers true (the grant admits it); with none it answers false. Two edits of the
 * guard are the ones this pins: dropped with the destination defaulted to `{}` (the grant would admit any destination-less write)
 * and dropped with no default (the judge would throw on a missing destination).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { runAuthContext } from '../../../auth/lib/auth/runPrincipal.js';
import { canWriteToMemory } from '../../../core/mcp/access-control.js';
import { upsertPlatformActions } from './actions.js';
import { activeMemoryWriteGrant } from '../../test/appGrants5404.js';

beforeEach(async () => { await cleanDb(db); await upsertPlatformActions(db); });

async function world(withGrant: boolean) {
  const org = await db.organization.create({ data: { name: 'Destinationless Org', urn: 'dest6153.test' } });
  const mgr = await db.user.create({ data: { handle: 'dest6153-mgr' } });
  await db.orgMember.create({ data: { userId: mgr.id, organizationId: org.id, role: 'ADMIN' } });
  const app = await db.app.create({ data: { name: 'Destinationless App', urn: 'dest6153.test:app', organizationId: org.id } });
  await db.appMember.create({ data: { appId: app.id, userId: mgr.id, role: 'owner' } });
  const team = await db.memory.create({
    data: { name: 'team', urn: 'dest6153.test:team', class: 'app', appId: app.id, organizationId: org.id } as never,
  });
  if (withGrant) await activeMemoryWriteGrant(app.id, team.id, { issuerUserId: mgr.id }); // prefix: the whole memory
  const run = runAuthContext({ id: generateId(), appId: app.id, userId: null, organizationId: org.id });
  return { team, run };
}

describe('#6153 a destination-less write under a whole-memory memory.write grant', () => {
  it('is refused (false, not thrown), while the same grant admits a write that names its destination', async () => {
    const { team, run } = await world(true);
    // The grant is live and covers the memory: the same call WITH a destination is admitted.
    expect(await canWriteToMemory(db, run, team.id, { destination: { loc: 'notes:a', verb: 'create' } })).toBe(true);
    // Without one, as delete, move, edge and settings writes ask: refused, and the gate answers rather than throws.
    await expect(canWriteToMemory(db, run, team.id)).resolves.toBe(false);
    await expect(canWriteToMemory(db, run, team.id, { explicitRef: true })).resolves.toBe(false);
  });

  it('CONTROL: with no grant the run writes neither, so the admission above is the grant\'s', async () => {
    const { team, run } = await world(false);
    expect(await canWriteToMemory(db, run, team.id, { destination: { loc: 'notes:a', verb: 'create' } })).toBe(false);
    expect(await canWriteToMemory(db, run, team.id)).toBe(false);
  });
});
