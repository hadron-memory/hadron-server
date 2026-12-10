/**
 * #5733 — a JSON input key named `__proto__` was silently dropped: Prisma's Json writer loses an OWN `__proto__` key
 * (hrn:node:hadronmemory.com:hadron-server:findings:prisma-json-drops-own-proto-key), so `updateMemory(schema:)` and
 * `updateMemory(data:)` answered success and stored something other than what was sent (a schema whose only field was
 * `__proto__` even stored `"fields":{}`, a shape validation refuses when sent directly).
 *
 * The fix refuses instead, as `setAppProperties` does (`src/modules/platform/lib/appProperties.ts`, PROPERTIES_KEY_RESERVED): the code is
 * JSON_KEY_RESERVED, `extensions.path` is the JSON path from the argument (`schema.…`, `data.…`), the message names the
 * path and never a value, the refusal comes AFTER the caller's access check (an unauthorised caller keeps today's
 * answer), and nothing is written.
 *
 * The inputs are built with JSON.parse (as a request body is) so the key is an OWN key; an object literal would set the
 * prototype instead. The GraphQL legs send each shape both as a variable and as an inline literal.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent } from '../../../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../../../../platform/test/appWithKey.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const M = resolvers.Mutation as any;
const SECRET = 'SECRETVALUE5733';
const j = (s: string) => JSON.parse(s) as Record<string, unknown>;

let admin: any;
let outsider: any;
let org: any;
let memory: any;
const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] as any, clientId: `user:${userId}` });
const update = (patch: Record<string, unknown>, userId = admin.id) => M.updateMemory({}, { ref: memory.id, ...patch }, ctx(userId));
const row = () => db.memory.findUniqueOrThrow({ where: { id: memory.id } });

const STORED_SCHEMA = { objectTypes: { keep: { fields: { a: { type: 'text' } } } } };
const STORED_DATA = { before: true };

beforeEach(async () => {
  await cleanDb(db);
  const sfx = generateId().slice(-6).toLowerCase();
  admin = await db.user.create({ data: { id: generateId(), handle: `adm5733-${sfx}`, githubUsername: `adm5733-${sfx}`, roles: ['READER'] } });
  outsider = await db.user.create({ data: { id: generateId(), handle: `out5733-${sfx}`, githubUsername: `out5733-${sfx}`, roles: ['READER'] } });
  org = await db.organization.create({ data: { id: generateId(), name: 'Org 5733', urn: `jkr5733-${sfx}.test` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  memory = await db.memory.create({
    data: {
      id: generateId(), organizationId: org.id, urn: `${org.urn}:mem`, name: 'before', class: 'knowledge', visibility: 'ORGANIZATION',
      schema: STORED_SCHEMA, data: STORED_DATA,
    },
  });
});

const reserved = (p: Promise<unknown>, path: string) =>
  p.then(
    () => { throw new Error(`expected JSON_KEY_RESERVED at ${path}`); },
    (e: any) => {
      expect(e.extensions?.code, String(e.message)).toBe('JSON_KEY_RESERVED');
      expect(e.extensions?.path).toBe(path);
      expect(e.message).toContain(path);
      expect(e.message).not.toContain(SECRET);
      expect(JSON.stringify(e.extensions ?? {})).not.toContain(SECRET);
    },
  );

// The issue's table (#5733), one row per shape, plus a data key nested under an array.
const SHAPES: Array<[string, 'schema' | 'data', string, string]> = [
  ['a schema field named __proto__ beside an ordinary one', 'schema',
    `{"objectTypes":{"keep":{"fields":{"__proto__":{"type":"text","description":"${SECRET}"},"b":{"type":"number"}}}}}`,
    'schema.objectTypes.keep.fields.__proto__'],
  ['a schema collection named __proto__', 'schema',
    `{"objectTypes":{"__proto__":{"fields":{"a":{"type":"text"}}},"keep":{"fields":{"c":{"type":"text"}}}}}`,
    'schema.objectTypes.__proto__'],
  ['a schema whose only field is __proto__', 'schema',
    '{"objectTypes":{"keep":{"fields":{"__proto__":{"type":"text"}}}}}',
    'schema.objectTypes.keep.fields.__proto__'],
  ['a top-level data key', 'data', `{"__proto__":{"p":"${SECRET}"},"x":2}`, 'data.__proto__'],
  ['a data key inside an array', 'data', `{"list":[{"ok":1},{"__proto__":{"p":1}}]}`, 'data.list[1].__proto__'],
];

describe('updateMemory refuses a __proto__ key at any depth, writing nothing (#5733)', () => {
  for (const [label, arg, json, path] of SHAPES) {
    it(`${arg}: ${label} → JSON_KEY_RESERVED at ${path}, red on main (stored without the key)`, async () => {
      const before = await row();
      await reserved(update({ [arg]: j(json) }), path);
      expect(await row()).toEqual(before);
    });
  }

  it('controls: ordinary key names (c, b) store as sent', async () => {
    const schema = j('{"objectTypes":{"keep":{"fields":{"c":{"type":"text"},"b":{"type":"number"}}}}}');
    const data = j('{"c":{"p":1},"x":2,"list":[{"b":1}]}');
    await update({ schema, data });
    const after = await row();
    expect(after.schema).toEqual(schema);
    expect(after.data).toEqual(data);
  });

  it('a key that merely contains __proto__ is ordinary (only the exact name is reserved)', async () => {
    const data = j('{"x__proto__":1,"__proto__x":2,"proto":3}');
    await update({ data });
    expect((await row()).data).toEqual(data);
  });

  it('null still clears schema and data', async () => {
    await update({ schema: null, data: null });
    const after = await row();
    expect(after.schema).toBeNull();
    expect(after.data).toBeNull();
  });
});

describe('createMemory refuses a __proto__ data key (#5733)', () => {
  it('createMemory: data → refused, no memory', async () => {
    const count = await db.memory.count();
    await reserved(M.createMemory({}, { orgRef: org.id, name: 'New', slug: 'new', memoryClass: 'knowledge', vectorIndexEnabled: false, data: j(`{"__proto__":{"p":"${SECRET}"}}`) }, ctx(admin.id)), 'data.__proto__');
    expect(await db.memory.count()).toBe(count);
  });

  it('control: createMemory stores ordinary data as sent', async () => {
    const data = j('{"c":1,"x__proto__":2}');
    const made = await M.createMemory({}, { orgRef: org.id, name: 'Ok', slug: 'ok', memoryClass: 'knowledge', vectorIndexEnabled: false, data }, ctx(admin.id));
    expect((await db.memory.findUniqueOrThrow({ where: { id: made.id } })).data).toEqual(data);
  });
});

describe('createMemoryInApp refuses a __proto__ data key (#5733, LOCAL F1)', () => {
  // One App and Agent per test, made on first use, so a test may call twice.
  let made: { appId: string; agentId: string } | null = null;
  beforeEach(() => { made = null; });
  const inApp = async (data: unknown, userId: string) => {
    if (!made) {
      const agent = await db.agent.create({ data: { id: generateId(), name: 'coach', urn: `${org.urn}:coach`, organizationId: org.id } });
      const { app } = await createDbAppWithKey(db, 'tutor5733', org.id);
      await createDbAppAgent(db, app.id, agent.id);
      made = { appId: app.id, agentId: agent.id };
    }
    return M.createMemoryInApp({}, { appRef: made.appId, agentRef: made.agentId, memoryClass: 'knowledge', name: 'In app', data }, ctx(userId));
  };

  it('createMemoryInApp: data → refused, no memory', async () => {
    const count = await db.memory.count();
    await reserved(inApp(j(`{"x":1,"deep":{"__proto__":{"p":"${SECRET}"}}}`), admin.id), 'data.deep.__proto__');
    expect(await db.memory.count()).toBe(count);
  });

  it('control: createMemoryInApp stores ordinary data as sent', async () => {
    const data = j('{"c":1,"x__proto__":2}');
    const made = await inApp(data, admin.id);
    expect((await db.memory.findUniqueOrThrow({ where: { id: made.id } })).data).toEqual(data);
  });

  it('a caller the App refuses keeps that answer, whatever the JSON holds', async () => {
    const count = await db.memory.count();
    // #5733 PR 2 (BLIND delta F1): compared with the same caller's answer for clean data, so the refusal is the App's own.
    const answer = (p: Promise<unknown>) => p.then(() => 'ok', (e: any) => `${e.extensions?.code}: ${e.message}`);
    const clean = await answer(inApp(j('{"x":1}'), outsider.id));
    const dirty = await answer(inApp(j('{"__proto__":{"p":1}}'), outsider.id));
    expect(clean).not.toBe('ok');
    expect(dirty).toBe(clean);
    expect(await db.memory.count()).toBe(count);
  });
});

describe('the refusal sits after the access check (#5733, FIT condition 2)', () => {
  it('a caller who may not manage the memory keeps today\'s answer, whatever the JSON holds', async () => {
    const answer = (p: Promise<unknown>) => p.then(() => 'ok', (e: any) => `${e.extensions?.code}: ${e.message}`);
    const clean = await answer(update({ data: j('{"x":1}') }, outsider.id));
    const dirty = await answer(update({ data: j('{"__proto__":{"p":1}}'), schema: j('{"objectTypes":{"__proto__":{"fields":{"a":{"type":"text"}}}}}') }, outsider.id));
    expect(clean).not.toBe('ok');
    expect(dirty).toBe(clean);
    expect(dirty).not.toMatch(/JSON_KEY_RESERVED/);
    expect((await row()).data).toEqual(STORED_DATA);
  });

  // #5733 PR 2 (BLIND F7): a member who can READ the memory but may not manage it exercises the manage gate itself, not
  // the read gate an outsider already fails.
  it('a member who can read but not manage the memory keeps the manage refusal', async () => {
    const reader = await db.user.create({ data: { id: generateId(), handle: `rd5733-${generateId().slice(-6).toLowerCase()}`, roles: ['READER'] } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: reader.id, role: 'READER' } });
    const answer = (p: Promise<unknown>) => p.then(() => 'ok', (e: any) => `${e.extensions?.code}: ${e.message}`);
    expect(await answer((resolvers.Query as any).memory({}, { ref: memory.id }, ctx(reader.id)).then((m: any) => { if (!m) throw new Error('unreadable'); }))).toBe('ok');
    const clean = await answer(update({ data: j('{"x":1}') }, reader.id));
    const dirty = await answer(update({ data: j('{"__proto__":{"p":1}}') }, reader.id));
    expect(clean).not.toBe('ok');
    expect(dirty).toBe(clean);
    expect((await row()).data).toEqual(STORED_DATA);
  });

  // #5760 LOCAL F4: createMemory's refusal is pinned after its organization gate.
  it('createMemory: a caller who is not in the organization keeps that answer', async () => {
    const answer = (p: Promise<unknown>) => p.then(() => 'ok', (e: any) => `${e.extensions?.code}: ${e.message}`);
    const args = (data: unknown) => ({ orgRef: org.id, name: 'Gate', slug: 'gate', memoryClass: 'knowledge', vectorIndexEnabled: false, data });
    const count = await db.memory.count();
    const clean = await answer(M.createMemory({}, args(j('{"x":1}')), ctx(outsider.id)));
    const dirty = await answer(M.createMemory({}, args(j('{"__proto__":{"p":1}}')), ctx(outsider.id)));
    expect(clean).not.toBe('ok');
    expect(dirty).toBe(clean);
    expect(await db.memory.count()).toBe(count);
  });
});

describe('through GraphQL: a variable and an inline literal are both refused (#5733 acceptance 3)', () => {
  const apollo = new ApolloServer<Context>({ typeDefs, resolvers });
  const run = async (query: string, variables?: Record<string, unknown>) => {
    const res = await apollo.executeOperation({ query, variables }, { contextValue: ctx(admin.id) });
    if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
    return res.body.singleResult;
  };
  const expectReserved = (out: any, path: string) => {
    expect(out.data?.updateMemory ?? null).toBeNull();
    expect(out.errors?.[0]?.extensions?.code, JSON.stringify(out.errors)).toBe('JSON_KEY_RESERVED');
    expect(out.errors?.[0]?.extensions?.path).toBe(path);
  };

  for (const [label, arg, json, path] of SHAPES) {
    it(`variable: ${label}`, async () => {
      const before = await row();
      const out = await run(`mutation($r: ID!, $v: JSON) { updateMemory(ref: $r, ${arg}: $v) { id } }`, { r: memory.id, v: j(json) });
      expectReserved(out, path);
      expect(await row()).toEqual(before);
    });

    it(`inline literal: ${label}`, async () => {
      const before = await row();
      // JSON text → a GraphQL object literal: keys unquoted (every key here is a valid GraphQL name).
      const literal = json.replace(/"([A-Za-z_][A-Za-z0-9_]*)":/g, '$1:');
      const out = await run(`mutation($r: ID!) { updateMemory(ref: $r, ${arg}: ${literal}) { id } }`, { r: memory.id });
      expectReserved(out, path);
      expect(await row()).toEqual(before);
    });
  }

  it('control: the ordinary shape stores as sent through both forms', async () => {
    const v = await run('mutation($r: ID!, $v: JSON) { updateMemory(ref: $r, data: $v) { id } }', { r: memory.id, v: j('{"c":1,"b":2}') });
    expect(v.errors).toBeUndefined();
    expect((await row()).data).toEqual({ c: 1, b: 2 });
    const l = await run('mutation($r: ID!) { updateMemory(ref: $r, data: {c: 3, b: 4}) { id } }', { r: memory.id });
    expect(l.errors).toBeUndefined();
    expect((await row()).data).toEqual({ c: 3, b: 4 });
  });
});
