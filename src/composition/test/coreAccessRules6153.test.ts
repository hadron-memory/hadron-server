/**
 * #6153: `core`'s register of memory access rules (`src/modules/core/needs.ts`, "Who may read or write a memory"), with
 * the filler a server has (`platform`'s record, `src/composition/hooks.ts`), with none, and with the record a server
 * composed without `platform` would provide (`src/composition/memoryOnlyAccessRules.ts`).
 *
 * Holds: `platform` fills the slot, in production and in the test setup with the same record; every rule is present
 * with its declared kind, operations and effect (and the one fence, `writeAuthorityLocks`, with no key); the slot is
 * required, so a composition that fills nothing does not start and every gate function that reaches a rule throws; a
 * process that never loaded the composition is refused; the gate asks each rule with the client it holds (a
 * transaction's, inside one), obeys its answer (each App rule of S4 at each of its places, a no from one member taking
 * away only what that member admitted), and lets what it throws reach the caller unchanged; and the memory-only record
 * answers as it states.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import {
  assertRequiredNeedsFilled, NeedsNotComposedError, NeedsSlotTakenError, NeedsUnfilledError, uncomposeNeedsForTests, unfilledRequiredNeeds,
} from '../../shared/lib/needs.js';
import { coreNeeds, type MemoryAccessRules } from '../../modules/core/needs.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { runAuthContext } from '../../modules/auth/lib/auth/runPrincipal.js';
import {
  canReadMemory, canWriteToMemory, explainWriteRefusal, filterReadableMemoryIds, getMemoryAccess,
} from '../../modules/core/mcp/access-control.js';
import {
  canReadMemoryRecord, getAccessibleMemoryIds, requireMemoryWriteAccess, withoutRequestCaches, type Context,
} from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { requireMemoryDeleteAccess } from '../../modules/core/api/graphql/schema/resolvers.memoryDeleteAccess.js';
import { concealWriteBeyondRead, INSTALL_CONCEALED } from '../../modules/core/api/graphql/schema/installConcealment.js';
import { deleteMemoryInTx } from '../../modules/core/api/graphql/schema/memoryDelete.js';
import { resolvers } from '../api/graphql/schema/resolvers.js';
import { getOrgReadableMemoryIds } from '../../modules/core/lib/auth/orgReadableMemory.js';
import { platformAccessRules, platformMemoryAccessRules } from '../../modules/platform/lib/auth/memoryAccessRules.js';
import { MEMORY_ONLY_ACCESS_RULES, memoryOnlyAccessRules } from '../memoryOnlyAccessRules.js';
import { provideCoreNeeds } from '../hooks.js';

const tag = `coreaccess6153-${generateId().slice(-8).toLowerCase()}`;
const w: Record<string, string> = {};
let restore: (() => void) | null = null;
let run: AuthContext;

const userAuth = (id: string, roles: string[] = ['READER']) => ({ userId: id, roles, clientId: `user:${id}` }) as AuthContext;
const ctxOf = (auth: AuthContext, extra: Partial<Context> = {}) => ({ db, ...auth, ...extra }) as unknown as Context;
const admin = () => userAuth(w.admin!);
const padmin = () => userAuth(w.padmin!, ['ADMIN']);
const selected = () => ({ ...userAuth(w.owner!), apiKeyId: generateId(), appId: w.app! }) as AuthContext;
/** The App's participant (an org contributor): reads the installed row, manages nothing. */
const participant = () => userAuth(w.owner!);
/** The organization's admin, under the App's selection: the App-keyed branch of the GraphQL write gate. */
const adminInApp = () => ({ ...userAuth(w.admin!), apiKeyId: generateId(), appId: w.app! }) as AuthContext;
const preflight = { installWritePreflight: true } as Partial<Context>;
/** A member of the organization's App and of the person-owned App (no organization role): holds the person-owned App's working memory. */
const member = () => userAuth(w.member!);
/** The organization's App's own key: reaches what the App reaches, and takes part in nothing (no person). */
const appKey = () => ({ appId: w.app!, apiKeyId: generateId(), clientId: `app:${w.app}` }) as AuthContext;
const fullRow = (name: string) => db.memory.findUniqueOrThrow({ where: { id: w[name]! } });
const Q = resolvers.Query as unknown as Record<string, (...args: unknown[]) => Promise<{ items: Array<{ id: string }> }>>;
const listed = async (ctx: Context) => (await Q.memories!({}, { filter: { memoryClasses: ['system'] }, limit: 100 }, ctx)).items.map((m) => m.id);
const installRow = () => db.memory.findUniqueOrThrow({ where: { id: w.install! } });
const written = () => ({ id: generateId(), memoryId: w.install!, loc: 'x', name: 'title', content: 'secret' });
const allowed = async (p: Promise<unknown>) => { try { await p; return true; } catch { return false; } };

async function mem(name: string, data: Record<string, unknown>): Promise<string> {
  const id = generateId();
  await db.memory.create({ data: { id, name, urn: `${tag}-o:${name}`, ...data } as never });
  w[name] = id;
  return id;
}

