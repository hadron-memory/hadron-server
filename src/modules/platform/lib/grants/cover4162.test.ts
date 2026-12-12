/**
 * #4162 (cor:acl:140:10, :02, :03, :06; cor:agt:040:11; gate deltas 1-6): ONE shared check for which grant covers an act, and ONE
 * shared spend. Every ruled per-action behaviour is a PARAMETER of the check, never a universal, so each is pinned here: a naive
 * consolidation (reach always `workersReachedByGrant`, a list covering for every parameter, no count rule) turns the marked pins red.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { Prisma } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { DB_NOW, dropTestActions, insertGrant, insertGrantUnguarded, raw } from './grantFixtures3668.js';
import { seedTriggerWorld, triggerGrant, useCount, useEvents, type TriggerWorld } from './triggerGrantFixtures3483.js';
import { PLATFORM_ACTIONS, upsertPlatformActions, type ActionDefinition } from './actions.js';
import { coverSql, coverableAction, findCoveringGrants, spendGrant, valueCovers, type CoverableAction } from './cover.js';

let w: TriggerWorld;
beforeEach(async () => { await cleanDb(db); w = await seedTriggerWorld(); });
afterAll(async () => { await cleanDb(db); await dropTestActions(); });

const EDIT = 'bootprompt.source.edit';
const BATCH = 'bootprompt.compile.approve';
const SCHEDULE = 'schedule.create';
const synthetic = (name: string, type: string, over: Partial<ActionDefinition> = {}): ActionDefinition => ({
  name, source: 'PLATFORM', parameters: [{ name: 'target', type, refusesWildcard: true }], tool: null, enforcement: 'RECORDED_ONLY',
  issuerRule: 'APP_SCHEDULE_ADMIN', // #3730: a real closed-set key (the value is irrelevant to cover logic)
  summaryTemplate: 'Do it to {target} in {app}', ...over,
});
const cover = (action: CoverableAction, param: string, id: string, over: Record<string, unknown> = {}) => findCoveringGrants(db, {
  appId: w.appId, action, workerId: w.workerId, roleAgentId: w.agentId, values: { [param]: id }, order: 'ACTIVATED', ...over,
} as never);
const ids = async (action: CoverableAction, param: string, id: string) => (await cover(action, param, id)).map((g) => g.id);
const held = (kind: 'worker' | 'agent') => ({ kind, id: kind === 'worker' ? w.workerId : w.agentId });
const grantOf = (action: string, param: string, value: unknown, over: Record<string, unknown> = {}, holder = held('worker')) =>
  triggerGrant(w, { holder, action, over: { action_values: { [param]: value }, ...over } });

describe('the declarations are the actions\' own (code-only, never stored or served)', () => {
  it('reach and the list flag are declared per seeded action', () => {
    expect(coverableAction(SCHEDULE)).toMatchObject({ reach: 'WORKER_OR_ROLE_AGENT', listParameters: ['entryNode'] });
    expect(coverableAction('webhook.create')).toMatchObject({ reach: 'WORKER_OR_ROLE_AGENT', listParameters: ['entryNode'] });
    expect(coverableAction(EDIT)).toMatchObject({ reach: 'WORKER', maxUses: 1 });
    expect(coverableAction(EDIT).listParameters ?? []).toEqual([]);
    expect(coverableAction(BATCH)).toMatchObject({ reach: 'WORKER', listParameters: ['compiledNode'] });
    expect(coverableAction(BATCH).maxUses).toBeUndefined();
  });
  it('the stored parameter shape is unchanged: name, type, refusesWildcard only', async () => {
    const rows = await db.$queryRawUnsafe<Array<{ name: string; parameters: unknown }>>(`SELECT name, parameters FROM actions WHERE name IN ('${EDIT}', '${BATCH}', '${SCHEDULE}')`);
    expect(rows).toHaveLength(3);
    for (const r of rows) for (const p of r.parameters as Array<Record<string, unknown>>) expect(Object.keys(p).sort()).toEqual(['name', 'refusesWildcard', 'type']);
  });
});

describe('valueCovers: cover by the parameter\'s declared type (cor:acl:140:10)', () => {
  const edit = coverableAction(EDIT); const batch = coverableAction(BATCH); const sched = coverableAction(SCHEDULE);
  it('a single id covers exactly that id', () => {
    expect(valueCovers(edit, 'sourceNode', 'a', 'a')).toBe(true);
    expect(valueCovers(edit, 'sourceNode', 'a', 'b')).toBe(false);
  });
  it('[naive-red] a list covers only where the PARAMETER declares it: the edit parameter refuses one, the batch and entry parameters take one', () => {
    expect(valueCovers(edit, 'sourceNode', ['a', 'b'], 'a')).toBe(false);
    expect(valueCovers(batch, 'compiledNode', ['a', 'b'], 'a')).toBe(true);
    expect(valueCovers(batch, 'compiledNode', ['a', 'b'], 'c')).toBe(false);
    expect(valueCovers(sched, 'entryNode', ['a', 'b'], 'b')).toBe(true);
  });
  it('a wildcard covers nothing where the action refuses one', () => {
    for (const [a, p] of [[edit, 'sourceNode'], [batch, 'compiledNode'], [sched, 'entryNode']] as const) expect(valueCovers(a, p, '*', 'a')).toBe(false);
  });
  it('a wildcard covers where the action accepts one', () => {
    const open: CoverableAction = { name: 'x', parameters: [{ name: 't', type: 'node-ref', refusesWildcard: false }] };
    expect(valueCovers(open, 't', '*', 'anything')).toBe(true);
    expect(valueCovers(open, 't', 'a', 'b')).toBe(false);
  });
  it('[naive-red] an unknown type covers nothing, even an equal id', () => {
    const weird: CoverableAction = { name: 'x', parameters: [{ name: 't', type: 'weird-ref', refusesWildcard: true }] };
    expect(valueCovers(weird, 't', 'a', 'a')).toBe(false);
  });
  it('[naive-red] secret actions refuse a list and a wildcard in every parameter (cor:acl:140:02, decided at S0)', () => {
    const secret: CoverableAction = { name: 'secret.reveal', parameters: [{ name: 'secret', type: 'secret-ref', refusesWildcard: true }], reach: 'NO_WORKER' };
    expect(valueCovers(secret, 'secret', 's1', 's1')).toBe(true);
    expect(valueCovers(secret, 'secret', ['s1', 's2'], 's1')).toBe(false);
    expect(valueCovers(secret, 'secret', '*', 's1')).toBe(false);
  });
  it('a value that is not a string or a list of strings covers nothing', () => {
    for (const bad of [null, 1, true, {}, [1], [null]]) expect(valueCovers(batch, 'compiledNode', bad, 'a'), JSON.stringify(bad)).toBe(false);
  });
});

describe('coverSql agrees with valueCovers on every stored shape (one definition, two spellings)', () => {
  const shapes: Array<[string, unknown]> = [
    ['one id', 'a'], ['other id', 'b'], ['list with it', ['a', 'z']], ['list without', ['z']], ['empty list', []], ['wildcard', '*'], ['number', 1], ['null', null], ['object', { a: 1 }],
  ];
  for (const name of [EDIT, BATCH, SCHEDULE]) {
    it(`${name}: the fragment and the function agree on every shape`, async () => {
      const action = coverableAction(name); const param = action.parameters[0]!.name;
      const byGrant = new Map<string, boolean>();
      for (const [label, v] of shapes) {
        const g = await insertGrantUnguarded(w, { user_id: null, worker_id: w.workerId, action: name, action_values: { [param]: v as never } as never, max_uses: null,
          activated_at: raw(DB_NOW), verification_kind: 'passkey', verified_by: w.userId, issuer_user_id: w.userId });
        byGrant.set(g, valueCovers(action, param, v, 'a'));
        void label;
      }
      const rows = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT g.id FROM grants g WHERE g.action = ${name} AND ${coverSql(action, 'g', { [param]: 'a' })}`);
      const got = new Set(rows.map((r) => r.id));
      for (const [id, expected] of byGrant) expect(got.has(id), `${name} ${id}`).toBe(expected);
    });
  }
});

describe('coverSql agrees with valueCovers for accepted wildcards, secret-ref, unknown types and several parameters (BLIND P3, Cloe)', () => {
  const p = (name: string, type: string, refusesWildcard = true) => ({ name, type, refusesWildcard });
  const CASES: Array<{ def: ActionDefinition; values: Record<string, string> }> = [
    { def: { ...synthetic('test.s1a.open', 'node-ref'), parameters: [p('target', 'node-ref', false)], listParameters: ['target'] }, values: { target: 'a' } },
    { def: { ...synthetic('test.s1a.secret', 'secret-ref'), reach: 'NO_WORKER' }, values: { target: 'a' } },
    { def: synthetic('test.s1a.weird', 'weird-ref'), values: { target: 'a' } },
    { def: { ...synthetic('test.s1a.two', 'node-ref'), parameters: [p('one', 'node-ref'), p('two', 'node-ref', false)], listParameters: ['two'], summaryTemplate: '{one} and {two} in {app}' }, values: { one: 'a', two: 'b' } },
  ];
  const stored: unknown[] = ['a', 'b', '*', ['a'], ['b'], ['a', 'b'], [], 1, null, { a: 1 }];
  for (const c of CASES) {
    it(`${c.def.name}: every stored shape gets the same verdict from the fragment and the function`, async () => {
      await upsertPlatformActions(db, [c.def]);
      const params = c.def.parameters;
      const verdict = new Map<string, boolean>();
      const shapes = params.length === 1 ? stored.map((v) => ({ [params[0]!.name]: v })) : stored.flatMap((x) => stored.map((y) => ({ [params[0]!.name]: x, [params[1]!.name]: y })));
      for (const values of shapes) {
        const g = await insertGrantUnguarded(w, { user_id: null, worker_id: w.workerId, action: c.def.name, action_values: values as never, max_uses: null,
          activated_at: raw(DB_NOW), verification_kind: 'passkey', verified_by: w.userId, issuer_user_id: w.userId });
        verdict.set(g, params.every((q) => valueCovers(c.def as CoverableAction, q.name, (values as Record<string, unknown>)[q.name], c.values[q.name]!)));
      }
      const rows = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT g.id FROM grants g WHERE g.action = ${c.def.name} AND ${coverSql(c.def as CoverableAction, 'g', c.values)}`);
      const got = new Set(rows.map((r) => r.id));
      for (const [id, expected] of verdict) expect(got.has(id), `${c.def.name} ${id}`).toBe(expected);
    });
  }
  it('a MISSING parameter value covers nothing (the SQL is FALSE), and an unlisted action covers nothing', async () => {
    const two = CASES[3]!.def as CoverableAction;
    expect(coverSql(two, 'g', { one: 'a' }).sql).toBe('FALSE');
    expect(coverSql({ name: 'x', parameters: [] }, 'g', {}).sql).toBe('FALSE');
  });
});

describe('a grant naming subject A does not cover an act on subject B (cor:acl:140:10), for each seeded action', () => {
  for (const [name, param] of [[SCHEDULE, 'entryNode'], [EDIT, 'sourceNode'], [BATCH, 'compiledNode']] as const) {
    it(`${name}: covers A, not B; asking spends nothing and records nothing`, async () => {
      const g = await grantOf(name, param, name === BATCH ? [w.entryNodeId] : w.entryNodeId, name === BATCH ? { max_uses: null } : {});
      const action = coverableAction(name);
      expect(await ids(action, param, w.entryNodeId)).toEqual([g]);
      expect(await ids(action, param, w.otherEntryNodeId)).toEqual([]);
      expect(await useCount(g)).toBe(0);
      expect(await useEvents(g)).toHaveLength(0);
    });
  }
  it('another App\'s grant covers nothing here', async () => {
    const g = await grantOf(SCHEDULE, 'entryNode', w.entryNodeId, { app_id: w.app2Id });
    expect(g).toBeTruthy();
    expect(await ids(coverableAction(SCHEDULE), 'entryNode', w.entryNodeId)).toEqual([]);
  });
});

describe('reach is a per-action parameter (gate delta 1)', () => {
  it('[naive-red] a boot-prompt grant held by the ROLE AGENT covers nothing for its worker (cor:agt:040:11 V50)', async () => {
    await grantOf(EDIT, 'sourceNode', w.entryNodeId, {}, held('agent'));
    expect(await ids(coverableAction(EDIT), 'sourceNode', w.entryNodeId)).toEqual([]);
    await grantOf(BATCH, 'compiledNode', [w.entryNodeId], { max_uses: null }, held('agent'));
    expect(await ids(coverableAction(BATCH), 'compiledNode', w.entryNodeId)).toEqual([]);
  });
  it('the same boot-prompt grant held by the worker itself covers', async () => {
    const g = await grantOf(EDIT, 'sourceNode', w.entryNodeId);
    expect(await ids(coverableAction(EDIT), 'sourceNode', w.entryNodeId)).toEqual([g]);
  });
  it('a ROLE AGENT\'s trigger grant reaches its live workers (cor:acl:140:06, Decided)', async () => {
    const g = await grantOf(SCHEDULE, 'entryNode', w.entryNodeId, {}, held('agent'));
    expect(await ids(coverableAction(SCHEDULE), 'entryNode', w.entryNodeId)).toEqual([g]);
  });
  it('a trigger grant held by a DIFFERENT agent reaches nothing for this worker', async () => {
    const other = await db.agent.create({ data: { organizationId: w.orgId, name: 'other', urn: `${(await db.organization.findUniqueOrThrow({ where: { id: w.orgId } })).urn}:other` } });
    await db.appAgent.create({ data: { appId: w.appId, agentId: other.id } });
    await triggerGrant(w, { holder: { kind: 'agent', id: other.id }, action: SCHEDULE });
    expect(await ids(coverableAction(SCHEDULE), 'entryNode', w.entryNodeId)).toEqual([]);
  });
  it('[naive-red] an action whose reach is NO_WORKER (a person-held secret.reveal, cor:acl:140:06 R5) covers no worker, even a worker-held row', async () => {
    await upsertPlatformActions(db, [synthetic('test.s1a.reveal', 'secret-ref', { reach: 'NO_WORKER' })]);
    const g = await grantOf('test.s1a.reveal', 'target', 's1');
    expect(g).toBeTruthy();
    expect(await ids({ ...synthetic('test.s1a.reveal', 'secret-ref', { reach: 'NO_WORKER' }) }, 'target', 's1')).toEqual([]);
  });
});

describe('the count rule is a per-action parameter (gate delta 2) and the migration guard stays (delta 5)', () => {
  it('[naive-red] the edit grant: one whose OWN cap is above the action\'s one use covers nothing', async () => {
    await grantOf(EDIT, 'sourceNode', w.entryNodeId, { max_uses: 2 });
    expect(await ids(coverableAction(EDIT), 'sourceNode', w.entryNodeId)).toEqual([]);
  });
  it('[naive-red] the edit grant stored with a USE event and use_count 0 covers nothing (a used grant is not revived)', async () => {
    const g = await grantOf(EDIT, 'sourceNode', w.entryNodeId, { max_uses: null });
    expect(await ids(coverableAction(EDIT), 'sourceNode', w.entryNodeId)).toEqual([g]);
    await db.grantEvent.create({ data: { grantId: g, appId: w.appId, action: 'USE', workerId: w.workerId } });
    expect(await useCount(g)).toBe(0);
    expect(await ids(coverableAction(EDIT), 'sourceNode', w.entryNodeId)).toEqual([]);
  });
  it('the batch grant has NO count: spent any number of times it still covers while its own max_uses is null', async () => {
    const g = await grantOf(BATCH, 'compiledNode', [w.entryNodeId], { max_uses: null });
    for (let i = 0; i < 3; i++) {
      await db.$transaction((tx) => spendGrant(tx, g, { appId: w.appId, workerId: w.workerId, sessionId: w.sessionId }, () => new Error('miss')));
    }
    expect(await useCount(g)).toBe(3);
    expect(await ids(coverableAction(BATCH), 'compiledNode', w.entryNodeId)).toEqual([g]);
    const row = await db.$queryRawUnsafe<Array<{ max_uses: number | null }>>('SELECT max_uses FROM grants WHERE id = $1', g);
    expect(row[0]!.max_uses).toBeNull();
  });
  it('the hazard the gate named: a batch grant that DOES store a max_uses is spent by it (so create must keep it null)', async () => {
    const g = await grantOf(BATCH, 'compiledNode', [w.entryNodeId], { max_uses: 1 });
    await db.$transaction((tx) => spendGrant(tx, g, { appId: w.appId, workerId: w.workerId, sessionId: null }, () => new Error('miss')));
    expect(await ids(coverableAction(BATCH), 'compiledNode', w.entryNodeId)).toEqual([]);
  });
});

describe('the old boot door\'s activated_at <= now filter is redundant: no activated grant can be future-dated (BLIND P1, Gabriel)', () => {
  it('the database refuses a row inserted ACTIVE, and an activation move that is not a completed signature, so no activation time is ever caller-chosen', async () => {
    await expect(insertGrant(w, { user_id: null, worker_id: w.workerId, action: EDIT, action_values: { sourceNode: w.entryNodeId } as never, max_uses: 1,
      activated_at: raw(`${DB_NOW} + interval '1 day'`), verification_kind: 'passkey', verified_by: w.userId, issuer_user_id: w.userId })).rejects.toThrow();
    const pending = await triggerGrant(w, { action: SCHEDULE, activate: false });
    await expect(db.$executeRawUnsafe(`UPDATE grants SET activated_at = ${DB_NOW} + interval '1 day', verification_kind = 'passkey', verified_by = $2 WHERE id = $1`, pending, w.userId)).rejects.toThrow();
    const row = await db.$queryRawUnsafe<Array<{ activated_at: Date | null }>>(`SELECT activated_at FROM grants WHERE id = $1`, pending);
    expect(row[0]!.activated_at).toBeNull();
  });
  it('every grant that covers has activated_at at or before the database clock (a covered grant is never "early")', async () => {
    await grantOf(SCHEDULE, 'entryNode', w.entryNodeId);
    const rows = await db.$queryRawUnsafe<Array<{ ok: boolean }>>(`SELECT (activated_at <= ${DB_NOW}) AS ok FROM grants WHERE action = $1`, SCHEDULE);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((x) => x.ok)).toBe(true);
  });
});

describe('listParameters must name reference parameters (BLIND P2-3, Gabriel)', () => {
  it('an action whose list flag names a parameter of a non-reference type is refused at the definition', async () => {
    await expect(upsertPlatformActions(db, [{ ...synthetic('test.s1a.badlist', 'free-text'), listParameters: ['target'] }])).rejects.toThrow(/not a reference type/);
    await expect(upsertPlatformActions(db, [{ ...synthetic('test.s1a.badlist2', 'node-ref'), listParameters: ['nope'] }])).rejects.toThrow(/unknown parameter/);
    await expect(upsertPlatformActions(db, [{ ...synthetic('test.s1a.goodlist', 'secret-ref'), listParameters: ['target'] }])).resolves.toBeDefined();
  });
});

describe('the hour is read from live.ts, not stated here (gate delta 3; ruling 0267, Decided)', () => {
  it('an edit grant an hour past activation covers nothing; inside the hour it does', async () => {
    const fresh = await grantOf(EDIT, 'sourceNode', w.entryNodeId);
    expect(await ids(coverableAction(EDIT), 'sourceNode', w.entryNodeId)).toEqual([fresh]);
    await db.$executeRawUnsafe(`ALTER TABLE grants DISABLE TRIGGER grants_guard`);
    await db.$executeRawUnsafe(`UPDATE grants SET activated_at = ${DB_NOW} - interval '61 minutes' WHERE id = $1`, fresh);
    await db.$executeRawUnsafe(`ALTER TABLE grants ENABLE TRIGGER grants_guard`);
    expect(await ids(coverableAction(EDIT), 'sourceNode', w.entryNodeId)).toEqual([]);
  });
  it('the module states no hour and no count of its own', () => {
    const src = readFileSync(new URL('./cover.ts', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    for (const forbidden of ['lifetime_seconds', 'lifetimeSeconds', '3600', 'use_count >=', 'interval']) expect(src, forbidden).not.toContain(forbidden);
  });
});

describe('the shared spend (gate: consolidates chargeGrantUse and spendTriggerGrant)', () => {
  it('counts one use and writes one USE event (worker, session, App) in the transaction', async () => {
    const g = await grantOf(SCHEDULE, 'entryNode', w.entryNodeId, { max_uses: 3 });
    await db.$transaction((tx) => spendGrant(tx, g, { appId: w.appId, workerId: w.workerId, sessionId: w.sessionId }, () => new Error('miss')));
    expect(await useCount(g)).toBe(1);
    const ev = await useEvents(g);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ workerId: w.workerId, sessionId: w.sessionId, appId: w.appId });
  });
  it('a miss throws the CALLER\'s refusal and spends nothing', async () => {
    const g = await grantOf(SCHEDULE, 'entryNode', w.entryNodeId, { max_uses: 1 });
    await db.$transaction((tx) => spendGrant(tx, g, { appId: w.appId, workerId: w.workerId, sessionId: null }, () => new Error('miss')));
    await expect(db.$transaction((tx) => spendGrant(tx, g, { appId: w.appId, workerId: w.workerId, sessionId: null }, () => new Error('spent-refusal')))).rejects.toThrow('spent-refusal');
    expect(await useCount(g)).toBe(1);
    expect(await useEvents(g)).toHaveLength(1);
  });
});

describe('order and locks', () => {
  it('CAPPED_FIRST puts a capped grant before an uncapped one; ACTIVATED goes oldest-first', async () => {
    const uncapped = await grantOf(SCHEDULE, 'entryNode', w.entryNodeId, { max_uses: null });
    const capped = await grantOf(SCHEDULE, 'entryNode', w.entryNodeId, { max_uses: 2 });
    const action = coverableAction(SCHEDULE);
    expect((await cover(action, 'entryNode', w.entryNodeId, { order: 'CAPPED_FIRST' })).map((g) => g.id)).toEqual([capped, uncapped]);
    expect((await cover(action, 'entryNode', w.entryNodeId, { order: 'ACTIVATED' })).map((g) => g.id)).toEqual([uncapped, capped]);
  });
  const nowait = (mode: 'UPDATE' | 'SHARE', id: string) => db.$transaction((tx) =>
    tx.$queryRawUnsafe(`SELECT id FROM grants WHERE id = $1 FOR ${mode} NOWAIT`, id));
  const cover1 = (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0], lock: 'UPDATE' | 'SHARE') => findCoveringGrants(tx, {
    appId: w.appId, action: coverableAction(SCHEDULE), workerId: w.workerId, roleAgentId: w.agentId, values: { entryNode: w.entryNodeId }, order: 'CAPPED_FIRST', lock });
  it('an UPDATE lock blocks a second transaction (NOWAIT refuses) until the first commits, and then releases it (BLIND/LOCAL P3)', async () => {
    const g = await grantOf(SCHEDULE, 'entryNode', w.entryNodeId, { max_uses: 2 });
    await db.$transaction(async (tx) => {
      expect((await cover1(tx, 'UPDATE')).map((x) => x.id)).toEqual([g]);
      await expect(nowait('UPDATE', g)).rejects.toThrow(/lock|55P03/i);
      await expect(nowait('SHARE', g)).rejects.toThrow(/lock|55P03/i);
    });
    await expect(nowait('UPDATE', g)).resolves.toBeDefined();   // released at commit
  });
  it('a SHARE lock lets a reader hold the row too but blocks a writer', async () => {
    const g = await grantOf(SCHEDULE, 'entryNode', w.entryNodeId, { max_uses: 2 });
    await db.$transaction(async (tx) => {
      expect((await cover1(tx, 'SHARE')).map((x) => x.id)).toEqual([g]);
      await expect(nowait('SHARE', g)).resolves.toBeDefined();
      await expect(nowait('UPDATE', g)).rejects.toThrow(/lock|55P03/i);
    });
  });
  it('no lock asked, no lock held: a second transaction takes the row at once', async () => {
    const g = await grantOf(SCHEDULE, 'entryNode', w.entryNodeId, { max_uses: 2 });
    await db.$transaction(async (tx) => {
      expect((await findCoveringGrants(tx, { appId: w.appId, action: coverableAction(SCHEDULE), workerId: w.workerId, roleAgentId: w.agentId, values: { entryNode: w.entryNodeId }, order: 'CAPPED_FIRST' })).map((x) => x.id)).toEqual([g]);
      await expect(nowait('UPDATE', g)).resolves.toBeDefined();
    });
  });
});

describe('no door keeps its own action_values comparison (gate acceptance, a grep pin)', () => {
  for (const file of ['./bootPromptGrant.ts', './triggerGrant.ts']) {
    it(`${file} carries no action_values text`, () => {
      const src = readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      expect(src).not.toMatch(/action_values/);
    });
  }
  it('every platform action declares its reach', () => {
    for (const a of PLATFORM_ACTIONS) expect(a.reach, a.name).toBeDefined();
  });
});

describe('#6159 parameterless App actions', () => {
  for (const name of ['workers.staff', 'app.members']) {
    it(`${name}: empty values cover only a matching action with an empty value object`, async () => {
      const action = coverableAction(name);
      expect(action.parameters).toEqual([]);
      expect(action.reach).toBe('WORKER_OR_ROLE_AGENT');
      const good = await insertGrantUnguarded(w, { user_id: null, agent_id: w.agentId, action: name, action_values: {},
        activated_at: raw(DB_NOW), verification_kind: 'passkey', verified_by: w.userId, issuer_user_id: w.userId });
      const bad = await insertGrantUnguarded(w, { user_id: null, agent_id: w.agentId, action: name, action_values: { extra: 'x' },
        activated_at: raw(DB_NOW), verification_kind: 'passkey', verified_by: w.userId, issuer_user_id: w.userId });
      const found = await findCoveringGrants(db, { appId: w.appId, action, workerId: w.workerId, roleAgentId: w.agentId, values: {}, order: 'ACTIVATED' });
      expect(found.map((g) => g.id)).toContain(good);
      expect(found.map((g) => g.id)).not.toContain(bad);
      expect(coverSql(action, 'g', { extra: 'x' }).sql).toBe('FALSE');
    });
  }
  it('unknown parameterless actions still cover nothing', () => {
    expect(coverSql({ name: 'not.registered', parameters: [] }, 'g', {}).sql).toBe('FALSE');
  });
});
