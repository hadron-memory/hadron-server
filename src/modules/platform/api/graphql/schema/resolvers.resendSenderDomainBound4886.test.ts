/**
 * #4886 — `ResendSender.domainVerified` bounds its repeated lookups: per-request coalescing plus a
 * short per-sender TTL (Holger, 2026-11-25, answer 2). The per-read gate is NOT cached: every caller
 * passes `isOrgMemberOrAdmin` in its own request before any cached answer is served
 * (hrn:node:hadronmemory.com:specs:cor:int:030:01).
 */
import { ApolloServer } from '@apollo/server';
import { buildSchema, type GraphQLObjectType } from 'graphql';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { encryptResendApiKey, RESEND_DOMAIN_VERIFIED_TTL_MS, clearResendDomainVerifiedCacheForTests } from '../../../lib/resendSenders.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

const DOMAIN = 'acme.example';
let org: { id: string };
let member: { id: string };
let outsider: { id: string };
let fetchMock: ReturnType<typeof vi.fn>;

const ctxFor = (userId: string): Context => ({ db, roles: ['READER'], userId }) as Context;
const answer = (status: string, domain = DOMAIN) =>
  new Response(JSON.stringify({ ok: true, domain, status }), { status: 200, headers: { 'content-type': 'application/json' } });
const apollo = new ApolloServer<Context>({ typeDefs, resolvers });

async function run(query: string, ctx: Context) {
  const res = await apollo.executeOperation({ query }, { contextValue: ctx });
  if (res.body.kind !== 'single') throw new Error('incremental');
  expect(res.body.singleResult.errors ?? []).toEqual([]);
  return res.body.singleResult.data as Record<string, any>;
}

async function makeSender(from = `Acme <agent@${DOMAIN}>`, key = 're_key_4886') {
  return db.resendSender.create({
    data: { id: generateId(), organizationId: org.id, fromAddress: from, apiKeyEncrypted: encryptResendApiKey(key) },
  });
}
const read = (row: unknown, ctx: Context) => (resolvers.ResendSender.domainVerified as any)(row, {}, ctx) as Promise<boolean | null>;

beforeEach(async () => {
  await cleanDb(db);
  clearResendDomainVerifiedCacheForTests();
  org = await db.organization.create({ data: { id: generateId(), name: 'bound-org', urn: 'bound-org' } });
  for (const [n, o] of [['member', org.id], ['outsider', null]] as const) {
    const u = await db.user.create({ data: { id: generateId(), email: `${n}@bound.test`, name: n } });
    if (o) await db.orgMember.create({ data: { id: generateId(), organizationId: o, userId: u.id, role: 'READER' } });
    if (n === 'member') member = u; else outsider = u;
  }
  process.env.RESEND_TOOL_URL = 'http://hadrontool-resend.test:8080';
  fetchMock = vi.fn().mockImplementation(() => Promise.resolve(answer('verified')));
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  delete process.env.RESEND_TOOL_URL;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('#4886 coalescing', () => {
  it('one selection of the same sender several times in a request is ONE lookup', async () => {
    const row = await makeSender();
    const data = await run(
      `{ a: resendSender(ref: "${row.id}") { domainVerified } b: resendSender(ref: "${row.id}") { domainVerified } c: resendSender(ref: "${row.id}") { domainVerified } }`,
      ctxFor(member.id),
    );
    expect([data.a, data.b, data.c]).toEqual(Array(3).fill({ domainVerified: true }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('concurrent reads from two different requests share one in-flight lookup', async () => {
    const row = await makeSender();
    let release: (r: Response) => void = () => {};
    fetchMock.mockImplementation(() => new Promise<Response>((r) => { release = r; }));
    const p1 = read(row, ctxFor(member.id));
    const p2 = read(row, ctxFor(member.id));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    release(answer('verified'));
    expect(await Promise.all([p1, p2])).toEqual([true, true]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('#4886 short per-sender TTL', () => {
  it('a second request inside the TTL is served without a lookup; one past it looks again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const row = await makeSender();
    expect(await read(row, ctxFor(member.id))).toBe(true);
    fetchMock.mockImplementation(() => Promise.resolve(answer('unverified')));
    vi.advanceTimersByTime(RESEND_DOMAIN_VERIFIED_TTL_MS - 1);
    expect(await read(row, ctxFor(member.id))).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2);
    expect(await read(row, ctxFor(member.id))).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('the TTL is short: at most two minutes', () => {
    expect(RESEND_DOMAIN_VERIFIED_TTL_MS).toBeGreaterThan(0);
    expect(RESEND_DOMAIN_VERIFIED_TTL_MS).toBeLessThanOrEqual(120_000);
  });

  it('a changed from address or key is a new entry: the cached answer is not served for it', async () => {
    const row = await makeSender();
    expect(await read(row, ctxFor(member.id))).toBe(true);
    fetchMock.mockImplementation(() => Promise.resolve(answer('unverified', 'beta.example')));
    const newFrom = { ...row, fromAddress: 'Acme <a@beta.example>' };
    expect(await read(newFrom, ctxFor(member.id))).toBe(false);
    const newKey = { ...row, apiKeyEncrypted: encryptResendApiKey('re_other') };
    await read(newKey, ctxFor(member.id));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('entries are per sender: a second sender is looked up, never answered from the first', async () => {
    const a = await makeSender();
    const other = await db.organization.create({ data: { id: generateId(), name: 'o2', urn: 'o2' } });
    await db.orgMember.create({ data: { id: generateId(), organizationId: other.id, userId: member.id, role: 'READER' } });
    const b = await db.resendSender.create({
      data: { id: generateId(), organizationId: other.id, fromAddress: `Acme <agent@${DOMAIN}>`, apiKeyEncrypted: encryptResendApiKey('re_key_4886') },
    });
    await read(a, ctxFor(member.id));
    await read(b, ctxFor(member.id));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('a failed lookup (null) is cached for the TTL too, so a failing tool is not hammered', async () => {
    const row = await makeSender();
    fetchMock.mockImplementation(() => Promise.resolve(new Response('{}', { status: 502 })));
    expect(await read(row, ctxFor(member.id))).toBeNull();
    expect(await read(row, ctxFor(member.id))).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('#4886 the gate is judged per request, before any cached answer', () => {
  it('a cached answer is never served to a caller outside the org, and a refused caller adds no lookup', async () => {
    const row = await makeSender();
    expect(await read(row, ctxFor(member.id))).toBe(true);
    expect(await read(row, ctxFor(outsider.id))).toBeNull();
    expect(await read(row, { db, appId: 'x' } as Context)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a refused caller does not warm the cache for a later member', async () => {
    const row = await makeSender();
    expect(await read(row, ctxFor(outsider.id))).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await read(row, ctxFor(member.id))).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a decrypt fault is thrown each time and never cached as a state', async () => {
    const row = await makeSender();
    const bad = { ...row, apiKeyEncrypted: 'not-ciphertext' };
    await expect(read(bad, ctxFor(member.id))).rejects.toThrow();
    await expect(read(bad, ctxFor(member.id))).rejects.toThrow();
  });
});

describe('#4886 SDL states the bound', () => {
  it('the description names the TTL in seconds and no longer says never cached', () => {
    const f = (buildSchema(typeDefs as unknown as string).getType('ResendSender') as GraphQLObjectType).getFields().domainVerified;
    const d = f.description ?? '';
    expect(d).toContain(`${RESEND_DOMAIN_VERIFIED_TTL_MS / 1000} seconds`);
    expect(d).not.toMatch(/never\s+cached/i);
  });
});