/** Every gate function that reaches a rule, each called so that it does, by the rule and the place it is asked. */
const GATE_CALLS: Array<[string, () => Promise<unknown>]> = [
  ['definitionManagers.manages, MCP canWriteToMemory, an org-owned definition', () => canWriteToMemory(db, admin(), w['sys:org']!)],
  ['definitionManagers.manages, MCP canWriteToMemory, a person-owned definition', () => canWriteToMemory(db, padmin(), w['sys:solo']!)],
  ['definitionManagers.manages, GraphQL requireMemoryWriteAccess, an org-owned definition', () => requireMemoryWriteAccess(ctxOf(admin()), w['sys:org']!)],
  ['definitionManagers.manages, GraphQL requireMemoryWriteAccess, a person-owned definition', () => requireMemoryWriteAccess(ctxOf(padmin()), w['sys:solo']!)],
  ['definitionManagers.managed, getOrgReadableMemoryIds', () => getOrgReadableMemoryIds(db, w.admin!)],
  ['definitionManagers.managed, GraphQL getAccessibleMemoryIds', () => getAccessibleMemoryIds(ctxOf(admin()), w['sys:org']!)],
  ['strictOwnerHold.legacyRowHeld, MCP canWriteToMemory', () => canWriteToMemory(db, run, w.legacy!)],
  ['strictOwnerHold.legacyRowHeld, MCP canReadMemory', () => canReadMemory(db, run, w.legacy!)],
  ['strictOwnerHold.ownerHolds, MCP canWriteToMemory', () => canWriteToMemory(db, run, w['in-app']!)],
  ['strictOwnerHold.ownerHolds, MCP canReadMemory', () => canReadMemory(db, run, w['in-app']!)],
  ['strictOwnerHold.batch, MCP filterReadableMemoryIds', () => filterReadableMemoryIds(db, run, [w.legacy!])],
  ['installedRow.audience, MCP canReadMemory', () => canReadMemory(db, participant(), w.install!)],
  ['installedRow.readable, MCP getMemoryAccess', () => getMemoryAccess(db, participant())],
  ['installedRow.readable, GraphQL getAccessibleMemoryIds', () => getAccessibleMemoryIds(ctxOf(participant()), w.install!)],
  ['installedRow.fencedAudience, GraphQL requireMemoryWriteAccess, the user branch', () => requireMemoryWriteAccess(ctxOf(admin(), preflight), w.install!)],
  ['installedRow.fencedAudience, GraphQL requireMemoryWriteAccess, the App-keyed branch', () => requireMemoryWriteAccess(ctxOf(adminInApp(), preflight), w.install!)],
  ['installedRow.fencedAudience, requireMemoryDeleteAccess', async () => requireMemoryDeleteAccess(ctxOf(admin()), await installRow())],
  ['installedRow.listable, Query.memories', () => Q.memories!({}, { filter: { memoryClasses: ['system'] }, limit: 100 }, ctxOf(admin()))],
  ['installedRow.audience, concealWriteBeyondRead', () => concealWriteBeyondRead(ctxOf(participant()), written())],
  ['appIdReach.reach, MCP getMemoryAccess', () => getMemoryAccess(db, appKey())],
  ['appIdReach.reach, GraphQL getAccessibleMemoryIds (appDerivedMemoryIds)', () => getAccessibleMemoryIds(ctxOf(member()), w.team!)],
  ['appIdReach.participatingAppIds, MCP canWriteToMemory, an app row', () => canWriteToMemory(db, participant(), w.team!)],
  ['appIdReach.participatingAppIds, explainWriteRefusal', () => explainWriteRefusal(db, participant(), w.install!)],
  ['personOwnedAppIdMembers.isMember, MCP canWriteToMemory', () => canWriteToMemory(db, member(), w['team:solo']!)],
  ['personOwnedAppIdMembers.isMember, MCP canReadMemory', () => canReadMemory(db, member(), w['team:solo']!)],
  ['personOwnedAppIdMembers.members, MCP getMemoryAccess', () => getMemoryAccess(db, member())],
  ['workingMemoryReach.reach, MCP canWriteToMemory, a person-owned working memory', () => canWriteToMemory(db, member(), w['work:solo']!)],
  ['workingMemoryReach.reach, MCP canWriteToMemory, an organization\'s working memory', () => canWriteToMemory(db, participant(), w['work:org']!)],
  ['workingMemoryReach.reach, MCP canReadMemory', () => canReadMemory(db, member(), w['work:solo']!)],
  ['workingMemoryReach.reach, MCP filterReadableMemoryIds', () => filterReadableMemoryIds(db, member(), [w['work:solo']!])],
  ['workingMemoryReach.reach, GraphQL getAccessibleMemoryIds, a platform administrator', () => getAccessibleMemoryIds(ctxOf(padmin()), w['work:padmin']!)],
  ['appIdMemberRecord.memberApp, GraphQL canReadMemoryRecord', async () => canReadMemoryRecord(ctxOf(member()), await fullRow('k:app'))],
  ['writeAuthorityLocks.first, deleteMemoryInTx', () => db.$transaction((tx) => deleteMemoryInTx(tx, ctxOf(admin()), w.install!, async () => {}), { timeout: 60_000 })],
];

