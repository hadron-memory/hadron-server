/**
 * #5584 (hrn:node:hadronmemory.com:specs:cor:dmo:060:22, "To which App"; Holger 2026-11-30 "widen attach", and QE "yes" for
 * the picker): `attachMemoryToApp` and the attachable-memory picker `attachableMemories` admit the owner of a USER-OWNED App
 * who has no `app_members` row, the same set `createMemoryInApp` admits (cor:dmo:060:20). Nothing else changes: a
 * non-member who does not own the App gets the same FORBIDDEN as an unknown App, the principal refusals (App key, worker
 * session, impersonation, run) stand for the owner too, and an organization's App admits members only.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent, createDbAppMember, createDbOrgAndGraph } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { seedRateConfig } from '../../../../auth/lib/rateLimit/index.js';
import { lockAuthorityAnchors } from '../../../../auth/lib/auth/authorityAnchors.js';
import { waitForLockWaitersOfType } from '../../../../../shared/test/lockWait.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });
const asUser = (userId: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: [], ...extra }) as Context;

const PICK = `query($appRef: ID!) { attachableMemories(appRef: $appRef) { total items { id } } }`;
async function pick(ctx: Context, appRef: string) {
  const r = await server.executeOperation({ query: PICK, variables: { appRef } }, { contextValue: ctx });
  if (r.body.kind !== 'single') throw new Error('single response required');
  const { data, errors } = r.body.singleResult as { data?: any; errors?: Array<{ message: string; extensions?: { code?: string } }> };
  if (errors?.length) return { refused: { code: errors[0].extensions?.code, message: errors[0].message } };
  return { ids: (data.attachableMemories.items as Array<{ id: string }>).map((m) => m.id) };
}
const ATTACH = `mutation($memoryRef: ID!, $appRef: ID!) { attachMemoryToApp(memoryRef: $memoryRef, appRef: $appRef) { id } }`;
async function attach(ctx: Context, memoryRef: string, appRef: string) {
  const r = await server.executeOperation({ query: ATTACH, variables: { memoryRef, appRef } }, { contextValue: ctx });
  if (r.body.kind !== 'single') throw new Error('single response required');
  const { errors } = r.body.singleResult as { errors?: Array<{ message: string; extensions?: { code?: string } }> };
  if (errors?.length) return { refused: { code: errors[0].extensions?.code, message: errors[0].message } };
  return { ok: true as const };
}
const linked = (appId: string, memoryId: string) => db.appMemoryLink.count({ where: { appId, memoryId } });

let owner: { id: string; handle: string };
let guest: { id: string; handle: string };
let stranger: { id: string; handle: string };
let app: { id: string; urn: string };
let ownerMem: { id: string; urn: string };
let strangerMem: { id: string; urn: string };

async function mkUser(handle: string, n: number) {
  return db.user.create({ data: { githubId: n, githubUsername: handle, handle } });
}
async function ownMemory(u: { id: string; handle: string }, slug: string) {
  return db.memory.create({
    data: { id: generateId(), urn: `${u.handle}:${slug}`, name: slug, class: 'personal', ownerUserId: u.id, userId: u.id, organizationId: null },
  });
}

beforeEach(async () => {
  await cleanDb(db);
  await seedRateConfig(db);
  owner = await mkUser('oona', 5584_1);
  guest = await mkUser('gil', 5584_2);
  stranger = await mkUser('stu', 5584_3);
  const agent = await db.agent.create({ data: { id: generateId(), name: 'coach', urn: `${owner.handle}:coach`, ownerUserId: owner.id } });
  app = await db.app.create({ data: { id: generateId(), name: 'tutor', urn: `${owner.handle}:tutor`, ownerUserId: owner.id } });
  await createDbAppAgent(db, app.id, agent.id);
  await createDbAppMember(db, app.id, guest.id, 'member');
  ownerMem = await ownMemory(owner, 'notes');
  strangerMem = await ownMemory(stranger, 'notes');
  // The premise: the owner holds NO membership row in their own App.
  expect(await db.appMember.count({ where: { appId: app.id, userId: owner.id } })).toBe(0);
});

describe('#5584: the owner of a user-owned App, with no membership row', () => {
  it('attaches a memory they read in their own right (red on main: FORBIDDEN)', async () => {
    expect(await attach(asUser(owner.id), ownerMem.urn, app.id)).toEqual({ ok: true });
    expect(await linked(app.id, ownerMem.id)).toBe(1);
  });

  it('the picker offers that memory (red on main: FORBIDDEN), and attach accepts every id it offers', async () => {
    const r = await pick(asUser(owner.id), app.id);
    expect(r).toEqual({ ids: [ownerMem.id] });
    for (const id of r.ids!) expect(await attach(asUser(owner.id), id, app.id)).toEqual({ ok: true });
  });

  it('an uninstalled App answers the owner APP_UNINSTALLED, as it answers a member (red on main: FORBIDDEN)', async () => {
    const guestMem = await ownMemory(guest, 'mine');
    await db.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } });
    const member = await attach(asUser(guest.id), guestMem.urn, app.id);
    expect(member).toMatchObject({ refused: { code: 'APP_UNINSTALLED' } });
    expect(await attach(asUser(owner.id), ownerMem.urn, app.id)).toEqual(member);
    expect(await pick(asUser(owner.id), app.id)).toEqual(await pick(asUser(guest.id), app.id));
    expect(await linked(app.id, ownerMem.id)).toBe(0);
  });

  it('the memory rules still apply: a memory the owner cannot read is refused as not found, the same as for a member, and writes nothing', async () => {
    const r = await attach(asUser(owner.id), strangerMem.urn, app.id);
    expect(r).toMatchObject({ refused: { message: expect.stringMatching(/^MEMORY_NOT_FOUND/) } });
    // The same refusal a member gets for the same memory: the owner gains nothing on the memory side.
    expect(await attach(asUser(guest.id), strangerMem.urn, app.id)).toEqual(r);
    expect(await linked(app.id, strangerMem.id)).toBe(0);
  });

  it.each([
    ['an App key', { appKeyId: 'k' }],
    ['a worker session', { sessionId: 's' }],
    ['an impersonation', { impersonation: { actorUserId: 'someone' } }],
  ] as const)('%s stays refused with the one FORBIDDEN, for the owner too', async (_label, extra) => {
    const r = await attach(asUser(owner.id, extra as Partial<Context>), ownerMem.urn, app.id);
    expect(r).toEqual({ refused: { code: 'FORBIDDEN', message: 'Forbidden' } });
    expect(await linked(app.id, ownerMem.id)).toBe(0);
  });
});

describe('#5584: who is still refused', () => {
  it('a non-member who does not own the App gets the same FORBIDDEN as an unknown App, on both doors, and writes nothing', async () => {
    const unknown = await attach(asUser(stranger.id), strangerMem.urn, 'nobody:no-such-app');
    expect(unknown).toEqual({ refused: { code: 'FORBIDDEN', message: 'Forbidden' } });
    expect(await attach(asUser(stranger.id), strangerMem.urn, app.id)).toEqual(unknown);
    expect(await pick(asUser(stranger.id), app.id)).toEqual({ refused: unknown.refused });
    expect(await linked(app.id, strangerMem.id)).toBe(0);
  });

  it('a member is admitted as before', async () => {
    const mine = await ownMemory(guest, 'mine');
    expect(await attach(asUser(guest.id), mine.urn, app.id)).toEqual({ ok: true });
  });

  it('an organization\'s App admits members only: a non-member org owner is refused', async () => {
    const { org } = await createDbOrgAndGraph(db, { orgName: 'attach5584', graphName: 'base' });
    await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'OWNER' } as never });
    const orgApp = await db.app.create({ data: { id: generateId(), name: 'org-app', urn: `${org.urn}:org-app`, organizationId: org.id } });
    const r = await attach(asUser(owner.id), ownerMem.urn, orgApp.id);
    expect(r).toEqual({ refused: { code: 'FORBIDDEN', message: 'Forbidden' } });
    expect(await pick(asUser(owner.id), orgApp.id)).toEqual({ refused: r.refused });
  });

  it('after the App moves to an organization, its former owner is no longer admitted without a membership row', async () => {
    const { org } = await createDbOrgAndGraph(db, { orgName: 'attach5584moved', graphName: 'base' });
    await db.app.update({ where: { id: app.id }, data: { organizationId: org.id, ownerUserId: null } });
    expect(await attach(asUser(owner.id), ownerMem.urn, app.id)).toEqual({ refused: { code: 'FORBIDDEN', message: 'Forbidden' } });
  });
});

describe('#5584: judged again on the App re-read under its anchor', () => {
  it('attach vs a concurrent move of the App to an organization: waits on the App anchor, then refuses the former owner', async () => {
    const { org } = await createDbOrgAndGraph(db, { orgName: 'attach5584race', graphName: 'base' });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let held!: () => void;
    const isHeld = new Promise<void>((r) => { held = r; });
    const done = db.$transaction(async (tx) => {
      await lockAuthorityAnchors(tx, [{ kind: 'app', id: app.id }], 'exclusive');
      await tx.app.update({ where: { id: app.id }, data: { organizationId: org.id, ownerUserId: null } });
      held();
      await gate;
    }, { timeout: 20_000 });
    // #5894: the holder's rejection is observed at once. `holderFailed` never settles while the holder lives and rejects with
    // the holder's own error if it throws, so each staging step below races it instead of waiting out the test timeout.
    const holderFailed = done.then(() => new Promise<never>(() => {}));
    holderFailed.catch(() => {}); // observed by `await done` below; this only keeps a late rejection from going unhandled
    const staging = new AbortController();
    const bound = setTimeout(() => staging.abort(), 10_000);
    const deadline = new Promise<never>((_, reject) => {
      staging.signal.addEventListener('abort', () => reject(new Error('#5894: the race was not staged within 10 s')));
    });
    deadline.catch(() => {});
    let racing: ReturnType<typeof attach> | undefined;
    try {
      await Promise.race([isHeld, holderFailed, deadline]);
      // The pre-transaction check reads the committed row (still user-owned) and admits; the re-read under the anchor must not.
      racing = attach(asUser(owner.id), ownerMem.urn, app.id);
      // #5894: the racer is observed at once too. It must queue on the App anchor, so settling before the waiter appears
      // (a rejection, or an answer that never waited) fails the staging with that outcome instead of waiting out the bound.
      const racerSettled = racing.then(
        (r) => { throw new Error(`#5894: attach settled before it queued on the App anchor: ${JSON.stringify(r)}`); },
        (e: unknown) => { throw e; },
      );
      racerSettled.catch(() => {}); // observed by the race below, or by `await racing` after a successful staging
      const waiting = waitForLockWaitersOfType(db, 'advisory', 1, 10_000, staging.signal);
      waiting.catch(() => {}); // a poll the race left behind stops on the abort below
      await Promise.race([waiting, holderFailed, racerSettled, deadline]);
    } finally {
      clearTimeout(bound);
      staging.abort();
      release();
      await Promise.allSettled([done, racing]);
    }
    await done;
    expect(await racing).toEqual({ refused: { code: 'FORBIDDEN', message: 'Forbidden' } });
    expect(await linked(app.id, ownerMem.id)).toBe(0);
    // #5894: the test's own timeout sits above the 10 s staging bound plus the drain in `finally`, so the bound always fires
    // first and names the failure, and the drain completes before the runner gives up.
  }, 30_000);
});
