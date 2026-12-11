/**
 * #6153 (slice T of the `auth` pilot): `withoutRequestCaches` is generic over the context it is given. These pins
 * hold what the copy holds, and that its TYPE says the same: no `*Cache` key and no symbol key. The reviews of the
 * first two heads found the return type promising fields the copy does not hold.
 */
import { describe, expect, it } from 'vitest';
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import { type AuthRequest, withoutRequestCaches } from './authRequest.js';

const db = { marker: 'pooled' } as unknown as PrismaClient;
const tx = { marker: 'transaction' } as unknown as Prisma.TransactionClient;

describe('withoutRequestCaches', () => {
  type Larger = AuthRequest & { transport?: 'mcp'; memoryReadCache?: Map<string, boolean>; appRowCache?: Map<string, unknown> };
  const larger: Larger = { db, userId: 'u1', roles: ['ADMIN'], transport: 'mcp', memoryReadCache: new Map([['m', true]]), appRowCache: new Map() };

  it('drops every key that ends in Cache and keeps every other field, on a copy', () => {
    const copy = withoutRequestCaches(larger);
    expect(Object.keys(copy).sort()).toEqual(['db', 'roles', 'transport', 'userId']);
    expect(copy).not.toBe(larger);
    expect(copy.db).toBe(db);
    expect(larger.memoryReadCache?.get('m')).toBe(true);
  });

  it('binds the copy to the transaction client when one is given', () => {
    const copy = withoutRequestCaches(larger, tx);
    expect(copy.db).toBe(tx);
    expect(larger.db).toBe(db);
    expect(Object.keys(copy).some((k) => k.endsWith('Cache'))).toBe(false);
  });

  it('gives a context whose memos are all optional back as its own type', () => {
    const back: Larger = withoutRequestCaches(larger);
    expect(back.transport).toBe('mcp');
  });

  it('does not type the copy as holding a memo the context required', () => {
    type Requires = AuthRequest & { rosterCache: Map<string, string> };
    const requires: Requires = { db, rosterCache: new Map() };
    const copy = withoutRequestCaches(requires);
    // @ts-expect-error the copy has no `rosterCache`: the function removed it, and the type says so.
    const back: Requires = copy;
    expect('rosterCache' in back).toBe(false);
  });

  it('does not type the copy as holding a symbol-keyed field: the copy is built from string keys', () => {
    const marker = Symbol('marker');
    type Marked = AuthRequest & { [marker]: string };
    const marked: Marked = { db, userId: 'u1', [marker]: 'present' };
    const copy = withoutRequestCaches(marked);
    // @ts-expect-error the copy has no symbol-keyed field: `Object.entries` does not copy one, and the type says so.
    const read: string = copy[marker];
    expect(read).toBeUndefined();
    expect(Object.getOwnPropertySymbols(copy)).toEqual([]);
    expect(copy.userId).toBe('u1');
  });
});