beforeAll(async () => {
  const org = await db.organization.create({ data: { id: generateId(), name: `${tag}-o`, urn: `${tag}-o` } });
  w.org = org.id;
  for (const name of ['owner', 'admin', 'padmin', 'solo', 'member']) {
    const row = await db.user.create({ data: { handle: `${tag}-${name}`, email: `${tag}-${name}@example.test`, roles: name === 'padmin' ? ['ADMIN'] : ['READER'] } });
    w[name] = row.id;
  }
  await db.orgMember.create({ data: { organizationId: org.id, userId: w.owner!, role: 'CONTRIBUTOR' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: w.admin!, role: 'ADMIN' } });
  const sysOrg = await mem('sys:org', { class: 'system', organizationId: org.id });
  const sysSolo = await mem('sys:solo', { class: 'system', ownerUserId: w.solo });
  w.agent = (await db.agent.create({ data: { id: generateId(), name: 'a', urn: `${tag}-o:a`, organizationId: org.id, systemMemoryId: sysOrg } })).id;
  w.agentSolo = (await db.agent.create({ data: { id: generateId(), name: 's', urn: `${tag}-o:s`, ownerUserId: w.solo, systemMemoryId: sysSolo } })).id;
  w.app = (await db.app.create({ data: { id: generateId(), name: `${tag}-app`, urn: `${tag}-o:app`, organizationId: org.id } })).id;
  await db.appAgent.create({ data: { appId: w.app, agentId: w.agent } });
  await db.agentSubscription.create({ data: { userId: w.owner!, agentId: w.agent, activatedAt: new Date() } });
  await mem('legacy', { class: 'personal', userId: w.owner, organizationId: org.id, userMemoryOfAgentId: w.agent });
  await mem('in-app', { class: 'personal', userId: w.owner, organizationId: org.id, appId: w.app, userMemoryOfAgentId: w.agent });
  // The App's install memory of its Agent: read by its participants, written (fenced) and deleted by its managers.
  await mem('install', { class: 'system', appId: w.app, installOfAgentId: w.agent, isInstallMemory: true, organizationId: org.id });
  run = runAuthContext({ id: generateId(), appId: w.app, userId: w.owner!, organizationId: org.id });
  // The App rules (#6153 S4): the organization's App's team space, knowledge and working memory (held by its participant),
  // and a person-owned App (solo's) with a member, its team space and its working memory (held by the member).
  await db.appMember.create({ data: { appId: w.app, userId: w.member!, role: 'member' } });
  await mem('team', { class: 'app', organizationId: org.id, appId: w.app });
  // Knowledge made in the App: its record opens to the App's member by the member row (the fast path), its content does not.
  await mem('k:app', { class: 'knowledge', organizationId: org.id, appId: w.app });
  await mem('work:org', { class: 'app', organizationId: org.id, appId: w.app });
  w.soloApp = (await db.app.create({ data: { id: generateId(), name: `${tag}-solo-app`, urn: `${tag}-o:solo-app`, ownerUserId: w.solo } })).id;
  await db.appMember.create({ data: { appId: w.soloApp, userId: w.member!, role: 'member' } });
  await mem('team:solo', { class: 'app', ownerUserId: w.solo, appId: w.soloApp });
  await mem('work:solo', { class: 'app', ownerUserId: w.solo, appId: w.soloApp });
  // A working memory of the person-owned App held by the platform administrator: its GraphQL set (the platform-administrator
  // branch leaves another person's rows out of its listing) reaches it through the working-memory rule alone.
  await mem('work:padmin', { class: 'app', ownerUserId: w.solo, appId: w.soloApp });
  await db.worker.create({ data: {
    ...WORKER_SIGNATURE_DEFAULTS, appId: w.app, agentId: w.agent, name: 'wo', slug: `${tag}-wo`, memoryId: w['work:org'], heldByUserId: w.owner, heldAt: new Date(),
  } });
  await db.worker.create({ data: {
    ...WORKER_SIGNATURE_DEFAULTS, appId: w.soloApp, agentId: w.agentSolo, name: 'ws', slug: `${tag}-ws`, memoryId: w['work:solo'], heldByUserId: w.member, heldAt: new Date(),
  } });
  await db.worker.create({ data: {
    ...WORKER_SIGNATURE_DEFAULTS, appId: w.soloApp, agentId: w.agentSolo, name: 'wp', slug: `${tag}-wp`, memoryId: w['work:padmin'], heldByUserId: w.padmin, heldAt: new Date(),
  } });
});

afterEach(() => { restore?.(); restore = null; });

afterAll(async () => {
  await db.worker.deleteMany({ where: { appId: { in: [w.app!, w.soloApp!] } } });
  await db.appMember.deleteMany({ where: { appId: { in: [w.app!, w.soloApp!] } } });
  await db.agentSubscription.deleteMany({ where: { userId: w.owner } });
  await db.memory.deleteMany({ where: { urn: { startsWith: tag } } });
  await db.appAgent.deleteMany({ where: { appId: w.app } });
  await db.app.deleteMany({ where: { id: { in: [w.app!, w.soloApp!] } } });
  await db.agent.deleteMany({ where: { urn: { startsWith: tag } } });
  await db.orgMember.deleteMany({ where: { organizationId: w.org } });
  await db.organization.deleteMany({ where: { id: w.org } });
  await db.user.deleteMany({ where: { handle: { startsWith: tag } } });
});

/** The rules' keys as data: what every record that fills the slot states. */
const KEYS = {
  definitionManagers: { kind: 'system-row', operation: ['write', 'read', 'record'], effect: 'widens' },
  strictOwnerHold: { kind: 'strict-owner-row', operation: ['read', 'write'], effect: 'narrows' },
  installedRow: { kind: 'installed-row', operation: ['read', 'write', 'delete', 'list'], effect: 'replaces' },
  appIdReach: { kind: 'any-row', operation: ['read', 'write', 'list', 'record'], effect: 'widens' },
  workingMemoryReach: { kind: 'app-row', operation: ['read', 'write', 'list', 'record'], effect: 'widens' },
  personOwnedAppIdMembers: { kind: 'app-row', operation: ['read', 'write'], effect: 'widens' },
  appIdMemberRecord: { kind: 'any-row', operation: ['record'], effect: 'widens' },
};
const MEMBERS = {
  definitionManagers: ['manages', 'managed', 'personOwnedDefinition'],
  strictOwnerHold: ['legacyRowHeld', 'ownerHolds', 'batch'],
  installedRow: ['audience', 'fencedAudience', 'readable', 'listable'],
  appIdReach: ['reach', 'participatingAppIds'],
  workingMemoryReach: ['reach'],
  personOwnedAppIdMembers: ['isMember', 'members'],
  appIdMemberRecord: ['memberApp'],
  writeAuthorityLocks: ['first', 'allFirst', 'anchors'],
};
/** The keys of the record's rules; the one fence (`writeAuthorityLocks`) is no rule and states none. */
const keysOf = (rules: MemoryAccessRules) => Object.fromEntries(Object.entries(rules).filter(([, rule]) => 'kind' in rule).map(([name, rule]) => {
  const { kind, operation, effect } = rule as { kind: string; operation: readonly string[]; effect: string };
  return [name, { kind, operation, effect }];
}));
const membersOf = (rules: MemoryAccessRules) => Object.fromEntries(Object.entries(rules).map(([name, rule]) =>
  [name, Object.entries(rule).filter(([, v]) => typeof v === 'function').map(([k]) => k)]));

