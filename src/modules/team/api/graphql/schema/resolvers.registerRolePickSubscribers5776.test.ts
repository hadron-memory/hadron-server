/** #5776 — step 3 of registerRolePick routes to a worker whose role Agent subscribes to the code (cor:agt:110:05), not to a role by name. */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const M = resolvers.Mutation as any;
const CODE = 'stall.not-started';
const TICKER = 'Escalations';

let org: { id: string; urn: string };
let admin: { id: string };
let member: { id: string };
let app: { id: string };
let holderAgentId: string;
let holderMemoryId: string;

const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] });
const pick = (userId: string, extra: Record<string, unknown> = {}, appId = app.id, code = CODE) =>
  (resolvers.Query as any).registerRolePick({}, { appRef: appId, code, ...extra }, ctx(userId));
const ids = (r: any) => r.entries.map((e: any) => `${e.kind}:${e.id}`);
const at = (m: number) => new Date(Date.UTC(2026, 11, 3, 10, m));

async function worker(name: string, agentId: string, role: string | null = null, appId = app.id) {
  return db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId, name, slug: name.toLowerCase().replaceAll(' ', '-'), role }, select: { id: true } });
}
const bind = (w: { id: string }, agentId: string, role = 'engineer', appId = app.id) =>
  db.session.create({ data: { id: generateId(), appId, workerId: w.id, agentId, role, family: 'codex', startedAt: new Date(), updatedAt: new Date() }, select: { id: true } });
const lastAssigned = (w: { id: string }, m: number) =>
  db.agentTeamEvent.create({ data: { appId: app.id, type: 'task.assigned', subjectWorkerId: w.id, createdAt: at(m), payload: { assignee: { workerId: w.id } } } });
const node = (memoryId: string, loc: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content: '# x', ...extra } });
async function roleAgent(name: string, orgId = org.id, owner = admin.id) {
  const a = await M.createAgent({}, { orgRef: orgId, name }, ctx(owner));
  return a.id as string;
}
const installAgent = (agentId: string, appId = app.id) => db.appAgent.create({ data: { appId, agentId } });
const subscribe = (agentId: string, name = TICKER) =>
  db.agentTickerSubscription.create({ data: { agentId, name, normalizedName: name.toLowerCase() } });
const mkTicker = (appId: string, name = TICKER, reasons = [`alarm:${CODE}`], extra: Record<string, unknown> = {}) =>
  db.ticker.create({ data: { id: generateId(), appId, name, slug: `t-${generateId().slice(-8)}`, ownerUserId: admin.id, tickCode: 'tick.r5776', cadenceSeconds: 600, reasons, ...extra } });
/** A free, bound worker on a subscribing role Agent (installed, selecting the ticker by name). */
async function subscriber(name: string, role = 'engineer') {
  const a = await roleAgent(`Role ${name}`);
  await installAgent(a);
  await subscribe(a);
  const w = await worker(name, a, role);
  await bind(w, a, role);
  return { w, a };
}

beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().toLowerCase();
  org = await db.organization.create({ data: { id: generateId(), name: 'sub-org', urn: `sub-${suffix}.example` } });
  admin = await db.user.create({ data: { githubId: 577601, githubUsername: 'sub-admin', handle: 'sub-admin', roles: ['READER'] } });
  member = await db.user.create({ data: { githubId: 577602, githubUsername: 'sub-member', handle: 'sub-member', roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  holderAgentId = await roleAgent('Holder Agent');
  holderMemoryId = (await db.agent.findUniqueOrThrow({ where: { id: holderAgentId } })).systemMemoryId as string;
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
  await installAgent(holderAgentId);
  await node(holderMemoryId, 'roles');
  await node(holderMemoryId, `register:${CODE}`, { data: { registerEntry: { code: CODE, taskLoc: 'tasks:stall' } } });
  await node(holderMemoryId, 'tasks:stall', { isRunnable: true });
  await mkTicker(app.id);
});

describe('#5776 step 3: the subscriber route', () => {
  it('1. a free, readable subscriber with a differently named role is picked', async () => {
    const s = await subscriber('Sue', 'engineer');
    expect(ids(await pick(admin.id))).toEqual([`WORKER:${s.w.id}`]);
  });

  it('1b. a subscription inherited along the Agent chain counts', async () => {
    const base = await roleAgent('Base'); await subscribe(base);
    const child = await roleAgent('Child'); await db.agent.update({ where: { id: child }, data: { extendsAgentId: base } });
    await installAgent(child);
    const w = await worker('Ivy', child, 'engineer'); await bind(w, child);
    expect(ids(await pick(admin.id))).toEqual([`WORKER:${w.id}`]);
  });

  it('2. a non-subscriber with the old fixed role is not picked; a paused or busy subscriber is skipped', async () => {
    const other = await roleAgent('Other'); await installAgent(other);
    const coord = await worker('Cora', other, 'coordinator'); await bind(coord, other, 'coordinator');
    const s = await subscriber('Sue');
    expect(ids(await pick(admin.id))).toEqual([`WORKER:${s.w.id}`]);
    await db.agentTask.create({ data: { appId: app.id, title: 'Busy', ownerUserId: member.id, assigneeWorkerId: s.w.id, assignedAt: at(0) } });
    expect((await pick(admin.id)).entries.every((e: any) => e.kind === 'USER')).toBe(true);
    await db.agentTask.deleteMany({ where: { assigneeWorkerId: s.w.id } });
    await db.workerAvailability.create({ data: { workerId: s.w.id, state: 'unavailable', reason: 'other', setAt: at(0), setBy: 'holder', setByUserId: admin.id } });
    expect((await pick(admin.id)).entries.every((e: any) => e.kind === 'USER')).toBe(true);
  });

  it('2b. a ticker that does not carry the code, or is disabled or deleted, or exists only in another App, subscribes nobody', async () => {
    await db.ticker.deleteMany({ where: { appId: app.id } });
    const s = await subscriber('Sue');
    for (const t of [
      () => mkTicker(app.id, TICKER, ['every-tick']),
      () => mkTicker(app.id, TICKER, ['alarm:stall.no-progress']),
      () => mkTicker(app.id, TICKER, [`alarm:${CODE}`], { enabled: false }),
      () => mkTicker(app.id, TICKER, [`alarm:${CODE}`], { deletedAt: new Date() }),
      async () => { // the only ticker of that name is another App's: it never resolves here
        const o = await db.organization.create({ data: { id: generateId(), name: 'O3', urn: `o3-${generateId().toLowerCase()}.example` } });
        const oa = await db.app.create({ data: { id: generateId(), organizationId: o.id, name: 'Elsewhere', urn: `${o.urn}:team` } });
        await mkTicker(oa.id); // defaults: the same name and the code's alarm reason, so only the App differs
      },
    ]) {
      await db.ticker.deleteMany({ where: { appId: app.id } });
      await t();
      expect((await pick(admin.id)).entries.every((e: any) => e.kind === 'USER'), 'no route').toBe(true);
    }
    await db.ticker.deleteMany({ where: { appId: app.id } });
    await mkTicker(app.id);
    expect(ids(await pick(admin.id))).toEqual([`WORKER:${s.w.id}`]);
  });

  it('2c. a retired alarm kind never matches, and a closed reason is never read as a code (SEC10 P3s)', async () => {
    await db.ticker.deleteMany({ where: { appId: app.id } });
    const s = await subscriber('Sue');
    // `alarm:retired.kind` is stored but not a writable alarm type: the code of that name finds no subscriber.
    await mkTicker(app.id, TICKER, ['alarm:retired.kind']);
    expect((await pick(admin.id, {}, app.id, 'retired.kind')).entries.every((e: any) => e.kind === 'USER')).toBe(true);
    // A code spelled like a closed reason matches no ticker that merely carries that reason.
    await db.ticker.deleteMany({ where: { appId: app.id } });
    await mkTicker(app.id, TICKER, ['every-tick']);
    expect((await pick(admin.id, {}, app.id, 'every-tick')).entries.every((e: any) => e.kind === 'USER')).toBe(true);
    // Control: the writable alarm kind does route.
    await db.ticker.deleteMany({ where: { appId: app.id } });
    await mkTicker(app.id);
    expect(ids(await pick(admin.id))).toEqual([`WORKER:${s.w.id}`]);
  });

  it('3. two eligible subscribers are ordered by least recent assignment, then name', async () => {
    const [a, b, c] = [await subscriber('Anne'), await subscriber('Beth'), await subscriber('Cleo')];
    await lastAssigned(a.w, 5); await lastAssigned(b.w, 1);
    expect(ids(await pick(admin.id))).toEqual([`WORKER:${c.w.id}`]);
    await lastAssigned(c.w, 9);
    expect(ids(await pick(admin.id))).toEqual([`WORKER:${b.w.id}`]);
  });

  it('4. an unreadable subscriber Agent neither appears nor perturbs a readable subscriber\'s pick', async () => {
    const fo = await db.organization.create({ data: { id: generateId(), name: 'F', urn: `f-${generateId().toLowerCase()}.example` } });
    const fu = await db.user.create({ data: { handle: `fo-${generateId()}` } });
    await db.orgMember.create({ data: { organizationId: fo.id, userId: fu.id, role: 'ADMIN' } });
    const hidden = await roleAgent('Hidden', fo.id, fu.id);
    await installAgent(hidden); await subscribe(hidden);
    const h = await worker('Aaron', hidden, 'engineer'); await bind(h, hidden); // ranks first by name and never assigned
    const s = await subscriber('Zed');
    const before = await pick(admin.id);
    expect(ids(before)).toEqual([`WORKER:${s.w.id}`]);
    expect(ids(before)).not.toContain(`WORKER:${h.id}`);
    // Alone, the unreadable subscriber reads as no subscriber: the managers answer.
    await db.worker.update({ where: { id: s.w.id }, data: { retiredAt: at(0) } });
    expect((await pick(admin.id)).entries.every((e: any) => e.kind === 'USER')).toBe(true);
  });

  it('5. a subscriber of another App or tenant is never considered; a same-App one is the control', async () => {
    const otherOrg = await db.organization.create({ data: { id: generateId(), name: 'O2', urn: `o2-${generateId().toLowerCase()}.example` } });
    const ou = await db.user.create({ data: { handle: `o2-${generateId()}` } });
    await db.orgMember.create({ data: { organizationId: otherOrg.id, userId: ou.id, role: 'ADMIN' } });
    const otherApp = await db.app.create({ data: { id: generateId(), organizationId: otherOrg.id, name: 'Other', urn: `${otherOrg.urn}:team` } });
    const oa = await roleAgent('Elsewhere', otherOrg.id, ou.id);
    await installAgent(oa, otherApp.id); await subscribe(oa);
    await mkTicker(otherApp.id);
    const ow = await worker('Olga', oa, 'engineer', otherApp.id); await bind(ow, oa, 'engineer', otherApp.id);
    expect((await pick(admin.id)).entries.every((e: any) => e.kind === 'USER')).toBe(true);
    const s = await subscriber('Sue');
    expect(ids(await pick(admin.id))).toEqual([`WORKER:${s.w.id}`]);
  });

  it('5b. a subscription never grants access: an Agent the caller cannot read stays out even when it subscribes and a ticker names it', async () => {
    const fo = await db.organization.create({ data: { id: generateId(), name: 'F2', urn: `f2-${generateId().toLowerCase()}.example` } });
    const fu = await db.user.create({ data: { handle: `fo2-${generateId()}` } });
    await db.orgMember.create({ data: { organizationId: fo.id, userId: fu.id, role: 'ADMIN' } });
    const hidden = await roleAgent('Hidden2', fo.id, fu.id);
    await installAgent(hidden); await subscribe(hidden);
    const h = await worker('Hal', hidden, 'engineer'); await bind(h, hidden);
    expect(ids(await pick(admin.id))).not.toContain(`WORKER:${h.id}`);
  });

  it('6. controls: the named worker wins step 1, the lowest depth wins step 2, managers answer step 4, empty stays valid', async () => {
    const holder = await worker('Holder', holderAgentId, 'engineer'); await bind(holder, holderAgentId);
    const s = await subscriber('Sue');
    expect(ids(await pick(admin.id))).toEqual([`WORKER:${holder.id}`]); // step 2 beats the subscriber
    expect(ids(await pick(admin.id, { workerRef: holder.id }))).toEqual([`WORKER:${holder.id}`]); // step 1
    await db.worker.update({ where: { id: holder.id }, data: { retiredAt: at(0) } });
    expect(ids(await pick(admin.id))).toEqual([`WORKER:${s.w.id}`]);
    await db.worker.update({ where: { id: s.w.id }, data: { retiredAt: at(0) } });
    const r = await pick(admin.id);
    expect(r.entries.every((e: any) => e.kind === 'USER')).toBe(true);
    expect(r.entries.map((e: any) => e.id)).toContain(admin.id);
    expect(await pick(member.id)).toMatchObject({ entries: [] });
  });

  it('does not consult the deprecated registerPickRoles list', async () => {
    const coordAgent = await roleAgent('Listed'); await installAgent(coordAgent);
    const w = await worker('Cora', coordAgent, 'coordinator'); await bind(w, coordAgent, 'coordinator');
    // The list names the worker's own role and holds it on the App; step 3 still must not read it.
    await db.agentTaskStallSchedule.upsert({ where: { appId: app.id }, create: { appId: app.id, registerPickRoles: ['coordinator'] }, update: { registerPickRoles: ['coordinator'] } });
    expect((await db.agentTaskStallSchedule.findUniqueOrThrow({ where: { appId: app.id } })).registerPickRoles).toEqual(['coordinator']);
    const r = await pick(admin.id);
    expect(ids(r)).not.toContain(`WORKER:${w.id}`);
    expect(r.entries.every((e: any) => e.kind === 'USER')).toBe(true);
  });
});
