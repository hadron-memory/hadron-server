/**
 * #5858 — follow-up pins to #5797 (`Memory.canSeeShares` / `Memory.shares`, both decided by `callerMayReadShares`; cor:dmo:060:08,
 * Proposed; cor:acl:010:02). Tests only: what either field answers is unchanged.
 *   1. a PRIVATE memory owned by the caller answers false, as a full parent and as a partial `{ id }` parent (kills the mutant that drops
 *      the non-personal class checks; it survived all seven #5797 pins);
 *   2. the owner of an UNSHARED personal memory: `canSeeShares` true, `shares` empty (kills a `shares.length > 0` derivation);
 *   3. one operation through the executable schema selects both fields: data AND errors asserted;
 *   5. a partial-parent lookup that rejects propagates as an error from both fields; it is never read as "false".
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const M = resolvers.Memory as any;
const ctx = (over: Partial<Context> = {}): Context => ({ db, roles: ['READER'], ...over });

let owner: { id: string };
let grantee: { id: string };
let shared: { id: string; class: string; userId: string | null };
let unshared: { id: string; class: string; userId: string | null };
let privateMem: { id: string; class: string; userId: string | null };

beforeEach(async () => {
  await cleanDb(db);
  const sfx = generateId().slice(-8);
  const mkUser = (p: string) => db.user.create({ data: { id: generateId(), handle: `${p}5858-${sfx}`, githubUsername: `${p}5858-${sfx}`, roles: ['READER'] } });
  owner = await mkUser('o');
  grantee = await mkUser('g');
  const mk = (cls: 'personal' | 'private', name: string) =>
    db.memory.create({ data: { id: generateId(), ownerUserId: owner.id, name, urn: `t5858-${name}-${generateId()}`, class: cls, userId: owner.id } });
  shared = await mk('personal', 'shared');
  unshared = await mk('personal', 'unshared');
  privateMem = await mk('private', 'private');
  await db.memoryShare.create({ data: { memoryId: shared.id, granteeId: grantee.id, grantorId: owner.id, role: 'reader' } });
});

describe('#5858 item 1: a private memory owned by the caller', () => {
  it('as a full parent: canSeeShares false and shares empty', async () => {
    const c = ctx({ userId: owner.id });
    expect(privateMem.class).toBe('private');
    expect(privateMem.userId).toBe(owner.id);
    expect(await M.canSeeShares(privateMem, {}, c)).toBe(false);
    expect(await M.shares(privateMem, {}, c)).toEqual([]);
  });
  it('as a partial parent { id } (class and userId fetched): canSeeShares false and shares empty', async () => {
    const c = ctx({ userId: owner.id });
    expect(await M.canSeeShares({ id: privateMem.id }, {}, c)).toBe(false);
    expect(await M.canSeeShares({ id: privateMem.id, userId: owner.id }, {}, c)).toBe(false);
    expect(await M.shares({ id: privateMem.id }, {}, c)).toEqual([]);
  });
});

describe('#5858 item 2: the owner of an unshared personal memory', () => {
  it('canSeeShares true while shares is empty (the field is not derived from the list)', async () => {
    const c = ctx({ userId: owner.id });
    expect(await M.shares(unshared, {}, c)).toEqual([]);
    expect(await M.canSeeShares(unshared, {}, c)).toBe(true);
    expect(await M.canSeeShares({ id: unshared.id }, {}, c)).toBe(true);
  });
});

describe('#5858 item 3: through the executable schema', () => {
  const server = new ApolloServer<Context>({ typeDefs, resolvers });
  const run = async (ref: string, c: Context) => {
    const res = await server.executeOperation(
      { query: 'query($ref: ID!) { memory(ref: $ref) { id canSeeShares shares { role grantee { id } } } }', variables: { ref } },
      { contextValue: c },
    );
    if (res.body.kind !== 'single') throw new Error('unexpected incremental result');
    return res.body.singleResult;
  };
  it('the owner reads canSeeShares true and the share list; the owner of an unshared memory true and []', async () => {
    const c = ctx({ userId: owner.id });
    const a = await run(shared.id, c);
    expect(a.errors).toBeUndefined();
    expect(a.data).toEqual({ memory: { id: shared.id, canSeeShares: true, shares: [{ role: 'reader', grantee: { id: grantee.id } }] } });
    const b = await run(unshared.id, c);
    expect(b.errors).toBeUndefined();
    expect(b.data).toEqual({ memory: { id: unshared.id, canSeeShares: true, shares: [] } });
  });
  it('a grantee reads canSeeShares false and an empty list', async () => {
    const r = await run(shared.id, ctx({ userId: grantee.id }));
    expect(r.errors).toBeUndefined();
    expect(r.data).toEqual({ memory: { id: shared.id, canSeeShares: false, shares: [] } });
  });
});

describe('#5858 item 5: a rejected partial-parent lookup', () => {
  it('propagates as an error from canSeeShares and from shares (never read as false); a full parent does no lookup', async () => {
    const failing = new Error('lookup failed (#5858 stub)');
    const findUnique = vi.fn().mockRejectedValue(failing);
    const c = ctx({ userId: owner.id, db: { ...db, memory: { ...db.memory, findUnique } } as any });
    await expect(M.canSeeShares({ id: shared.id }, {}, c)).rejects.toBe(failing);
    await expect(M.shares({ id: shared.id }, {}, c)).rejects.toBe(failing);
    expect(findUnique).toHaveBeenCalledTimes(2);
    findUnique.mockClear();
    expect(await M.canSeeShares(privateMem, {}, c)).toBe(false);
    expect(findUnique).not.toHaveBeenCalled();
  });
});