describe('who fills the access rules', () => {
  it('`platform`, one module: a second is refused, so load order never decides who answers', () => {
    expect(coreNeeds.providers().memoryAccessRules).toEqual(['platform']);
    expect(() => coreNeeds.provide('memoryAccessRules', 'another', memoryOnlyAccessRules)).toThrow(NeedsSlotTakenError);
    expect(coreNeeds.providers().memoryAccessRules).toEqual(['platform']);
  });

  it('the test setup fills what the composition fills: the same record, which states every rule with its key', () => {
    const fromSetup = coreNeeds.use('memoryAccessRules');
    expect(fromSetup).toBe(platformAccessRules);
    expect(fromSetup()).toBe(platformMemoryAccessRules);
    restore = coreNeeds.clearForTests();
    provideCoreNeeds();
    expect(coreNeeds.use('memoryAccessRules')).toBe(platformAccessRules);
    expect(keysOf(platformMemoryAccessRules)).toEqual(KEYS);
    expect(membersOf(platformMemoryAccessRules)).toEqual(MEMBERS);
    expect(Object.keys(platformMemoryAccessRules.writeAuthorityLocks)).toEqual(MEMBERS.writeAuthorityLocks);
  });

  it('the memory-only record states the same rules with the same keys', () => {
    expect(memoryOnlyAccessRules()).toBe(MEMORY_ONLY_ACCESS_RULES);
    expect(keysOf(MEMORY_ONLY_ACCESS_RULES)).toEqual(KEYS);
    expect(membersOf(MEMORY_ONLY_ACCESS_RULES)).toEqual(MEMBERS);
    expect(Object.keys(MEMORY_ONLY_ACCESS_RULES.writeAuthorityLocks)).toEqual(MEMBERS.writeAuthorityLocks);
  });
});

describe('with nothing filling the slot', () => {
  it('does not start: the start check names the slot', () => {
    restore = coreNeeds.clearForTests();
    expect(unfilledRequiredNeeds()).toContain('core.memoryAccessRules');
    expect(() => assertRequiredNeedsFilled()).toThrow(NeedsUnfilledError);
  });

  it.each(GATE_CALLS)('refuses at %s', async (_where, call) => {
    restore = coreNeeds.clearForTests();
    await expect(call()).rejects.toThrow(expect.objectContaining({ name: 'NeedsUnfilledError', slots: ['core.memoryAccessRules'] }));
  });
});

describe('a process that did not load the composition', () => {
  it('is refused: the slot under its own name, a gate function by the first read it makes', async () => {
    restore = uncomposeNeedsForTests();
    expect(() => coreNeeds.use('memoryAccessRules')).toThrow(expect.objectContaining({ name: 'NeedsNotComposedError', slot: 'core.memoryAccessRules' }));
    for (const [, call] of GATE_CALLS) await expect(call()).rejects.toBeInstanceOf(NeedsNotComposedError);
  });
});

