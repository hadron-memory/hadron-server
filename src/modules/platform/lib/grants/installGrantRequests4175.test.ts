/**
 * #4175 (cor:acl:140:01, :05, :06; Holger 2026-11-22, decisions:2026-11-22-holger-rulings-to-victor items 2-5): an install turns
 * the agent's `grant-request` nodes (objectType grant-request, in its system memory) into NEW pending grants.
 *
 * Pins, each red on main (nothing writes a grant on install):
 *   (1) an install writes one pending grant per valid request: holder = the installed agent, the request's terms, requester = the AGENT
 *       (not the installer), the installer on the CREATE event, nothing activated or signed;
 *   (2) an agent with no requests: nothing written, nothing reported;
 *   (3) a free-text request (no action) or an unregistered action is skipped and REPORTED; the node stays readable;
 *   (4) at most one pending grant per (holder, action, values): a duplicate request, or a second write, adds none;
 *   (5) a reinstall after an uninstall writes NEW pending grants and the ended ones stay ended;
 *   (6) a base agent's requests pass down to the extending agent that is installed, held by the installed agent, requested by the base;
 *   (7) a derived install (an import of the installed parent) writes the imported agent's requests;
 *   (8) deleted nodes and nodes of another objectType are not requests.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAgentImport, createDbAgentOrgGrant } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { upsertPlatformActions } from './actions.js';

vi.mock('../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const M = resolvers.Mutation as any;
const ctxOf = (userId: string): Context => ({ db, userId, roles: ['READER'], clientId: `user:${userId}` }) as Context;

type Ag = { id: string; mem: string };
let orgId: string; let orgUrn: string; let admin: string; let appId: string;

async function agent(slug: string, baseId?: string): Promise<Ag> {
  const mem = await db.memory.create({ data: { id: generateId(), class: 'system', organizationId: orgId, name: slug, urn: `${orgUrn}:${slug}-system` } });
  const a = await db.agent.create({ data: { id: generateId(), organizationId: orgId, name: slug, urn: `${orgUrn}:${slug}`, visibility: 'ORGANIZATION', systemMemoryId: mem.id, extendsAgentId: baseId ?? null } });
  await createDbAgentOrgGrant(db, orgId, a.id);
  return { id: a.id, mem: mem.id };
}
const node = async (memoryId: string, loc: string, extra: Record<string, unknown> = {}) =>
  (await db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content: 'x', ...extra } })).id;
/** A grant-request node asking for a schedule.create grant over the entry node `entry`. */
const request = (a: Ag, loc: string, entry: string, over: { properties?: unknown; content?: string } = {}) =>
  node(a.mem, `grant-requests:${loc}`, {
    objectType: 'grant-request', content: over.content ?? `Needs to schedule ${loc}`,
    properties: over.properties ?? { action: 'schedule.create', values: { entryNode: entry } },
  });
const grantsOf = (agentId: string) => db.$queryRawUnsafe<Array<Record<string, any>>>(
  `SELECT id, app_id, agent_id, action, action_values, reason, activated_at, signature_id, revoked_at, requested_by_user_id, requested_by_worker_id,
          requested_by_session_id, requested_by_run_id, to_jsonb(grants)->>'requested_by_agent_id' AS requested_by_agent_id FROM grants WHERE agent_id = $1 ORDER BY created_at, id`, agentId);
const install = (a: Ag) => M.installAgentIntoApp(null, { appRef: appId, agentRef: a.id }, ctxOf(admin));

