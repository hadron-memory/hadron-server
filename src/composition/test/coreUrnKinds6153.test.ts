/**
 * #6153: `core`'s answer slot `urnKinds` (`src/modules/core/needs.ts`, "What a URN can name"), with the fillers a server
 * has (`src/composition/hooks.ts`), with none, with one module left out, and with a kind that claims a word taken.
 *
 * Holds what the slot's contract states: `platform` then `proj` fill it, each with its own words, and none is a word
 * `core` resolves itself; a composition that fills nothing (or leaves `platform` out) answers a URN of such a kind with
 * exactly the null of a type word nobody knows, which is also the null of a thing the caller may not read; a type word
 * claimed twice, or a word `core` resolves itself, is refused by name at the read and at the composition's start; `core`
 * hands the kind the URN, its base and its fragment and returns what the kind answers or throws, unchanged; and a
 * process that never loaded the composition is refused at the read. A kind is registered through its module's light
 * list and loads its resolver on the call: the list states the same words and `#data` acceptance as the resolvers it
 * loads, registering and the duplicate check load no resolver, `#data` is answered without loading one, and a failed
 * load, or a load of another word's resolver, is the call's rejection.
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { NeedsNotComposedError, uncomposeNeedsForTests } from '../../shared/lib/needs.js';
import { coreNeeds, type NamedByUrn, type UrnKind } from '../../modules/core/needs.js';
import { CORE_URN_TYPE_WORDS, UrnKindTakenError, urnKindLoadedOnCall, urnKindsByWord } from '../../modules/core/lib/urnKinds.js';
import { platformUrnKinds } from '../../modules/platform/lib/urnKinds.js';
import { projUrnKinds } from '../../modules/proj/lib/urnKinds.js';
import { platformUrnKindArms } from '../../modules/platform/api/graphql/schema/resolvers.urnKinds.js';
import { projUrnKindArms } from '../../modules/proj/api/graphql/schema/resolvers.urnKinds.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { provideCoreNeeds } from '../hooks.js';

const resolveUrn = (urn: string, ctx: Context): Promise<unknown> => (resolvers.Query as any).resolveUrn({}, { urn }, ctx);
let restore: (() => void) | null = null;
afterEach(() => { restore?.(); restore = null; });

const f = {} as { owner: string; outsider: string; agentId: string; agentUrn: string; appId: string; appUrn: string; orgId: string; memUrn: string; memId: string };
const asOwner = (): Context => ({ db, userId: f.owner, roles: ['READER'] });
const asOutsider = (): Context => ({ db, userId: f.outsider, roles: ['READER'] });

beforeAll(async () => {
  const s = generateId().toLowerCase().slice(-8);
  const org = await db.organization.create({ data: { name: 'urn kinds', urn: `urnkinds6153-${s}.example` } });
  const owner = await db.user.create({ data: { handle: `uk-owner-${s}`, roles: ['READER'] } });
  const outsider = await db.user.create({ data: { handle: `uk-out-${s}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'OWNER' } });
  const agent = await (resolvers.Mutation as any).createAgent({}, { orgRef: org.id, name: 'Urn Kinds Agent' }, { db, userId: owner.id, roles: ['READER'] });
  const agentRow = await db.agent.findUniqueOrThrow({ where: { id: agent.id } });
  const app = await db.app.create({ data: { organizationId: org.id, name: 'urn kinds app', urn: `${org.urn}:uk-app` } });
  const mem = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:uk-mem`, name: 'uk-mem', class: 'knowledge', visibility: 'ORGANIZATION' } });
  Object.assign(f, { owner: owner.id, outsider: outsider.id, agentId: agentRow.id, agentUrn: agentRow.urn, appId: app.id, appUrn: app.urn, orgId: org.id, memUrn: mem.urn, memId: mem.id });
});

const TEN = ['agent', 'eventcode', 'app', 'apprun', 'appkey', 'worker', 'grant', 'aiconf', 'agenttask', 'appevent'];

describe('who fills it', () => {
  it('platform, then proj; each with its own words; together the ten kinds resolveUrn names above core, and no word of core', () => {
    expect(coreNeeds.providers().urnKinds).toEqual(['platform', 'proj']);
    expect(platformUrnKinds.map((k) => k.typeWord)).toEqual(['agent', 'eventcode', 'app', 'apprun', 'appkey', 'worker', 'grant', 'aiconf']);
    expect(projUrnKinds.map((k) => k.typeWord)).toEqual(['agenttask', 'appevent']);
    expect([...urnKindsByWord().keys()]).toEqual(TEN);
    expect(TEN.filter((w) => CORE_URN_TYPE_WORDS.includes(w))).toEqual([]);
    expect([...urnKindsByWord()].filter(([, k]) => k.acceptsDataFragment).map(([w]) => w)).toEqual(['apprun']);
  });

  // #6153 follow-up (P3s on #6335): `CORE_URN_TYPE_WORDS` is kept by hand beside resolveUrn's own `case` arms; a word
  // core resolves but does not list could be claimed by a module and never reached. And the retired `action` word
  // (#3669, ruling 0251) stays unclaimed: no arm and no kind.
  it("core's listed words are exactly resolveUrn's own case labels, and no kind claims the retired word 'action'", () => {
    const src = readFileSync(new URL('../../modules/core/api/graphql/schema/resolvers.query.node.ts', import.meta.url), 'utf8');
    const start = src.indexOf('resolveUrn: async');
    const sw = src.indexOf('switch (type) {', start);
    const end = src.indexOf('default: {', sw);
    expect([start, sw, end].every((i) => i > 0)).toBe(true);
    const labels = [...src.slice(sw, end).matchAll(/^\s*case '([a-z]+)':/gm)].map((m) => m[1]);
    expect([...labels].sort()).toEqual([...CORE_URN_TYPE_WORDS].sort());
    expect(urnKindsByWord().has('action')).toBe(false);
    expect([...labels, ...CORE_URN_TYPE_WORDS]).not.toContain('action');
  });

  it("the test setup fills it with the modules' own lists, as the composition does", () => {
    const [platform, proj] = coreNeeds.each('urnKinds');
    expect(platform!()).toBe(platformUrnKinds);
    expect(proj!()).toBe(projUrnKinds);
  });

  it("each light list states its arms' words and #data acceptance, in their order", () => {
    const stated = (kinds: readonly UrnKind[]) => kinds.map((k) => [k.typeWord, k.acceptsDataFragment === true]);
    expect(stated(platformUrnKinds)).toEqual(stated(platformUrnKindArms));
    expect(stated(projUrnKinds)).toEqual(stated(projUrnKindArms));
  });

  it('each light list imports nothing at load but core\'s kind helper and types; its resolvers come in on the call', () => {
    for (const file of ['src/modules/platform/lib/urnKinds.ts', 'src/modules/proj/lib/urnKinds.ts']) {
      const source = readFileSync(file, 'utf8');
      const loaded = [...source.matchAll(/^import\s+(?!type\s)[^;]*?from\s+'([^']+)'/gm)].map((m) => m[1]);
      expect(loaded, file).toEqual(['../../core/lib/urnKinds.js']);
      expect([...source.matchAll(/import\('([^']+)'\)/g)].map((m) => m[1]), file).toEqual(['../api/graphql/schema/resolvers.urnKinds.js']);
    }
  });

  it('the composition fills it again after it was emptied', () => {
    restore = coreNeeds.clearForTests();
    expect(coreNeeds.providers().urnKinds).toEqual([]);
    provideCoreNeeds();
    expect(coreNeeds.providers().urnKinds).toEqual(['platform', 'proj']);
    expect([...urnKindsByWord().keys()]).toEqual(TEN);
  });
});

describe('a composition with no kind above core (a memory-only server)', () => {
  it("answers an Agent's and an App's URN with the null of a type word nobody knows, which is the null of a thing the caller may not read", async () => {
    const agentUrn = `hrn:agent:${f.agentUrn}`;
    const appUrn = `hrn:app:${f.appUrn}`;
    expect(await resolveUrn(agentUrn, asOwner())).toEqual({ kind: 'agent', id: f.agentId });
    const refused = await resolveUrn(agentUrn, asOutsider());
    expect(refused).toBeNull();
    restore = coreNeeds.clearForTests();
    for (const urn of [agentUrn, appUrn, `${appUrn}#data`, `hrn:apprun:${f.appUrn}:${generateId()}#data`]) {
      expect(await resolveUrn(urn, asOwner()), urn).toEqual(refused);
      expect(await resolveUrn(urn, asOwner()), urn).toEqual(await resolveUrn('hrn:nosuchkind:a:b', asOwner()));
    }
    // core's own kinds answer as before.
    expect(await resolveUrn(`hrn:mem:${f.memUrn}`, asOwner())).toEqual({ kind: 'memory', id: f.memId });
  });

  it('with platform left out, proj still answers its words and an Agent URN is the same null', async () => {
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('urnKinds', 'proj', () => projUrnKinds);
    expect([...urnKindsByWord().keys()]).toEqual(['agenttask', 'appevent']);
    expect(await resolveUrn(`hrn:agent:${f.agentUrn}`, asOwner())).toBeNull();
  });
});

describe('a type word is claimed once', () => {
  const claim = (typeWord: string): UrnKind => ({ typeWord: typeWord as UrnKind['typeWord'], resolveForCaller: async () => ({ kind: 'stolen', id: 'x' }) });

  it('a second module that claims a word platform holds is refused by name at the read, and at the start check', async () => {
    restore = coreNeeds.clearForTests();
    provideCoreNeeds();
    coreNeeds.provide('urnKinds', 'another', () => [claim('agent')]);
    const refusal = await resolveUrn(`hrn:agent:${f.agentUrn}`, asOwner()).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(UrnKindTakenError);
    expect(refusal).toMatchObject({ typeWord: 'agent', message: expect.stringContaining('"platform"') });
    expect((refusal as Error).message).toContain('"another" is refused');
    expect(() => urnKindsByWord()).toThrow(UrnKindTakenError);
  });

  it('one module that lists a word twice is refused', () => {
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('urnKinds', 'twice', () => [claim('ticker'), claim('ticker')]);
    expect(() => urnKindsByWord()).toThrow(expect.objectContaining({ name: 'UrnKindTakenError', typeWord: 'ticker' }));
  });

  it.each(CORE_URN_TYPE_WORDS.map((w) => [w]))('a kind that claims %s, a word core resolves itself, is refused', (word) => {
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('urnKinds', 'thief', () => [claim(word)]);
    expect(() => urnKindsByWord()).toThrow(expect.objectContaining({ name: 'UrnKindTakenError', typeWord: word, message: expect.stringContaining('"core"') }));
  });
});

describe('what core hands a kind, and what it returns', () => {
  function spyKind(answer: (named: NamedByUrn) => Promise<unknown>, acceptsDataFragment?: boolean): { kind: UrnKind; seen: NamedByUrn[] } {
    const seen: NamedByUrn[] = [];
    return {
      seen,
      kind: { typeWord: 'ticker', ...(acceptsDataFragment ? { acceptsDataFragment } : {}), resolveForCaller: async (_ctx, named) => { seen.push(named); return answer(named) as never; } },
    };
  }

  it('the URN as given, its base, no fragment, and core\'s membership predicate; the answer unchanged', async () => {
    const answer = { kind: 'ticker', id: 't1', organizationId: 'o1' };
    const { kind, seen } = spyKind(async () => answer);
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('urnKinds', 'spy', () => [kind]);
    expect(await resolveUrn('hrn:TICKER:a:b:c', asOwner())).toBe(answer);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ urn: 'hrn:TICKER:a:b:c', baseUrn: 'hrn:TICKER:a:b:c', fragment: undefined });
    expect(await seen[0]!.isOrgMember(f.orgId)).toBe(true);
    expect(await seen[0]!.isOrgMember(generateId())).toBe(false);
  });

  it('#data reaches only a kind that accepts it, as fragment "data" with the base apart; any other fragment never reaches a kind', async () => {
    const refusing = spyKind(async () => ({ kind: 'ticker', id: 't' }));
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('urnKinds', 'spy', () => [refusing.kind]);
    expect(await resolveUrn('hrn:ticker:a:b:c#data', asOwner())).toBeNull();
    expect(refusing.seen).toEqual([]);
    const accepting = spyKind(async (n) => ({ kind: 'ticker', id: 't', fragment: n.fragment }), true);
    coreNeeds.provide('urnKinds', 'spy', () => [accepting.kind]);
    expect(await resolveUrn('hrn:ticker:a:b:c#data', asOwner())).toEqual({ kind: 'ticker', id: 't', fragment: 'data' });
    expect(accepting.seen[0]).toMatchObject({ urn: 'hrn:ticker:a:b:c#data', baseUrn: 'hrn:ticker:a:b:c', fragment: 'data' });
    expect(await resolveUrn('hrn:ticker:a:b:c#other', asOwner())).toBeNull();
    expect(accepting.seen).toHaveLength(1);
  });

  it("the kind's error reaches the caller unchanged (a fault is not an absence)", async () => {
    const fault = new Error('db down 6153');
    const { kind } = spyKind(async () => { throw fault; });
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('urnKinds', 'spy', () => [kind]);
    await expect(resolveUrn('hrn:ticker:a:b:c', asOwner())).rejects.toBe(fault);
  });
});

describe('a kind that loads its resolver on the call', () => {
  const loaded = (answer: () => Promise<unknown>, typeWord = 'ticker') => {
    const loads: number[] = [];
    const arm: UrnKind = { typeWord: typeWord as UrnKind['typeWord'], resolveForCaller: async () => answer() as never };
    return { loads, load: async () => { loads.push(1); return arm; } };
  };

  it('registering it, the start check and the composition load no resolver; a URN of the kind loads it and gets its answer', async () => {
    const answer = { kind: 'ticker', id: 't9' };
    const l = loaded(async () => answer);
    restore = coreNeeds.clearForTests();
    provideCoreNeeds();
    coreNeeds.provide('urnKinds', 'spy', () => [urnKindLoadedOnCall('ticker', l.load)]);
    expect(urnKindsByWord().has('ticker')).toBe(true);
    expect(l.loads).toEqual([]);
    expect(await resolveUrn('hrn:ticker:a:b:c', asOwner())).toBe(answer);
    expect(l.loads).toEqual([1]);
  });

  it('a word claimed twice is refused at the start check without loading either resolver', () => {
    const one = loaded(async () => null);
    const two = loaded(async () => null);
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('urnKinds', 'one', () => [urnKindLoadedOnCall('ticker', one.load)]);
    coreNeeds.provide('urnKinds', 'two', () => [urnKindLoadedOnCall('ticker', two.load)]);
    expect(() => urnKindsByWord()).toThrow(UrnKindTakenError);
    expect([one.loads, two.loads]).toEqual([[], []]);
  });

  it('#data is answered from the list: refused without loading, or handed to the loaded resolver', async () => {
    const refusing = loaded(async () => ({ kind: 'ticker', id: 't' }));
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('urnKinds', 'spy', () => [urnKindLoadedOnCall('ticker', refusing.load)]);
    expect(await resolveUrn('hrn:ticker:a:b:c#data', asOwner())).toBeNull();
    expect(refusing.loads).toEqual([]);
    const accepting = loaded(async () => ({ kind: 'ticker', id: 't', fragment: 'data' }));
    coreNeeds.provide('urnKinds', 'spy', () => [urnKindLoadedOnCall('ticker', accepting.load, { acceptsDataFragment: true })]);
    expect(await resolveUrn('hrn:ticker:a:b:c#data', asOwner())).toEqual({ kind: 'ticker', id: 't', fragment: 'data' });
    expect(accepting.loads).toEqual([1]);
  });

  it("a failed load is the call's rejection, unchanged; so is the loaded resolver's error", async () => {
    const failure = new Error('import failed 6153');
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('urnKinds', 'spy', () => [urnKindLoadedOnCall('ticker', async () => { throw failure; })]);
    await expect(resolveUrn('hrn:ticker:a:b:c', asOwner())).rejects.toBe(failure);
    const fault = new Error('db down 6153 loaded');
    coreNeeds.provide('urnKinds', 'spy', () => [urnKindLoadedOnCall('ticker', loaded(async () => { throw fault; }).load)]);
    await expect(resolveUrn('hrn:ticker:a:b:c', asOwner())).rejects.toBe(fault);
  });

  it("a list entry that loads another word's resolver is refused at the call, never answered by it", async () => {
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('urnKinds', 'spy', () => [urnKindLoadedOnCall('ticker', loaded(async () => ({ kind: 'other', id: 'x' }), 'other').load)]);
    await expect(resolveUrn('hrn:ticker:a:b:c', asOwner())).rejects.toThrow('"ticker" loaded the resolver of "other"');
  });
});

describe('a process that did not load the composition', () => {
  it("is refused at the read of a kind, under the slot's name", async () => {
    restore = uncomposeNeedsForTests();
    await expect(resolveUrn(`hrn:agent:${f.agentUrn}`, asOwner())).rejects.toBeInstanceOf(NeedsNotComposedError);
    await expect(resolveUrn('hrn:nosuchkind:a:b', asOwner())).rejects.toMatchObject({ slot: 'core.urnKinds' });
  });
});