describe('the gate asks each rule with its own client, obeys the answer and passes a fault through', () => {
  /** `platform`'s record, recording the client each ask carried. */
  function spying(clients: unknown[]): MemoryAccessRules {
    const p = platformMemoryAccessRules;
    return {
      definitionManagers: {
        ...p.definitionManagers,
        manages: (ask) => { clients.push(ask.db); return p.definitionManagers.manages(ask); },
        managed: (ask) => { clients.push(ask.db); return p.definitionManagers.managed(ask); },
        personOwnedDefinition: (ask) => { clients.push(ask.db); return p.definitionManagers.personOwnedDefinition(ask); },
      },
      strictOwnerHold: {
        ...p.strictOwnerHold,
        legacyRowHeld: (ask) => { clients.push(ask.db); return p.strictOwnerHold.legacyRowHeld(ask); },
        ownerHolds: (ask) => { clients.push(ask.db); return p.strictOwnerHold.ownerHolds(ask); },
        batch: (ask) => { clients.push(ask.db); return p.strictOwnerHold.batch(ask); },
      },
      installedRow: {
        ...p.installedRow,
        audience: (ask) => { clients.push(ask.db); return p.installedRow.audience(ask); },
        fencedAudience: (ask) => { clients.push(ask.ctx.db); return p.installedRow.fencedAudience(ask); },
        readable: (ask) => { clients.push(ask.db); return p.installedRow.readable(ask); },
        listable: (ask) => { clients.push(ask.db); return p.installedRow.listable(ask); },
      },
      appIdReach: {
        ...p.appIdReach,
        reach: (ask) => { clients.push(ask.db); return p.appIdReach.reach(ask); },
        participatingAppIds: (ask) => { clients.push(ask.db); return p.appIdReach.participatingAppIds(ask); },
      },
      workingMemoryReach: {
        ...p.workingMemoryReach,
        reach: (ask) => { clients.push(ask.db); return p.workingMemoryReach.reach(ask); },
      },
      personOwnedAppIdMembers: {
        ...p.personOwnedAppIdMembers,
        isMember: (ask) => { clients.push(ask.db); return p.personOwnedAppIdMembers.isMember(ask); },
        members: (ask) => { clients.push(ask.db); return p.personOwnedAppIdMembers.members(ask); },
      },
      appIdMemberRecord: {
        ...p.appIdMemberRecord,
        memberApp: (ask) => { clients.push(ask.db); return p.appIdMemberRecord.memberApp(ask); },
      },
      writeAuthorityLocks: {
        first: (ask) => { clients.push(ask.tx); return p.writeAuthorityLocks.first(ask); },
        allFirst: (ask) => { clients.push(ask.tx); return p.writeAuthorityLocks.allFirst(ask); },
        anchors: (ask) => { clients.push(ask.db); return p.writeAuthorityLocks.anchors(ask); },
      },
    };
  }
  const swap = (rules: MemoryAccessRules) => {
    const was = coreNeeds.use('memoryAccessRules');
    coreNeeds.provide('memoryAccessRules', 'platform', () => rules);
    restore = () => coreNeeds.provide('memoryAccessRules', 'platform', was);
  };

  it('inside a transaction every rule is asked with the transaction client, never another', async () => {
    const clients: unknown[] = [];
    swap(spying(clients));
    const rollback = new Error('rollback');
    let txClient: unknown;
    await expect(db.$transaction(async (tx) => {
      txClient = tx;
      const c = tx as unknown as typeof db;
      // Each call below must reach at least one rule (a call that asks none would prove nothing about its client). A thunk,
      // so an ask made synchronously when the call starts is counted after the snapshot.
      let n = 0;
      const asks = async <T>(call: () => Promise<T>): Promise<T> => {
        const before = clients.length;
        n++;
        const value = await call();
        expect(clients.length, `call ${n} asked no rule`).toBeGreaterThan(before);
        return value;
      };
      expect(await asks(() => canWriteToMemory(c, admin(), w['sys:org']!))).toBe(true);
      expect(await asks(() => canWriteToMemory(c, padmin(), w['sys:solo']!))).toBe(true);
      await asks(() => requireMemoryWriteAccess(withoutRequestCaches(ctxOf(admin()), tx), w['sys:org']!));
      await asks(() => requireMemoryWriteAccess(withoutRequestCaches(ctxOf(padmin()), tx), w['sys:solo']!));
      expect(await asks(() => getOrgReadableMemoryIds(c, w.admin!, w['sys:org']!))).toEqual([w['sys:org']]);
      expect(await asks(() => canWriteToMemory(c, run, w.legacy!))).toBe(true);
      expect(await asks(() => canReadMemory(c, run, w['in-app']!))).toBe(true);
      expect([...await asks(() => filterReadableMemoryIds(c, run, [w.legacy!, w['in-app']!]))].sort()).toEqual([w.legacy!, w['in-app']!].sort());
      expect(await asks(() => canReadMemory(c, participant(), w.install!))).toBe(true);
      expect((await asks(() => getMemoryAccess(c, participant()))).get(w.install!)).toBe('READ_ONLY');
      expect(await asks(() => getAccessibleMemoryIds(withoutRequestCaches(ctxOf(participant()), tx), w.install!))).toEqual([w.install]);
      await asks(() => requireMemoryWriteAccess(withoutRequestCaches(ctxOf(admin()), tx), w.install!));
      const installed = await c.memory.findUniqueOrThrow({ where: { id: w.install! } });
      await asks(() => requireMemoryDeleteAccess(withoutRequestCaches(ctxOf(admin()), tx), installed));
      expect(await asks(() => listed(withoutRequestCaches(ctxOf(admin()), tx)))).toContain(w.install);
      expect(await asks(() => concealWriteBeyondRead(withoutRequestCaches(ctxOf(participant()), tx), written()))).not.toHaveProperty(INSTALL_CONCEALED);
      // The App rules (S4), each at a place it is asked; the person-owned App's team space with the write's hold.
      expect((await asks(() => getMemoryAccess(c, appKey()))).get(w.team!)).toBeDefined();
      expect(await asks(() => getAccessibleMemoryIds(withoutRequestCaches(ctxOf(member()), tx), w.team!))).toEqual([w.team]);
      expect(await asks(() => canWriteToMemory(c, participant(), w.team!))).toBe(true);
      expect(await asks(() => explainWriteRefusal(c, participant(), w.install!))).toContain('You participate');
      expect(await asks(() => canWriteToMemory(c, member(), w['team:solo']!))).toBe(true);
      expect(await asks(() => canReadMemory(c, member(), w['team:solo']!))).toBe(true);
      expect(await asks(() => canWriteToMemory(c, member(), w['work:solo']!))).toBe(true);
      expect(await asks(() => canWriteToMemory(c, participant(), w['work:org']!))).toBe(true);
      expect(await asks(() => canReadMemory(c, member(), w['work:solo']!))).toBe(true);
      expect([...await asks(() => filterReadableMemoryIds(c, member(), [w['work:solo']!]))]).toEqual([w['work:solo']]);
      expect(await asks(() => getAccessibleMemoryIds(withoutRequestCaches(ctxOf(padmin()), tx), w['work:padmin']!))).toEqual([w['work:padmin']]);
      const kApp = await c.memory.findUniqueOrThrow({ where: { id: w['k:app']! } });
      expect(await asks(() => canReadMemoryRecord(withoutRequestCaches(ctxOf(member()), tx), kApp))).toBe(true);
      throw rollback;
    }, { timeout: 60_000 })).rejects.toBe(rollback);
    expect(clients.every((c) => c === txClient)).toBe(true);
  });

  it('the fence is asked with the transaction it locks in, as that transaction\'s first statements', async () => {
    const clients: unknown[] = [];
    swap(spying(clients));
    let txClient: unknown;
    const rollback = new Error('rollback');
    await expect(db.$transaction(async (tx) => {
      txClient = tx;
      await deleteMemoryInTx(tx, ctxOf(admin()), w.install!, async () => { throw rollback; });
    }, { timeout: 60_000 })).rejects.toBe(rollback);
    expect(clients).toEqual([txClient]);
  });

  it('a batch read asks the strict owner\'s hold once for the batch and never row by row; a point read asks the point forms', async () => {
    const asked: string[] = [];
    const p = platformMemoryAccessRules.strictOwnerHold;
    swap({
      ...platformMemoryAccessRules,
      strictOwnerHold: {
        ...p,
        legacyRowHeld: (ask) => { asked.push('legacyRowHeld'); return p.legacyRowHeld(ask); },
        ownerHolds: (ask) => { asked.push('ownerHolds'); return p.ownerHolds(ask); },
        batch: (ask) => { asked.push('batch'); return p.batch(ask); },
      },
    });
    expect([...await filterReadableMemoryIds(db, run, [w.legacy!, w['in-app']!])].sort()).toEqual([w.legacy!, w['in-app']!].sort());
    expect(asked).toEqual(['batch']);
    asked.length = 0;
    expect(await canReadMemory(db, run, w.legacy!)).toBe(true);
    expect(asked).toEqual(['legacyRowHeld', 'ownerHolds']);
  });

  it('a no from a widening rule and a no from a narrowing rule are obeyed at the place asked', async () => {
    swap(MEMORY_ONLY_ACCESS_RULES);
    expect(await canWriteToMemory(db, admin(), w['sys:org']!)).toBe(false);
    expect(await canWriteToMemory(db, padmin(), w['sys:solo']!)).toBe(false);
    expect(await allowed(requireMemoryWriteAccess(ctxOf(admin()), w['sys:org']!))).toBe(false);
    expect(await allowed(requireMemoryWriteAccess(ctxOf(padmin()), w['sys:solo']!))).toBe(false);
    expect(await getOrgReadableMemoryIds(db, w.admin!, w['sys:org']!)).toEqual([]);
    for (const id of [w.legacy!, w['in-app']!]) {
      expect([await canWriteToMemory(db, run, id), await canReadMemory(db, run, id)]).toEqual([false, false]);
    }
    expect((await filterReadableMemoryIds(db, run, [w.legacy!, w['in-app']!])).size).toBe(0);
    // The narrowing rule refuses the legacy row's install for the owner themself too; the owner's own App row is not asked.
    expect(await canReadMemory(db, selected(), w.legacy!)).toBe(false);
    expect(await canReadMemory(db, selected(), w['in-app']!)).toBe(true);
  });

  it('a no from the rule that replaces is the gate\'s answer at each place it is asked; a yes is too', async () => {
    const yes = async () => [
      await canReadMemory(db, participant(), w.install!),
      (await getMemoryAccess(db, participant())).get(w.install!) ?? null,
      (await getAccessibleMemoryIds(ctxOf(participant()), w.install!)).includes(w.install!),
      await allowed(requireMemoryWriteAccess(ctxOf(admin(), preflight), w.install!)),
      await allowed(requireMemoryWriteAccess(ctxOf(adminInApp(), preflight), w.install!)),
      await allowed(requireMemoryDeleteAccess(ctxOf(admin()), await installRow())),
      (await listed(ctxOf(admin()))).includes(w.install!),
      INSTALL_CONCEALED in await concealWriteBeyondRead(ctxOf(participant()), written()),
    ];
    expect(await yes()).toEqual([true, 'READ_ONLY', true, true, true, true, true, false]);
    swap(MEMORY_ONLY_ACCESS_RULES);
    expect(await yes()).toEqual([false, null, false, false, false, false, false, true]);
  });

  it('each member is obeyed at its own place: only that member says no', async () => {
    const p = platformMemoryAccessRules;
    const none = { read: false, write: false, delete: false };
    const only = (installedRow: Partial<MemoryAccessRules['installedRow']>) => swap({ ...p, installedRow: { ...p.installedRow, ...installedRow } });
    only({ audience: async () => none });
    expect(await canReadMemory(db, participant(), w.install!)).toBe(false);
    expect(INSTALL_CONCEALED in await concealWriteBeyondRead(ctxOf(participant()), written())).toBe(true);
    expect((await getMemoryAccess(db, participant())).get(w.install!)).toBe('READ_ONLY');
    restore!();
    only({ readable: async () => [] });
    expect((await getMemoryAccess(db, participant())).get(w.install!)).toBeUndefined();
    expect(await getAccessibleMemoryIds(ctxOf(participant()), w.install!)).toEqual([]);
    expect(await canReadMemory(db, participant(), w.install!)).toBe(true);
    restore!();
    only({ fencedAudience: async () => ({ read: true, write: false, delete: true }) });
    expect(await allowed(requireMemoryWriteAccess(ctxOf(admin(), preflight), w.install!))).toBe(false);
    expect(await allowed(requireMemoryWriteAccess(ctxOf(adminInApp(), preflight), w.install!))).toBe(false);
    expect(await allowed(requireMemoryDeleteAccess(ctxOf(admin()), await installRow()))).toBe(true);
    restore!();
    only({ fencedAudience: async () => ({ read: true, write: true, delete: false }) });
    expect(await allowed(requireMemoryDeleteAccess(ctxOf(admin()), await installRow()))).toBe(false);
    expect(await allowed(requireMemoryWriteAccess(ctxOf(admin(), preflight), w.install!))).toBe(true);
    restore!();
    only({ listable: async () => [] });
    expect(await listed(ctxOf(admin()))).not.toContain(w.install);
    expect(await getAccessibleMemoryIds(ctxOf(admin()), w.install!)).toEqual([w.install]);
  });

  it('each App rule (S4) widens at its own place: a no from that member alone takes away only what it admitted', async () => {
    const p = platformMemoryAccessRules;
    const only = (rules: Partial<MemoryAccessRules>) => swap({ ...p, ...rules });
    const team = () => fullRow('team');
    const kApp = () => fullRow('k:app');
    // As platform answers.
    expect((await getMemoryAccess(db, appKey())).has(w.team!)).toBe(true);
    expect(await getAccessibleMemoryIds(ctxOf(member()), w.team!)).toEqual([w.team]);
    expect(await canWriteToMemory(db, participant(), w.team!)).toBe(true);
    expect(await explainWriteRefusal(db, participant(), w.install!)).toContain('You participate');
    expect([await canWriteToMemory(db, member(), w['team:solo']!), await canReadMemory(db, member(), w['team:solo']!)]).toEqual([true, true]);
    expect((await getMemoryAccess(db, member())).get(w['team:solo']!)).toBe('READ_WRITE');
    expect([await canWriteToMemory(db, member(), w['work:solo']!), await canReadMemory(db, member(), w['work:solo']!)]).toEqual([true, true]);
    expect([...await filterReadableMemoryIds(db, member(), [w['work:solo']!])]).toEqual([w['work:solo']]);
    expect(await canWriteToMemory(db, participant(), w['work:org']!)).toBe(true);
    expect(await getAccessibleMemoryIds(ctxOf(padmin()), w['work:padmin']!)).toEqual([w['work:padmin']]);
    expect([await canReadMemoryRecord(ctxOf(member()), await team()), await canReadMemoryRecord(ctxOf(member()), await kApp())]).toEqual([true, true]);
    expect(await canReadMemory(db, member(), w['k:app']!)).toBe(false);

    // appIdReach.reach answers nothing: the App-derived reach is gone from the map, the GraphQL set and the team space's
    // record (an app row's record is the set's); the knowledge's record is still opened by the member row, and the
    // participant still writes the team space.
    only({ appIdReach: { ...p.appIdReach, reach: async () => new Map() } });
    expect((await getMemoryAccess(db, appKey())).has(w.team!)).toBe(false);
    expect(await getAccessibleMemoryIds(ctxOf(member()), w.team!)).toEqual([]);
    expect([await canReadMemoryRecord(ctxOf(member()), await team()), await canReadMemoryRecord(ctxOf(member()), await kApp())]).toEqual([false, true]);
    expect(await canWriteToMemory(db, participant(), w.team!)).toBe(true);
    restore!();
    // appIdMemberRecord answers no member row: the knowledge's record goes; the team space's stays (the set's).
    only({ appIdMemberRecord: { ...p.appIdMemberRecord, memberApp: async () => null } });
    expect([await canReadMemoryRecord(ctxOf(member()), await team()), await canReadMemoryRecord(ctxOf(member()), await kApp())]).toEqual([true, false]);
    restore!();
    // appIdReach.participatingAppIds answers none: the participant's write of the team space and the hint go; the reach stays.
    only({ appIdReach: { ...p.appIdReach, participatingAppIds: async () => [] } });
    expect(await canWriteToMemory(db, participant(), w.team!)).toBe(false);
    expect(await explainWriteRefusal(db, participant(), w.install!)).not.toContain('You participate');
    expect((await getMemoryAccess(db, appKey())).has(w.team!)).toBe(true);
    expect((await getMemoryAccess(db, member())).get(w['team:solo']!)).not.toBe('READ_WRITE');
    restore!();
    // personOwnedAppIdMembers.isMember answers no: the point read and write of the person-owned team space go; the map stays.
    only({ personOwnedAppIdMembers: { ...p.personOwnedAppIdMembers, isMember: async () => false } });
    expect([await canWriteToMemory(db, member(), w['team:solo']!), await canReadMemory(db, member(), w['team:solo']!)]).toEqual([false, false]);
    expect((await getMemoryAccess(db, member())).get(w['team:solo']!)).toBe('READ_WRITE');
    restore!();
    // personOwnedAppIdMembers.members answers none: the map's write of it goes; the point forms stay.
    only({ personOwnedAppIdMembers: { ...p.personOwnedAppIdMembers, members: async () => new Set() } });
    expect((await getMemoryAccess(db, member())).get(w['team:solo']!)).not.toBe('READ_WRITE');
    expect([await canWriteToMemory(db, member(), w['team:solo']!), await canReadMemory(db, member(), w['team:solo']!)]).toEqual([true, true]);
    restore!();
    // workingMemoryReach answers none: every working-memory admission goes, and nothing else.
    only({ workingMemoryReach: { ...p.workingMemoryReach, reach: async () => [] } });
    expect([await canWriteToMemory(db, member(), w['work:solo']!), await canReadMemory(db, member(), w['work:solo']!)]).toEqual([false, false]);
    expect((await filterReadableMemoryIds(db, member(), [w['work:solo']!])).size).toBe(0);
    expect(await canWriteToMemory(db, participant(), w['work:org']!)).toBe(false);
    expect(await getAccessibleMemoryIds(ctxOf(padmin()), w['work:padmin']!)).toEqual([]);
    expect((await getMemoryAccess(db, member())).has(w['work:solo']!)).toBe(false);
    expect([await canWriteToMemory(db, member(), w['team:solo']!), await canWriteToMemory(db, participant(), w.team!)]).toEqual([true, true]);
  });

  it('what a rule throws reaches the gate\'s caller unchanged', async () => {
    const fault = new Error('rule fault');
    const fail = () => Promise.reject(fault);
    swap({
      definitionManagers: { ...platformMemoryAccessRules.definitionManagers, manages: fail, managed: fail, personOwnedDefinition: fail },
      strictOwnerHold: { ...platformMemoryAccessRules.strictOwnerHold, legacyRowHeld: fail, ownerHolds: fail, batch: fail },
      installedRow: { ...platformMemoryAccessRules.installedRow, audience: fail, fencedAudience: fail, readable: fail, listable: fail },
      appIdReach: { ...platformMemoryAccessRules.appIdReach, reach: fail, participatingAppIds: fail },
      workingMemoryReach: { ...platformMemoryAccessRules.workingMemoryReach, reach: fail },
      personOwnedAppIdMembers: { ...platformMemoryAccessRules.personOwnedAppIdMembers, isMember: fail, members: fail },
      appIdMemberRecord: { ...platformMemoryAccessRules.appIdMemberRecord, memberApp: fail },
      writeAuthorityLocks: { first: fail, allFirst: fail, anchors: fail },
    });
    for (const [, call] of GATE_CALLS) await expect(call()).rejects.toBe(fault);
  });
});