beforeEach(async () => {
  await cleanDb(db);
  await upsertPlatformActions(db);
  const sfx = generateId().slice(-8);
  const org = await db.organization.create({ data: { id: generateId(), name: `o4175`, urn: `o4175-${sfx}.example` } });
  orgId = org.id; orgUrn = org.urn;
  admin = (await db.user.create({ data: { id: generateId(), handle: `adm-${sfx}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: admin, role: 'ADMIN' } });
  appId = (await db.app.create({ data: { id: generateId(), name: 'A', urn: `${orgUrn}:a`, organizationId: orgId } })).id;
});

describe('#4175 an install writes the agent\'s grant requests as new pending grants', () => {
  it('(1) one pending grant per valid request: agent holder, the request\'s terms, the AGENT as requester, the installer on the CREATE event', async () => {
    const a = await agent('team');
    const entry = await node(a.mem, 'processes:daily');
    const req = await request(a, 'daily', entry);
    const res = await install(a);
    const rows = await grantsOf(a.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      app_id: appId, agent_id: a.id, action: 'schedule.create', action_values: { entryNode: entry }, reason: 'Needs to schedule daily',
      activated_at: null, signature_id: null, revoked_at: null,
      requested_by_agent_id: a.id, requested_by_user_id: null, requested_by_worker_id: null, requested_by_session_id: null, requested_by_run_id: null,
    });
    const events = await db.grantEvent.findMany({ where: { grantId: rows[0].id } });
    expect(events.map((e) => [e.action, e.actorUserId])).toEqual([['CREATE', admin]]);
    expect(res.grantRequests).toMatchObject({ written: [{ requestNodeId: req, grantId: rows[0].id }], alreadyPending: [], skipped: [] });
  });

  it('(2) an agent with no requests: nothing is written and the report is empty', async () => {
    const a = await agent('plain');
    const res = await install(a);
    expect(await grantsOf(a.id)).toEqual([]);
    expect(res.grantRequests).toEqual({ written: [], alreadyPending: [], skipped: [] });
  });

  it('(3) a free-text request and an unregistered action get no grant and are reported; the nodes stay readable', async () => {
    const a = await agent('team');
    const entry = await node(a.mem, 'processes:daily');
    const free = await request(a, 'free', entry, { properties: { text: 'please let me do whatever' } });
    const gone = await request(a, 'gone', entry, { properties: { action: 'no.such.action', values: {} } });
    const ok = await request(a, 'ok', entry);
    const res = await install(a);
    expect((await grantsOf(a.id)).map((r) => r.action)).toEqual(['schedule.create']);
    expect(res.grantRequests.skipped).toEqual(expect.arrayContaining([
      { appId, requestNodeId: free, reason: 'NO_ACTION' }, { appId, requestNodeId: gone, reason: 'ACTION_NOT_REGISTERED' },
    ]));
    expect(res.grantRequests.skipped).toHaveLength(2);
    expect(res.grantRequests.written.map((w: { requestNodeId: string }) => w.requestNodeId)).toEqual([ok]);
    expect(await db.node.count({ where: { id: { in: [free, gone] }, deletedAt: null } })).toBe(2);
  });

  it('(3b) a request whose values do not fit the action is skipped and reported, never half-written', async () => {
    const a = await agent('team');
    const bad = await request(a, 'bad', 'x', { properties: { action: 'schedule.create', values: { wrongKey: 'y' } } });
    const res = await install(a);
    expect(await grantsOf(a.id)).toEqual([]);
    expect(res.grantRequests.skipped).toEqual([{ appId, requestNodeId: bad, reason: 'VALUES_INVALID' }]);
  });

  it('(4) at most one pending grant per holder, action and values: a duplicate request adds none', async () => {
    const a = await agent('team');
    const entry = await node(a.mem, 'processes:daily');
    const first = await request(a, 'one', entry);
    const second = await request(a, 'two', entry);
    const res = await install(a);
    const rows = await grantsOf(a.id);
    expect(rows).toHaveLength(1);
    expect(res.grantRequests.written).toHaveLength(1);
    expect(res.grantRequests.alreadyPending).toHaveLength(1);
    expect([first, second]).toContain(res.grantRequests.alreadyPending[0].requestNodeId);
  });

  it('(5) a reinstall writes NEW pending grants; the ended ones stay ended', async () => {
    const a = await agent('team');
    const entry = await node(a.mem, 'processes:daily');
    await request(a, 'daily', entry);
    await install(a);
    const [old] = await grantsOf(a.id);
    await M.uninstallAgentFromApp(null, { appRef: appId, agentRef: a.id }, ctxOf(admin));
    expect((await db.grant.findUniqueOrThrow({ where: { id: old.id } })).holderDepartedAt).not.toBeNull();
    await install(a);
    const rows = await grantsOf(a.id);
    expect(rows).toHaveLength(2);
    const fresh = rows.find((r) => r.id !== old.id)!;
    expect(fresh).toMatchObject({ activated_at: null, revoked_at: null, requested_by_agent_id: a.id });
    expect((await db.grant.findUniqueOrThrow({ where: { id: old.id } })).holderDepartedAt).not.toBeNull();
  });

  it('(6) a base agent\'s requests pass down: held by the installed agent, requested by the base', async () => {
    const base = await agent('base');
    const child = await agent('child', base.id);
    const entry = await node(base.mem, 'processes:daily');
    await request(base, 'daily', entry);
    const res = await install(child);
    const rows = await grantsOf(child.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ agent_id: child.id, requested_by_agent_id: base.id, action_values: { entryNode: entry } });
    expect(await grantsOf(base.id)).toEqual([]);
    expect(res.grantRequests.written).toHaveLength(1);
  });

  it('(7) a derived install: installing a parent writes the imported agent\'s requests, held by the imported agent', async () => {
    const parent = await agent('parent');
    const imported = await agent('imported');
    await createDbAgentImport(db, parent.id, imported.id);
    const entry = await node(imported.mem, 'processes:daily');
    await request(imported, 'daily', entry);
    await install(parent);
    const rows = await grantsOf(imported.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ app_id: appId, requested_by_agent_id: imported.id, activated_at: null });
  });

  it('(8) a deleted request node and a node of another objectType are not requests', async () => {
    const a = await agent('team');
    const entry = await node(a.mem, 'processes:daily');
    const dead = await request(a, 'dead', entry);
    await db.node.update({ where: { id: dead }, data: { deletedAt: new Date() } });
    await node(a.mem, 'grant-requests:other', { objectType: 'note', properties: { action: 'schedule.create', values: { entryNode: entry } } });
    const res = await install(a);
    expect(await grantsOf(a.id)).toEqual([]);
    expect(res.grantRequests).toEqual({ written: [], alreadyPending: [], skipped: [] });
  });

  it('(9) createApp installs through its own door: the new App gets the agent\'s and its import\'s pending grants', async () => {
    const parent = await agent('parent');
    const imported = await agent('imported');
    await createDbAgentImport(db, parent.id, imported.id);
    await request(parent, 'p', await node(parent.mem, 'processes:p'));
    await request(imported, 'i', await node(imported.mem, 'processes:i'));
    const app = await M.createApp(null, { orgRef: orgId, agentRef: parent.id, name: 'Fresh' }, ctxOf(admin));
    const held = (id: string) => db.$queryRawUnsafe<Array<Record<string, any>>>(`SELECT activated_at FROM grants WHERE app_id = $1 AND agent_id = $2`, app.id, id);
    expect(await held(parent.id)).toHaveLength(1);
    expect(await held(imported.id)).toHaveLength(1);
  });

  it('(10) publishing an import onto an installed parent writes the imported agent\'s requests in each App that now derives it', async () => {
    const parent = await agent('parent');
    const imported = await agent('imported');
    await request(imported, 'i', await node(imported.mem, 'processes:i'));
    await install(parent);
    expect(await grantsOf(imported.id)).toEqual([]);
    const { publishAgentImport } = await import('../../controller/operations/publishAgentImport.js');
    await publishAgentImport(db, { parentAgentId: parent.id, importedAgentId: imported.id, position: 0, actorId: admin } as never);
    const rows = await grantsOf(imported.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ app_id: appId, requested_by_agent_id: imported.id, activated_at: null });
  });

  it('(11) the nearest request at a loc wins: the extending agent\'s node overrides the base\'s, so only one grant is written, requested by the child', async () => {
    const base = await agent('base');
    const child = await agent('child', base.id);
    const baseEntry = await node(base.mem, 'processes:b');
    const childEntry = await node(child.mem, 'processes:c');
    await request(base, 'same', baseEntry);
    await request(child, 'same', childEntry);
    await install(child);
    const rows = await grantsOf(child.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ requested_by_agent_id: child.id, action_values: { entryNode: childEntry } });
  });

  it('(12) the writer judges installation itself: an agent not installed in the App gets nothing written and nothing reported', async () => {
    const a = await agent('team');
    await request(a, 'daily', await node(a.mem, 'processes:daily'));
    const { writeInstallGrantRequests } = await import('./installRequests.js');
    const report = await db.$transaction((tx) => writeInstallGrantRequests(tx, { appId, agentIds: [a.id], triggeredByUserId: admin }));
    expect(report).toEqual({ written: [], alreadyPending: [], skipped: [] });
    expect(await grantsOf(a.id)).toEqual([]);
  });
});

describe('#4175 only a new installation writes; unreadable and expired cases (Byron, on Fiona\'s build)', () => {
  it('(13) an agent already installed by derivation that is then installed by row writes nothing: no twin, no report', async () => {
    const parent = await agent('parent');
    const imported = await agent('imported');
    await createDbAgentImport(db, parent.id, imported.id);
    await request(imported, 'daily', await node(imported.mem, 'processes:daily'));
    await install(parent); // derives `imported` and writes its one pending grant
    expect(await grantsOf(imported.id)).toHaveLength(1);
    const res = await install(imported);
    expect(res.grantRequests).toEqual({ written: [], alreadyPending: [], skipped: [] });
    expect(await grantsOf(imported.id)).toHaveLength(1);
  });

  it('(14) a request in an encrypted system memory is reported REQUEST_UNREADABLE and writes nothing', async () => {
    const a = await agent('enc');
    const req = await request(a, 'daily', await node(a.mem, 'processes:daily'));
    await db.memory.update({ where: { id: a.mem }, data: { isEncrypted: true } });
    const res = await install(a);
    expect(res.grantRequests).toEqual({ written: [], alreadyPending: [], skipped: [{ appId, requestNodeId: req, reason: 'REQUEST_UNREADABLE' }] });
    expect(await grantsOf(a.id)).toEqual([]);
  });

  it('(15) a pending grant past its expiry is not the standing twin: the install writes a new pending one', async () => {
    const a = await agent('exp');
    const entry = await node(a.mem, 'processes:daily');
    await request(a, 'daily', entry);
    await db.appAgent.create({ data: { appId, agentId: a.id } });
    const stale = generateId();
    await db.$executeRaw`INSERT INTO grants (id, app_id, agent_id, action, action_values, reason, max_uses, starts_at, expires_at, created_at, updated_at)
      VALUES (${stale}, ${appId}, ${a.id}, 'schedule.create', ${JSON.stringify({ entryNode: entry })}::jsonb, 'old', 1,
              (clock_timestamp() AT TIME ZONE 'UTC') - interval '2 hours', (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 hour',
              (clock_timestamp() AT TIME ZONE 'UTC'), (clock_timestamp() AT TIME ZONE 'UTC'))`;
    await db.appAgent.delete({ where: { appId_agentId: { appId, agentId: a.id } } });
    const res = await install(a);
    expect(res.grantRequests.alreadyPending).toEqual([]);
    expect(res.grantRequests.written).toHaveLength(1);
    expect(res.grantRequests.written[0].grantId).not.toBe(stale);
  });
});

describe('#4175 who asked, as every surface reads it (Byron)', () => {
  it('(16) the signing page names the agent as the reason\'s author, and grant reads carry requestedByAgentId', async () => {
    const a = await agent('pager');
    await request(a, 'daily', await node(a.mem, 'processes:daily'));
    const id = (await install(a)).grantRequests.written[0].grantId as string;
    const { readGrant, reasonAuthorOf } = await import('../signing/grantCeremony.js');
    const row = await db.$transaction((tx) => readGrant(tx, id, appId));
    expect(await reasonAuthorOf(db as never, row!)).toEqual({ name: null, via: null, run: false, agent: { name: 'pager' } });
    const { getGrantForManager } = await import('./read.js');
    const view = await db.$transaction((tx) => getGrantForManager(tx as never, appId, id, true));
    expect(view).toMatchObject({ requestedByAgentId: a.id, requestedByUserId: null });
  });
});

describe('#4175 the licence doors and App reinstall (Byron)', () => {
  /** An agent of ANOTHER organization, PUBLIC, with its own system memory. */
  async function foreignAgent(slug: string, ownerOrg: string, ownerUrn: string): Promise<Ag> {
    const mem = await db.memory.create({ data: { id: generateId(), class: 'system', organizationId: ownerOrg, name: slug, urn: `${ownerUrn}:${slug}-system` } });
    const a = await db.agent.create({ data: { id: generateId(), organizationId: ownerOrg, name: slug, urn: `${ownerUrn}:${slug}`, visibility: 'PUBLIC', systemMemoryId: mem.id } });
    return { id: a.id, mem: mem.id };
  }

  it('(17) createAgentOrgGrant: a new licence that derive-installs a foreign imported agent writes its requests in the App', async () => {
    const sfx = generateId().slice(-6);
    const other = await db.organization.create({ data: { id: generateId(), name: 'p', urn: `p4175-${sfx}.example` } });
    const parent = await foreignAgent('parent', other.id, other.urn);
    const child = await foreignAgent('child', other.id, other.urn);
    await createDbAgentOrgGrant(db, other.id, child.id); // the edge's own licence (the parent's organization)
    await createDbAgentImport(db, parent.id, child.id);
    await createDbAgentOrgGrant(db, orgId, parent.id); // this organization may install the parent
    await db.appAgent.create({ data: { appId, agentId: parent.id } });
    const entry = await node(child.mem, 'processes:daily');
    await request(child, 'daily', entry);
    expect(await grantsOf(child.id)).toEqual([]);
    await M.createAgentOrgGrant(null, { agentRef: child.id, orgRef: orgId }, ctxOf(admin));
    const rows = await grantsOf(child.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ app_id: appId, agent_id: child.id, requested_by_agent_id: child.id, activated_at: null });
    const events = await db.grantEvent.findMany({ where: { grantId: rows[0].id } });
    expect(events).toMatchObject([{ action: 'CREATE', actorUserId: admin }]);
  });

  it('#5525 createAgentOrgGrant successor reports the deriving App', async () => {
    const other = await db.organization.create({ data: { id: generateId(), name: 'foreign', urn: `foreign-${generateId()}.example` } });
    const parent = await foreignAgent('report-parent', other.id, other.urn);
    const child = await foreignAgent('report-child', other.id, other.urn);
    await createDbAgentOrgGrant(db, other.id, child.id);
    await createDbAgentImport(db, parent.id, child.id);
    await createDbAgentOrgGrant(db, orgId, parent.id);
    await db.appAgent.create({ data: { appId, agentId: parent.id } });
    const req = await request(child, 'daily', await node(child.mem, 'processes:daily'));
    const result = await M.createAgentOrgGrantWithGrantReport(null, { agentRef: child.id, orgRef: orgId }, ctxOf(admin));
    expect(result.agentOrgGrant.agentId).toBe(child.id);
    expect(result.grantRequests.written).toEqual([expect.objectContaining({ appId, requestNodeId: req })]);
    expect(await grantsOf(child.id)).toHaveLength(1);
  });

  it('(18) reinstallApp writes nothing: an App\'s uninstall ended no agent grant, so the standing grant keeps standing and gets no twin', async () => {
    const a = await agent('steady');
    await request(a, 'daily', await node(a.mem, 'processes:daily'));
    const [written] = (await install(a)).grantRequests.written;
    await M.uninstallApp(null, { ref: appId }, ctxOf(admin));
    expect((await db.grant.findUniqueOrThrow({ where: { id: written.grantId } })).holderDepartedAt).toBeNull();
    await M.reinstallApp(null, { ref: appId }, ctxOf(admin));
    const rows = await grantsOf(a.id);
    expect(rows.map((r) => r.id)).toEqual([written.grantId]);
  });
});

describe('#4175 a request\'s terms: written as asked, or skipped without aborting the install (Belinda BLIND P2-1, P2-2)', () => {
  const later = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

  it('(19) startsAt, expiresAt and maxUses propagate from the request into the pending grant', async () => {
    const a = await agent('terms');
    const entry = await node(a.mem, 'processes:daily');
    const [s, e] = [later(1), later(48)];
    await request(a, 'daily', entry, { properties: { action: 'schedule.create', values: { entryNode: entry }, startsAt: s, expiresAt: e, maxUses: 3 } });
    const res = await install(a);
    expect(res.grantRequests.written).toHaveLength(1);
    const g = await db.grant.findUniqueOrThrow({ where: { id: res.grantRequests.written[0].grantId } });
    expect([g.startsAt?.toISOString(), g.expiresAt?.toISOString(), g.maxUses]).toEqual([s, e, 3]);
  });

  it('(20) bad terms are skipped TERMS_INVALID one by one; a valid sibling is still written and the install succeeds', async () => {
    const a = await agent('badterms');
    const entry = await node(a.mem, 'processes:daily');
    const with_ = (loc: string, extra: Record<string, unknown>) =>
      request(a, loc, entry, { properties: { action: 'schedule.create', values: { entryNode: entry }, ...extra } });
    // #5686: the clock ticks 1 ms on every read while the `equal` terms are built, the worst case a loaded runner can
    // produce. Equal bounds must come out equal whatever the clock does, or `equal` is a valid request and is written.
    let tick = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => tick++);
    let equal: { startsAt: string; expiresAt: string };
    try {
      const same = later(5); // one clock read for both bounds
      equal = { startsAt: same, expiresAt: same };
    } finally {
      clock.mockRestore();
    }
    const bad = await Promise.all([
      with_('zero', { maxUses: 0 }), with_('neg', { maxUses: -1 }), with_('frac', { maxUses: 2.5 }),
      with_('inverted', { startsAt: later(48), expiresAt: later(1) }), with_('equal', equal),
      with_('baddate', { expiresAt: 'not a date' }),
    ]);
    // The valid one names another entry node, so it is not a twin of anything above.
    const okEntry = await node(a.mem, 'processes:ok');
    const ok = await request(a, 'ok', okEntry);
    const res = await install(a);
    expect(res.grantRequests.written.map((w: { requestNodeId: string }) => w.requestNodeId)).toEqual([ok]);
    expect(new Set(res.grantRequests.skipped.map((s: { requestNodeId: string; reason: string }) => `${s.requestNodeId}:${s.reason}`)))
      .toEqual(new Set(bad.map((id) => `${id}:TERMS_INVALID`)));
    expect(await db.appAgent.count({ where: { appId, agentId: a.id } })).toBe(1);
  });

  it('(21) createApp with an agent carrying a bad request still creates the App, and reports nothing it could not write', async () => {
    const a = await agent('appbad');
    const entry = await node(a.mem, 'processes:daily');
    await request(a, 'daily', entry, { properties: { action: 'schedule.create', values: { entryNode: entry }, maxUses: 0 } });
    const app = await M.createApp(null, { orgRef: orgId, agentRef: a.id, name: 'Still made' }, ctxOf(admin));
    expect(app.id).toBeTruthy();
    expect(await db.grant.count({ where: { appId: app.id } })).toBe(0);
  });
});

describe('#4175 the backstop: a grants shape CHECK the writer did not pre-judge skips only that request', () => {
  it('(22) a row a chk_grants_shape* constraint refuses is rolled back to its savepoint and reported TERMS_INVALID; its sibling is written', async () => {
    const a = await agent('poison');
    const entry = await node(a.mem, 'processes:daily');
    const okEntry = await node(a.mem, 'processes:ok');
    const poison = await request(a, 'p', entry, { content: 'poison' });
    const ok = await request(a, 'q', okEntry);
    await db.appAgent.create({ data: { appId, agentId: a.id } });
    const { writeInstallGrantRequests } = await import('./installRequests.js');
    const marker = new Error('roll back the test-only constraint');
    let report: any;
    await expect(db.$transaction(async (tx) => {
      // A constraint only the database knows: the writer cannot pre-judge it, so only the backstop can keep the install alive.
      await tx.$executeRawUnsafe(`ALTER TABLE grants ADD CONSTRAINT chk_grants_shape_t4175 CHECK (reason <> 'poison')`);
      report = await writeInstallGrantRequests(tx, { appId, agentIds: [a.id], triggeredByUserId: admin });
      throw marker;
    })).rejects.toBe(marker);
    expect(report.skipped).toEqual([{ appId, requestNodeId: poison, reason: 'TERMS_INVALID' }]);
    expect(report.written.map((w: { requestNodeId: string }) => w.requestNodeId)).toEqual([ok]);
  });
});

describe('#4175 Rook §10 P3 pins', () => {
  it('(23) P3-1: a node-ref naming a node outside the agent\'s chain is VALUES_INVALID and writes nothing (no existence check through the report)', async () => {
    const a = await agent('chainonly');
    const stranger = await agent('stranger');
    const foreignNode = await node(stranger.mem, 'processes:theirs');
    const req = await request(a, 'daily', foreignNode);
    const res = await install(a);
    expect(res.grantRequests).toEqual({ written: [], alreadyPending: [], skipped: [{ appId, requestNodeId: req, reason: 'VALUES_INVALID' }] });
    expect(await grantsOf(a.id)).toEqual([]);
  });

  it('(24) P3-2: publishAgentImport onto a parent in an App that already installs the imported agent (with an ACTIVE grant) writes no pending twin', async () => {
    const parent = await agent('parent');
    const imported = await agent('imported');
    const entry = await node(imported.mem, 'processes:i');
    await request(imported, 'i', entry);
    await db.appAgent.create({ data: { appId, agentId: parent.id } });
    await db.appAgent.create({ data: { appId, agentId: imported.id } });
    const active = generateId();
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('ALTER TABLE grants DISABLE TRIGGER grants_guard');
      await tx.$executeRaw`INSERT INTO grants (id, app_id, agent_id, action, action_values, reason, activated_at, created_at, updated_at)
        VALUES (${active}, ${appId}, ${imported.id}, 'schedule.create', ${JSON.stringify({ entryNode: entry })}::jsonb, 'signed',
                (clock_timestamp() AT TIME ZONE 'UTC'), (clock_timestamp() AT TIME ZONE 'UTC'), (clock_timestamp() AT TIME ZONE 'UTC'))`;
      await tx.$executeRawUnsafe('ALTER TABLE grants ENABLE TRIGGER grants_guard');
    });
    const { publishAgentImport } = await import('../../controller/operations/publishAgentImport.js');
    await publishAgentImport(db, { parentAgentId: parent.id, importedAgentId: imported.id, position: 0, actorId: admin } as never);
    expect((await grantsOf(imported.id)).map((g) => g.id)).toEqual([active]);
  });

  it('(25) P3-2: a licence door leaves an App that already installs the agent (by row) alone: nothing new is written there', async () => {
    const sfx = generateId().slice(-6);
    const other = await db.organization.create({ data: { id: generateId(), name: 'p', urn: `p4175b-${sfx}.example` } });
    const mk = async (slug: string) => {
      const mem = await db.memory.create({ data: { id: generateId(), class: 'system', organizationId: other.id, name: slug, urn: `${other.urn}:${slug}-system` } });
      const ag = await db.agent.create({ data: { id: generateId(), organizationId: other.id, name: slug, urn: `${other.urn}:${slug}`, visibility: 'PUBLIC', systemMemoryId: mem.id } });
      return { id: ag.id, mem: mem.id };
    };
    const parent = await mk('parent'); const child = await mk('child');
    await createDbAgentOrgGrant(db, other.id, child.id);
    await createDbAgentImport(db, parent.id, child.id);
    await createDbAgentOrgGrant(db, orgId, parent.id);
    await db.appAgent.create({ data: { appId, agentId: parent.id } });
    const entry = await node(child.mem, 'processes:daily');
    await request(child, 'daily', entry);
    // The child is already installed here by its own row (licensed in the same transaction, before the act).
    const { withLicenceInstallGrantRequests } = await import('./installRequests.js');
    const report = await db.$transaction(async (tx) => {
      await tx.appAgent.create({ data: { appId, agentId: child.id } });
      await tx.$executeRaw`INSERT INTO agent_org_grants (org_id, agent_id, activated_at, created_at) VALUES (${orgId}, ${child.id}, now(), now())`;
      // Already installed BEFORE the act: the act (a no-op licence write here) installs nothing new.
      return withLicenceInstallGrantRequests(tx, { orgId, agentId: child.id, triggeredByUserId: admin }, async () => {});
    });
    expect(report).toEqual({ written: [], alreadyPending: [], skipped: [] });
    expect(await grantsOf(child.id)).toEqual([]);
  });
});

describe('#5525 successor install reports', () => {
  it('the GraphQL endpoint exposes the successor and its App-tagged report', async () => {
    const { ApolloServer } = await import('@apollo/server');
    const { typeDefs } = await import('../../../../composition/api/graphql/schema/typeDefs.js');
    const a = await agent('report-graphql');
    const req = await request(a, 'free', 'unused', { properties: { text: 'free' } });
    const server = new ApolloServer<Context>({ typeDefs, resolvers });
    try {
      const response = await server.executeOperation({
        query: 'mutation($app: ID!, $agent: ID!) { addAgentToAppWithGrantReport(appRef: $app, agentRef: $agent) { app { id } grantRequests { written { appId } alreadyPending { appId } skipped { appId requestNodeId reason } } } }',
        variables: { app: appId, agent: a.id },
      }, { contextValue: ctxOf(admin) });
      expect(response.body.kind).toBe('single');
      if (response.body.kind !== 'single') throw new Error('unexpected incremental result');
      expect(response.body.singleResult.errors).toBeUndefined();
      expect(response.body.singleResult.data).toMatchObject({ addAgentToAppWithGrantReport: { app: { id: appId }, grantRequests: { skipped: [{ appId, requestNodeId: req, reason: 'NO_ACTION' }] } } });
    } finally { await server.stop(); }
  });
  it('addAgentToApp successor returns the written, already-pending and skipped entries with the App', async () => {
    const a = await agent('report-add');
    const entry = await node(a.mem, 'processes:daily');
    const first = await request(a, 'a', entry);
    const duplicate = await request(a, 'b', entry);
    const free = await request(a, 'free', entry, { properties: { text: 'free' } });
    const unknown = await request(a, 'unknown', entry, { properties: { action: 'no.such.action', values: {} } });
    const before = await db.node.findMany({ where: { id: { in: [free, unknown] } }, orderBy: { id: 'asc' } });
    const result = await M.addAgentToAppWithGrantReport(null, { appRef: appId, agentRef: a.id }, ctxOf(admin));
    expect(result.app.id).toBe(appId);
    expect(result.grantRequests.written).toEqual([expect.objectContaining({ appId, requestNodeId: first })]);
    expect(result.grantRequests.alreadyPending).toEqual([expect.objectContaining({ appId, requestNodeId: duplicate })]);
    expect(result.grantRequests.skipped).toEqual(expect.arrayContaining([
      { appId, requestNodeId: free, reason: 'NO_ACTION' }, { appId, requestNodeId: unknown, reason: 'ACTION_NOT_REGISTERED' },
    ]));
    expect(await db.node.findMany({ where: { id: { in: [free, unknown] } }, orderBy: { id: 'asc' } })).toEqual(before);
    expect(await grantsOf(a.id)).toHaveLength(1);
  });

  it('createApp successor reports the grant for the newly created App', async () => {
    const a = await agent('report-create');
    const req = await request(a, 'daily', await node(a.mem, 'processes:daily'));
    const result = await M.createAppWithGrantReport(null, { orgRef: orgId, agentRef: a.id, name: 'Report App' }, ctxOf(admin));
    expect(result.grantRequests.written).toEqual([expect.objectContaining({ appId: result.app.id, requestNodeId: req })]);
    expect(await db.grant.count({ where: { appId: result.app.id, agentId: a.id } })).toBe(1);
  });

  it('createApp reports both the primary and cascaded dependency App', async () => {
    const parent = await agent('report-bundle');
    const child = await agent('report-dependency');
    await createDbAgentImport(db, parent.id, child.id);
    const req = await request(child, 'daily', await node(child.mem, 'processes:daily'));
    const result = await M.createAppWithGrantReport(null, { orgRef: orgId, agentRef: parent.id, name: 'Report bundle' }, ctxOf(admin));
    const rows = await grantsOf(child.id);
    expect(rows).toHaveLength(2);
    expect(new Set(result.grantRequests.written.map((r: any) => r.appId))).toEqual(new Set(rows.map((r) => r.app_id)));
    expect(result.grantRequests.written.every((r: any) => r.requestNodeId === req)).toBe(true);
    expect(rows.some((r) => r.app_id === result.app.id)).toBe(true);
  });

  it('a contributor may install but receives no report for an App they do not manage', async () => {
    const contributor = await db.user.create({ data: { id: generateId(), handle: `contributor-${generateId()}`, roles: ['READER'] } });
    await db.orgMember.create({ data: { organizationId: orgId, userId: contributor.id, role: 'CONTRIBUTOR' } });
    const a = await agent('report-contributor');
    await request(a, 'daily', await node(a.mem, 'processes:daily'));
    const result = await M.addAgentToAppWithGrantReport(null, { appRef: appId, agentRef: a.id }, ctxOf(contributor.id));
    expect(result.grantRequests).toEqual({ written: [], alreadyPending: [], skipped: [] });
    expect(await grantsOf(a.id)).toHaveLength(1);
  });

  it('report authorization holds the deciding membership until the transaction commits', async () => {
    const { collectInstallGrantReport, emptyInstallGrantReport } = await import('./installRequests.js');
    const { waitForLockWaitersBlockedBy } = await import('../../../../shared/test/lockWait.js');
    const collected = emptyInstallGrantReport();
    let ready!: (pid: number) => void;
    let release!: () => void;
    const locked = new Promise<number>((resolve) => { ready = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const holding = db.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      await collectInstallGrantReport({ ...ctxOf(admin), db: tx as never, installGrantReportCollector: collected }, {
        written: [{ appId, requestNodeId: 'request', grantId: 'grant' }], alreadyPending: [], skipped: [],
      });
      ready(pid!);
      await gate;
    }, { timeout: 20_000 });
    let demotion: Promise<unknown> | undefined;
    try {
      const pid = await locked;
      demotion = db.orgMember.update({ where: { organizationId_userId: { organizationId: orgId, userId: admin } }, data: { role: 'READER' } }).then((row) => row);
      await waitForLockWaitersBlockedBy(db, pid, 1, 1500);
      expect(collected.written).toHaveLength(1);
    } finally {
      release();
      await Promise.all([holding, ...(demotion ? [demotion] : [])]);
    }
    expect((await db.orgMember.findUniqueOrThrow({ where: { organizationId_userId: { organizationId: orgId, userId: admin } } })).role).toBe('READER');
  }, 15_000);

  it('import reports only managed Apps while writing requests into both tenants', async () => {
    const parent = await agent('report-parent');
    const child = await agent('report-child');
    await db.agent.update({ where: { id: parent.id }, data: { visibility: 'PUBLIC' } });
    const other = await db.organization.create({ data: { id: generateId(), name: 'Other', urn: `other-${generateId()}.example` } });
    const foreign = await db.app.create({ data: { id: generateId(), organizationId: other.id, name: 'Foreign', urn: `${other.urn}:app` } });
    await createDbAgentOrgGrant(db, other.id, parent.id);
    await createDbAgentOrgGrant(db, other.id, child.id);
    await db.appAgent.createMany({ data: [{ appId, agentId: parent.id }, { appId: foreign.id, agentId: parent.id }] });
    const req = await request(child, 'daily', await node(child.mem, 'processes:daily'));
    const result = await M.publishAgentImportWithGrantReport(null, { parentAgentRef: parent.id, importedAgentRef: child.id, position: 0 }, ctxOf(admin));
    expect(result.grantRequests.written).toEqual([expect.objectContaining({ appId, requestNodeId: req })]);
    expect(result.grantRequests.skipped).toEqual([]);
    expect(result.grantRequests.alreadyPending).toEqual([]);
    expect((await grantsOf(child.id)).map((r) => r.app_id).sort()).toEqual([appId, foreign.id].sort());
  });
});
