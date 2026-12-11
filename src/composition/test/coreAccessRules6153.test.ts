/**
 * #6153: `core`'s register of memory access rules (`src/modules/core/needs.ts`, "Who may read or write a memory"), with
 * the filler a server has (`platform`'s record, `src/composition/hooks.ts`), with none, and with the record a server
 * composed without `platform` would provide (`src/composition/memoryOnlyAccessRules.ts`).
 *
 * Holds: `platform` fills the slot, in production and in the test setup with the same record; every rule is present
 * with its declared kind, operations and effect; the slot is required, so a composition that fills nothing does not
 * start and every gate function that reaches a rule throws; a process that never loaded the composition is refused;
 * the gate asks each rule with the client it holds (a transaction's, inside one), obeys its answer, and lets what it
 * throws reach the caller unchanged; and the memory-only record answers as it states.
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
import { canReadMemory, canWriteToMemory, filterReadableMemoryIds } from '../../modules/core/mcp/access-control.js';
import {
  getAccessibleMemoryIds, requireMemoryWriteAccess, withoutRequestCaches, type Context,
} from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { getOrgReadableMemoryIds } from '../../modules/core/lib/auth/orgReadableMemory.js';
import { platformAccessRules, platformMemoryAccessRules } from '../../modules/platform/lib/auth/memoryAccessRules.js';
import { MEMORY_ONLY_ACCESS_RULES, memoryOnlyAccessRules } from '../memoryOnlyAccessRules.js';
import { provideCoreNeeds } from '../hooks.js';

const tag = `coreaccess6153-${generateId().slice(-8).toLowerCase()}`;
const w: Record<string, string> = {};
let restore: (() => void) | null = null;
let run: AuthContext;

const userAuth = (id: string, roles: string[] = ['READER']) => ({ userId: id, roles, clientId: `user:${id}` }) as AuthContext;
const ctxOf = (auth: AuthContext) => ({ db, ...auth }) as unknown as Context;
const admin = () => userAuth(w.admin!);
const padmin = () => userAuth(w.padmin!, ['ADMIN']);
const selected = () => ({ ...userAuth(w.owner!), apiKeyId: generateId(), appId: w.app! }) as AuthContext;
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
];

beforeAll(async () => {
  const org = await db.organization.create({ data: { id: generateId(), name: `${tag}-o`, urn: `${tag}-o` } });
  w.org = org.id;
  for (const name of ['owner', 'admin', 'padmin', 'solo']) {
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
  run = runAuthContext({ id: generateId(), appId: w.app, userId: w.owner!, organizationId: org.id });
});

afterEach(() => { restore?.(); restore = null; });

afterAll(async () => {
  await db.agentSubscription.deleteMany({ where: { userId: w.owner } });
  await db.memory.deleteMany({ where: { urn: { startsWith: tag } } });
  await db.appAgent.deleteMany({ where: { appId: w.app } });
  await db.app.deleteMany({ where: { id: w.app } });
  await db.agent.deleteMany({ where: { urn: { startsWith: tag } } });
  await db.orgMember.deleteMany({ where: { organizationId: w.org } });
  await db.organization.deleteMany({ where: { id: w.org } });
  await db.user.deleteMany({ where: { handle: { startsWith: tag } } });
});

/** The rules' keys as data: what every record that fills the slot states. */
const KEYS = {
  definitionManagers: { kind: 'system-row', operation: ['write', 'read', 'record'], effect: 'widens' },
  strictOwnerHold: { kind: 'strict-owner-row', operation: ['read', 'write'], effect: 'narrows' },
};
const MEMBERS = {
  definitionManagers: ['manages', 'managed', 'personOwnedDefinition'],
  strictOwnerHold: ['legacyRowHeld', 'ownerHolds', 'batch'],
};
const keysOf = (rules: MemoryAccessRules) => Object.fromEntries(Object.entries(rules).map(([name, rule]) => {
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
  });

  it('the memory-only record states the same rules with the same keys', () => {
    expect(memoryOnlyAccessRules()).toBe(MEMORY_ONLY_ACCESS_RULES);
    expect(keysOf(MEMORY_ONLY_ACCESS_RULES)).toEqual(KEYS);
    expect(membersOf(MEMORY_ONLY_ACCESS_RULES)).toEqual(MEMBERS);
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
      expect(await canWriteToMemory(c, admin(), w['sys:org']!)).toBe(true);
      expect(await canWriteToMemory(c, padmin(), w['sys:solo']!)).toBe(true);
      await requireMemoryWriteAccess(withoutRequestCaches(ctxOf(admin()), tx), w['sys:org']!);
      await requireMemoryWriteAccess(withoutRequestCaches(ctxOf(padmin()), tx), w['sys:solo']!);
      expect(await getOrgReadableMemoryIds(c, w.admin!, w['sys:org']!)).toEqual([w['sys:org']]);
      expect(await canWriteToMemory(c, run, w.legacy!)).toBe(true);
      expect(await canReadMemory(c, run, w['in-app']!)).toBe(true);
      expect([...await filterReadableMemoryIds(c, run, [w.legacy!, w['in-app']!])].sort()).toEqual([w.legacy!, w['in-app']!].sort());
      throw rollback;
    }, { timeout: 60_000 })).rejects.toBe(rollback);
    expect(clients.length).toBeGreaterThanOrEqual(10);
    expect(clients.every((c) => c === txClient)).toBe(true);
  });

  it('a batch read asks the strict owner\'s hold once for the batch and never row by row; a point read asks the point forms', async () => {
    const asked: string[] = [];
    const p = platformMemoryAccessRules.strictOwnerHold;
    swap({
      definitionManagers: platformMemoryAccessRules.definitionManagers,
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

  it('what a rule throws reaches the gate\'s caller unchanged', async () => {
    const fault = new Error('rule fault');
    const fail = () => Promise.reject(fault);
    swap({
      definitionManagers: { ...platformMemoryAccessRules.definitionManagers, manages: fail, managed: fail, personOwnedDefinition: fail },
      strictOwnerHold: { ...platformMemoryAccessRules.strictOwnerHold, legacyRowHeld: fail, ownerHolds: fail, batch: fail },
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
});