describe('the memory-only record', () => {
  it('answers as it states: no definition is managed, and no strict owner\'s row is held', async () => {
    const r = MEMORY_ONLY_ACCESS_RULES;
    expect(await r.definitionManagers.manages({ db, caller: padmin(), memoryId: w['sys:solo']! })).toBe(false);
    expect(await r.definitionManagers.managed({ db, userId: w.admin! })).toEqual([]);
    expect(await r.definitionManagers.personOwnedDefinition({ db, memoryId: w['sys:solo']! })).toBe(false);
    expect(await r.strictOwnerHold.legacyRowHeld({ db, callAppId: w.app!, userMemoryOfAgentId: w.agent! })).toBe(false);
    expect(await r.strictOwnerHold.ownerHolds({ db, userId: w.owner!, userMemoryOfAgentId: w.agent! })).toBe(false);
    const batch = await r.strictOwnerHold.batch({ db, appId: w.app!, userId: w.owner!, rows: [] });
    expect([batch.legacyRowHeld(w.agent!), batch.ownerHolds(w.agent!)]).toEqual([false, false]);
  });

  it('answers that no App gives anything: no reach, no participation, no working memory, no member', async () => {
    const r = MEMORY_ONLY_ACCESS_RULES;
    for (const caller of [padmin(), admin(), participant(), member(), run]) {
      expect(await r.appIdReach.reach({ db, caller })).toEqual(new Map());
      expect(await r.appIdReach.participatingAppIds({ db, caller })).toEqual([]);
      expect(await r.workingMemoryReach.reach({ db, caller })).toEqual([]);
      const rows = await db.memory.findMany({ where: { id: { in: [w.team!, w['team:solo']!, w['work:solo']!] } },
        select: { id: true, class: true, appId: true, ownerUserId: true, userMemoryOfAgentId: true } });
      expect(await r.personOwnedAppIdMembers.members({ db, caller, rows })).toEqual(new Set());
      for (const row of rows) for (const hold of [undefined, true]) expect(await r.personOwnedAppIdMembers.isMember({ db, caller, row, hold })).toBe(false);
    }
    expect(await r.appIdMemberRecord.memberApp({ db, userId: w.member!, appId: w.app! })).toBeNull();
    // None reads: a client that throws on every use is never touched.
    const untouchable = new Proxy({}, { get: () => { throw new Error('touched'); } }) as never;
    await r.appIdReach.reach({ db: untouchable, caller: member() });
    await r.appIdMemberRecord.memberApp({ db: untouchable, userId: w.member!, appId: w.app! });
  });

  it('answers that nobody reads, writes or deletes an installed row, a platform administrator included, and takes no lock', async () => {
    const r = MEMORY_ONLY_ACCESS_RULES;
    const row = await installRow();
    const none = { read: false, write: false, delete: false };
    for (const caller of [padmin(), admin(), participant()]) {
      expect(await r.installedRow.audience({ db, caller, row })).toEqual(none);
      expect(await r.installedRow.fencedAudience({ ctx: ctxOf(caller, preflight), row })).toEqual(none);
      expect(await r.installedRow.readable({ db, caller })).toEqual([]);
      expect(await r.installedRow.listable({ db, caller })).toEqual([]);
    }
    expect(await r.writeAuthorityLocks.anchors({ db, caller: admin(), memoryId: w.install! })).toEqual([]);
    // Neither form takes a lock or reads: a transaction whose client throws on every use is never touched.
    const untouchable = new Proxy({}, { get: () => { throw new Error('touched'); } }) as never;
    await r.writeAuthorityLocks.first({ tx: untouchable, ctx: ctxOf(admin()), memoryId: w.install! });
    await r.writeAuthorityLocks.allFirst({ tx: untouchable, ctx: ctxOf(admin()), memoryIds: [w.install!] });
  });
});
