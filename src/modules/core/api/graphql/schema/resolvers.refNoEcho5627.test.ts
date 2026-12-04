/**
 * #5627 (cor:api:140:01, "Typed errors"): a refusal for a user reference never quotes the value the caller typed, in its message or its
 * extensions. Codes are unchanged (NOT_FOUND, BAD_USER_INPUT); the message may name the label and the expected shape.
 * Covers `resolveGranteeId` (the memory-share doors) and the shared helper's ambiguity arm, in its paired and required forms and through the
 * organization-member door. The not-found arm of the shared helper (`refArgNotFoundError`) and `UserNotFoundError` were already fixed text
 * (#5168); both are pinned here as siblings, the latter also raw through the formatter.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { formatGraphQLError } from '../../../../../composition/api/graphql/formatError.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { AmbiguousUserRefError, UserNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { resolveRefArg, resolveRequiredRefArg } from './resolvers.helpers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const M = resolvers.Mutation as any;
const MARK = 'zq5627marker';

/** Run a call that must reject with a GraphQLError and return it. */
async function refused(p: Promise<unknown>): Promise<GraphQLError> {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(GraphQLError); return e as GraphQLError; }
  throw new Error('expected a refusal');
}
const carries = (e: GraphQLError) => JSON.stringify({ message: e.message, extensions: e.extensions }).toLowerCase().includes(MARK);

const ambiguous = async (_db: unknown, ref: string): Promise<{ id: string }> => { throw new AmbiguousUserRefError(`${ref}`); };
const notFound = async (_db: unknown, ref: string): Promise<{ id: string }> => { throw new UserNotFoundError(`${ref}`); };

describe('#5627 shared helper: the ambiguity arm names the label, never the value', () => {
  const ref = `Alice-${MARK}@x.com`;
  it('paired form', async () => {
    const e = await refused(resolveRefArg(db, ambiguous, { ref, label: 'user' }));
    expect(e.extensions.code).toBe('BAD_USER_INPUT');
    expect(e.message).toMatch(/^userRef matches more than one account/);
    expect(carries(e)).toBe(false);
  });
  it('required form', async () => {
    const e = await refused(resolveRequiredRefArg(db, ambiguous, { ref, label: 'user' }));
    expect(e.extensions.code).toBe('BAD_USER_INPUT');
    expect(e.message).toMatch(/^userRef matches more than one account/);
    expect(carries(e)).toBe(false);
  });
  it('the paired form with the deprecated id spelling does not relay it either', async () => {
    const e = await refused(resolveRefArg(db, ambiguous, { id: ref, label: 'user' }));
    expect(e.extensions.code).toBe('BAD_USER_INPUT');
    expect(e.message).toMatch(/^userRef matches more than one account/);
    expect(carries(e)).toBe(false);
  });
});

describe('#5627 siblings: the not-found arm (#5168) never relays the value either', () => {
  const ref = `nobody-${MARK}@nowhere.example`;
  it('paired form: NOT_FOUND, fixed text', async () => {
    const e = await refused(resolveRefArg(db, notFound, { ref, label: 'user' }));
    expect(e.extensions.code).toBe('NOT_FOUND');
    expect(e.message).toBe('No match for userRef.');
    expect(carries(e)).toBe(false);
  });
  it('required form: NOT_FOUND, fixed text', async () => {
    const e = await refused(resolveRequiredRefArg(db, notFound, { ref, label: 'user' }));
    expect(e.extensions.code).toBe('NOT_FOUND');
    expect(e.message).toBe('No match for userRef.');
    expect(carries(e)).toBe(false);
  });
  it('a UserNotFoundError that reaches the formatter raw carries no value', () => {
    const original = new UserNotFoundError(ref);
    expect(original.message.toLowerCase()).not.toContain(MARK);
    const wrapped = new GraphQLError(original.message, { originalError: original });
    const out = formatGraphQLError({ message: wrapped.message, extensions: { code: 'INTERNAL_SERVER_ERROR' } }, wrapped);
    expect(out.extensions?.code).toBe('USER_NOT_FOUND');
    expect(JSON.stringify(out).toLowerCase()).not.toContain(MARK);
  });
});

describe('#5627 an AmbiguousUserRefError that reaches the formatter raw (Vera condition 2)', () => {
  it('its own message and the wire error carry no value', () => {
    const original = new AmbiguousUserRefError(`Alice-${MARK}@x.com`);
    expect(original.message.toLowerCase()).not.toContain(MARK);
    const wrapped = new GraphQLError(original.message, { originalError: original });
    const out = formatGraphQLError({ message: wrapped.message, extensions: { code: 'INTERNAL_SERVER_ERROR' } }, wrapped);
    expect(JSON.stringify(out).toLowerCase()).not.toContain(MARK);
  });
});

describe('#5627 doors', () => {
  let org: { id: string };
  let owner: { id: string };
  const asOwner = (): Context => ({ db, userId: owner.id, roles: ['READER'] });
  const upper = `Dup-${MARK}@Example.com`;
  beforeEach(async () => {
    await cleanDb(db);
    org = (await createDbOrgAndGraph(db, { orgName: 'noecho-org', graphName: 'noecho/repo', visibility: 'ORGANIZATION' })).org;
    owner = await db.user.create({ data: { id: generateId(), githubId: 5627, githubUsername: 'noecho-owner', roles: ['READER'] } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'OWNER' } });
    await db.user.create({ data: { id: generateId(), handle: `dupa-${generateId().slice(-6)}`, email: upper, roles: ['READER'] } });
    await db.user.create({ data: { id: generateId(), handle: `dupb-${generateId().slice(-6)}`, email: upper.toLowerCase(), roles: ['READER'] } });
  });

  it('createMemoryShare, ambiguous granteeRef: BAD_USER_INPUT, fixed text', async () => {
    const mem = await M.createMemory(null, { name: 'noecho', memoryClass: 'personal' }, asOwner());
    const e = await refused(M.createMemoryShare(null, { memoryRef: mem.id, granteeRef: upper.toUpperCase(), role: 'reader' }, asOwner()));
    expect(e.extensions.code).toBe('BAD_USER_INPUT');
    expect(e.message).toMatch(/^granteeRef matches more than one account/);
    expect(carries(e)).toBe(false);
  });

  it('createMemoryShare, unknown granteeRef: NOT_FOUND, fixed text', async () => {
    const mem = await M.createMemory(null, { name: 'noecho2', memoryClass: 'personal' }, asOwner());
    const e = await refused(M.createMemoryShare(null, { memoryRef: mem.id, granteeRef: `nobody-${MARK}@nowhere.example`, role: 'reader' }, asOwner()));
    expect(e.extensions.code).toBe('NOT_FOUND');
    expect(e.message).toBe('No user matches granteeRef.');
    expect(carries(e)).toBe(false);
  });

  it('addOrgMember, ambiguous userRef: BAD_USER_INPUT, fixed text', async () => {
    const e = await refused(M.addOrgMember(null, { orgRef: org.id, userRef: upper.toUpperCase(), role: 'READER' }, asOwner()));
    expect(e.extensions.code).toBe('BAD_USER_INPUT');
    expect(e.message).toMatch(/^userRef matches more than one account/);
    expect(carries(e)).toBe(false);
  });
});
