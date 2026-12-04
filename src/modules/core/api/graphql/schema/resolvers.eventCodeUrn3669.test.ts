/**
 * hadron-server#3669 — `hrn:action` becomes `hrn:eventcode` (ruling 0240 point 12; old links name nothing,
 * ruling 0251; hrn:node:hadronmemory.com:specs:cor:urn:010:01, hrn:node:hadronmemory.com:specs:cor:agt:110).
 *
 * The CHECKED gate (Xanthos, 2026-11-26) decided the names: `resolveUrn` answers `kind: "eventcode"`;
 * `eventCodeUrn` is added on `Node` and on `ActionRegisterIndexEntry`, and `actionUrn` stays on both as a
 * `@deprecated` alias returning the same `hrn:eventcode` value, so an installed CLI or portal that still selects
 * it keeps working. Its added acceptance, pinned here red first: `resolveUrn` on an old `hrn:action:…` of a real
 * entry returns null (never an error naming the type), and `actionUrn` equals `eventCodeUrn` on both types.
 *
 * The URNs below are spelled by hand on purpose: these pins state the contract, so they must not go through the
 * emitter they judge.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const M = resolvers.Mutation as any;
const server = new ApolloServer<Context>({ typeDefs, resolvers });
const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] });

async function gql(query: string, c: Context, variables?: Record<string, unknown>) {
  const res = await server.executeOperation({ query, variables }, { contextValue: c });
  if (res.body.kind !== 'single') throw new Error('unexpected incremental result');
  return res.body.singleResult;
}

const CODE = 'task.finish.open-children';

let org: { id: string; urn: string };
let admin: { id: string };
let outsider: { id: string };
let app: { id: string };
let team: { id: string; urn: string; memoryId: string };
let entry: { id: string };

const eventCodeUrn = () => `hrn:eventcode:${team.urn}:${CODE}`;
const oldActionUrn = () => `hrn:action:${team.urn}:${CODE}`;

beforeEach(async () => {
  await cleanDb(db);
  const s = generateId().toLowerCase();
  org = await db.organization.create({ data: { id: generateId(), name: 'ec-org', urn: `ec3669-${s}.example` } });
  admin = await db.user.create({ data: { handle: `ec-admin-${s}` } });
  outsider = await db.user.create({ data: { handle: `ec-out-${s}` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  const created = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin.id));
  const row = await db.agent.findUniqueOrThrow({ where: { id: created.id } });
  team = { id: row.id, urn: row.urn, memoryId: row.systemMemoryId as string };
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: team.id } });
  await db.node.create({ data: { id: generateId(), memoryId: team.memoryId, loc: 'roles', name: 'roles', content: '# x' } });
  entry = await db.node.create({
    data: {
      id: generateId(), memoryId: team.memoryId, loc: `register:${CODE}`, name: CODE, content: '# x',
      data: { registerEntry: { code: CODE, taskLoc: 'tasks:finish' } },
    },
  });
});

describe('#3669 resolveUrn: the eventcode arm, and old action links name nothing', () => {
  it('resolves hrn:eventcode:<root>:<agent-slug>:<code> to the entry with kind eventcode', async () => {
    const r = await resolvers.Query.resolveUrn({}, { urn: eventCodeUrn() }, ctx(admin.id));
    expect(r).toEqual({ kind: 'eventcode', id: entry.id, memoryId: team.memoryId });
  });

  it('an old hrn:action link of the same real entry returns null, not the entry and not an error (ruling 0251)', async () => {
    const res = await gql('query($u: String!) { resolveUrn(urn: $u) { kind id } }', ctx(admin.id), { u: oldActionUrn() });
    expect(res.errors).toBeUndefined();
    expect(res.data).toEqual({ resolveUrn: null });
  });

  it('an old hrn:action link answers byte-identically to a URN that names nothing', async () => {
    const q = 'query($u: String!) { resolveUrn(urn: $u) { kind id memoryId organizationId fragment } }';
    const old = await gql(q, ctx(admin.id), { u: oldActionUrn() });
    const nothing = await gql(q, ctx(admin.id), { u: `hrn:eventcode:${team.urn}:task.no-such-code` });
    expect(JSON.stringify(old)).toBe(JSON.stringify(nothing));
  });

  it('the eventcode arm keeps the read gate: an outsider gets the same null', async () => {
    expect(await resolvers.Query.resolveUrn({}, { urn: eventCodeUrn() }, ctx(outsider.id))).toBeNull();
  });
});

describe('#3669 Node: eventCodeUrn, and actionUrn as its deprecated alias', () => {
  it('both fields carry the hrn:eventcode spelling and are equal', async () => {
    const res = await gql('query($r: ID!) { node(ref: $r) { eventCodeUrn actionUrn } }', ctx(admin.id), { r: entry.id });
    expect(res.errors).toBeUndefined();
    expect(res.data).toEqual({ node: { eventCodeUrn: eventCodeUrn(), actionUrn: eventCodeUrn() } });
  });

  it('an installed client that selects only actionUrn still gets an answer, in the new spelling', async () => {
    const res = await gql('query($r: ID!) { node(ref: $r) { actionUrn } }', ctx(admin.id), { r: entry.id });
    expect(res.errors).toBeUndefined();
    expect(res.data).toEqual({ node: { actionUrn: eventCodeUrn() } });
  });
});

describe('#3669 ActionRegisterIndexEntry: eventCodeUrn, and actionUrn as its deprecated alias', () => {
  it('both fields carry the hrn:eventcode spelling and are equal', async () => {
    const res = await gql(
      'query($a: ID!, $g: ID) { actionRegisterIndex(appRef: $a, agentRef: $g) { entries { code eventCodeUrn actionUrn } } }',
      ctx(admin.id), { a: app.id, g: team.id },
    );
    expect(res.errors).toBeUndefined();
    expect(res.data).toEqual({
      actionRegisterIndex: { entries: [{ code: CODE, eventCodeUrn: eventCodeUrn(), actionUrn: eventCodeUrn() }] },
    });
  });
});

describe('#3669 SDL: actionUrn is deprecated on both types, eventCodeUrn is not', () => {
  it('introspection marks the alias deprecated and names its replacement', async () => {
    const q = `{ node: __type(name: "Node") { fields(includeDeprecated: true) { name isDeprecated deprecationReason } }
      entry: __type(name: "ActionRegisterIndexEntry") { fields(includeDeprecated: true) { name isDeprecated deprecationReason } } }`;
    const res = await gql(q, ctx(admin.id));
    expect(res.errors).toBeUndefined();
    for (const t of ['node', 'entry'] as const) {
      const fields = (res.data as any)[t].fields as Array<{ name: string; isDeprecated: boolean; deprecationReason: string | null }>;
      const alias = fields.find((f) => f.name === 'actionUrn');
      const field = fields.find((f) => f.name === 'eventCodeUrn');
      expect(field, `${t}.eventCodeUrn`).toMatchObject({ isDeprecated: false });
      expect(alias, `${t}.actionUrn`).toMatchObject({ isDeprecated: true });
      expect(alias!.deprecationReason).toContain('eventCodeUrn');
    }
  });
});
