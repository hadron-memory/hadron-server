/**
 * #5598 (cor:api:140:03) — `skillPlan(input: { memories })` answers a memory the caller cannot open exactly as a
 * missing one. Driven through Apollo with the platform's `formatError`, so what is compared is the wire answer.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { formatGraphQLError } from '../../../../../composition/api/graphql/formatError.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import type { Context as Ctx } from '../../../../core/api/graphql/schema/resolvers.helpers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const { resolvers } = await import('../../../../../composition/api/graphql/schema/resolvers.js');

let api: ApolloServer<Ctx>;
let outsider: Ctx;
let appKey: Ctx;
let orgReader: Ctx;
/** The owner of the other tenant's memories: the positive control. */
let owner: Ctx;
let hidden: Array<{ shape: string; id: string; urn: string }>;
let recordOnly: { id: string; urn: string };
let own: { id: string; urn: string };

const QUERY = `query($m: [String!]) { skillPlan(input: { intent: LINT, memories: $m }) { scanned entries { urn } } }`;

async function ask(c: Ctx, memories: string[], intent: 'LINT' | 'STATUS' = 'LINT') {
  const r = await api.executeOperation(
    { query: QUERY.replace('LINT', intent), variables: { m: memories } },
    // A fresh context per request: the gates memoize on it.
    { contextValue: { ...c } },
  );
  if (r.body.kind !== 'single') throw new Error('unexpected body');
  return r.body.singleResult;
}
const answer = async (c: Ctx, memories: string[], intent?: 'LINT' | 'STATUS') =>
  JSON.stringify(await ask(c, memories, intent));

beforeAll(async () => {
  api = new ApolloServer<Ctx>({ typeDefs, resolvers, formatError: formatGraphQLError, includeStacktraceInErrorResponses: false });
  await api.start();
});
afterAll(async () => {
  await api.stop();
});

beforeEach(async () => {
  await cleanDb(db);
  const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const mkOrg = (name: string) => db.organization.create({ data: { id: generateId(), name, urn: `${name}-${t}` } });
  const mkUser = (githubId: number, name: string) =>
    db.user.create({ data: { id: generateId(), githubId, githubUsername: `${name}-${t}`, handle: `${name}-${t}`, roles: [] } });
  const mine = await mkOrg('c5598-mine');
  const theirs = await mkOrg('c5598-theirs');
  const person = await mkUser(559_801, 'c5598-person');
  const stranger = await mkUser(559_802, 'c5598-stranger');
  const reader = await mkUser(559_803, 'c5598-reader');
  await db.orgMember.create({ data: { organizationId: theirs.id, userId: person.id, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: theirs.id, userId: reader.id, role: 'READER' } });

  const myApp = await db.app.create({ data: { id: generateId(), organizationId: mine.id, name: 'mine', urn: `${mine.urn}:app` } });
  const key = await db.appKey.create({ data: { id: generateId(), appId: myApp.id, keyHash: `c5598-${t}`, keyPreview: 'abcd' } });
  const theirApp = await db.app.create({ data: { id: generateId(), organizationId: theirs.id, name: 'theirs', urn: `${theirs.urn}:app` } });

  const mkMemory = async (shape: string, data: Record<string, unknown>) => {
    const m = await db.memory.create({
      data: { id: generateId(), name: shape, urn: `${theirs.urn}:${shape}`, organizationId: theirs.id, ...data } as never,
    });
    return { shape, id: m.id, urn: m.urn };
  };
  hidden = [
    await mkMemory('personal', { class: 'personal', userId: person.id, ownerUserId: person.id, organizationId: null, urn: `${person.handle}:personal` }),
    await mkMemory('knowledge', { class: 'knowledge', visibility: 'ORGANIZATION' }),
  ];
  // App-scoped knowledge: an org member who is no App member opens its record, never its nodes (#653).
  recordOnly = await mkMemory('app-knowledge', { class: 'knowledge', visibility: 'ORGANIZATION', appId: theirApp.id });
  const m = await db.memory.create({
    data: { id: generateId(), name: 'own', urn: `${mine.urn}:own`, organizationId: mine.id, class: 'knowledge', visibility: 'ORGANIZATION' },
  });
  own = { id: m.id, urn: m.urn };
  await db.orgMember.create({ data: { organizationId: mine.id, userId: stranger.id, role: 'READER' } });

  outsider = { db, userId: stranger.id, roles: ['READER'] } as Ctx;
  appKey = { db, appId: myApp.id, appKeyId: key.id, roles: [], clientId: `app:${myApp.id}` } as unknown as Ctx;
  orgReader = { db, userId: reader.id, roles: ['READER'] } as Ctx;
  owner = { db, userId: person.id, roles: ['READER'] } as Ctx;
});

const ghostUrn = (urn: string) => `${urn}-gone`;

describe('#5598 — an unreadable memory answers as a missing one', () => {
  it.each(['outsider', 'App key'] as const)('%s: by id and by URN, the two answers are byte-identical', async (who) => {
    const c = who === 'outsider' ? outsider : appKey;
    for (const target of hidden) {
      for (const [real, missing] of [[target.id, generateId()], [target.urn, ghostUrn(target.urn)]] as const) {
        for (const intent of ['LINT', 'STATUS'] as const) {
          const got = await answer(c, [real], intent);
          expect(got, `${target.shape} ${intent}`).toBe(await answer(c, [missing], intent));
          expect(JSON.parse(got).errors[0].extensions, target.shape).toEqual({ code: 'MEMORY_NOT_FOUND' });
          for (const value of [target.id, target.urn, real]) expect(got).not.toContain(value);
        }
      }
    }
  });

  it('the owner plans the same memories, so the refusal is the gate and not the fixture', async () => {
    for (const target of hidden) {
      expect((await ask(owner, [target.id])).errors, target.shape).toBeUndefined();
    }
  });

  it('after a readable memory, an unreadable one still answers as a missing one', async () => {
    const got = await answer(outsider, [own.id, hidden[0]!.id]);
    expect(got).toBe(await answer(outsider, [own.id, generateId()]));
    expect(JSON.parse(got).errors[0].extensions).toEqual({ code: 'MEMORY_NOT_FOUND' });
  });

  it('a caller who opens the record but not the content keeps the ordinary denial', async () => {
    // The premise: this caller opens the record.
    const record = await api.executeOperation(
      { query: 'query($r: ID!) { memory(ref: $r) { id } }', variables: { r: recordOnly.id } },
      { contextValue: { ...orgReader } },
    );
    expect(record.body.kind === 'single' && record.body.singleResult.data).toEqual({ memory: { id: recordOnly.id } });
    for (const ref of [recordOnly.id, recordOnly.urn]) {
      expect((await ask(orgReader, [ref])).errors?.[0]?.extensions).toEqual({ code: 'FORBIDDEN' });
    }
    // The same memory is hidden from a caller who cannot open the record.
    expect(await answer(outsider, [recordOnly.id])).toBe(await answer(outsider, [generateId()]));
  });

  it('a readable memory still plans', async () => {
    const got = await ask(outsider, [own.urn]);
    expect(got.errors).toBeUndefined();
    expect(got.data).toEqual({ skillPlan: { scanned: 0, entries: [] } });
  });
});
