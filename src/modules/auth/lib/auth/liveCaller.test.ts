/**
 * #6153: `liveCaller` lives in `auth` (moved from `team/lib/tickers/`, where it had no test of its own). It answers
 * the caller as the database knows them now: roles read from the user row, never from the credential; no roles under
 * impersonation; null when the user is gone; no request memo carried over; and its read on the transaction client
 * when one is given.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import type { AuthRequest } from './authRequest.js';
import type { ImpersonationContext } from './impersonation.js';
import { liveCaller } from './liveCaller.js';

type Larger = AuthRequest & { transport?: 'mcp'; memoryReadCache?: Map<string, boolean> };

let user: { id: string };
const IMPERSONATION = {} as ImpersonationContext;

beforeEach(async () => {
  await cleanDb(db);
  user = await db.user.create({
    data: { id: generateId(), githubId: 615301, githubUsername: 'live-caller', handle: 'live-caller', roles: ['READER'] },
    select: { id: true },
  });
});

describe('liveCaller', () => {
  it('reads the roles from the user row, whatever the credential said', async () => {
    // The credential is older than a demotion: it still says ADMIN.
    const stale = await liveCaller<Larger>({ db, userId: user.id, roles: ['ADMIN'] });
    expect(stale?.roles).toEqual(['READER']);
    // And older than a promotion.
    await db.user.update({ where: { id: user.id }, data: { roles: ['READER', 'ADMIN'] } });
    const promoted = await liveCaller<Larger>({ db, userId: user.id, roles: ['READER'] });
    expect(promoted?.roles).toEqual(['READER', 'ADMIN']);
  });

  it('gives an impersonated caller no platform roles, even when the row has them', async () => {
    await db.user.update({ where: { id: user.id }, data: { roles: ['ADMIN'] } });
    const live = await liveCaller<Larger>({ db, userId: user.id, roles: ['ADMIN'], impersonation: IMPERSONATION });
    expect(live?.roles).toEqual([]);
    expect(live?.impersonation).toBe(IMPERSONATION);
  });

  it('answers null for a deleted user and for a user with no row', async () => {
    await db.user.update({ where: { id: user.id }, data: { deletedAt: new Date() } });
    expect(await liveCaller<Larger>({ db, userId: user.id, roles: ['ADMIN'] })).toBeNull();
    expect(await liveCaller<Larger>({ db, userId: generateId(), roles: ['ADMIN'] })).toBeNull();
  });

  it('drops every request memo and keeps the other fields of the context it was given', async () => {
    const ctx: Larger = { db, userId: user.id, roles: ['ADMIN'], transport: 'mcp', memoryReadCache: new Map([['m', true]]) };
    const live = await liveCaller(ctx);
    expect(Object.keys(live!).sort()).toEqual(['db', 'roles', 'transport', 'userId']);
    expect(live).not.toBe(ctx);
    // The request's own context is untouched.
    expect(ctx.roles).toEqual(['ADMIN']);
    expect(ctx.memoryReadCache?.get('m')).toBe(true);
    // Its own type comes back: a caller holding the larger context needs no cast.
    const back: Larger = live!;
    expect(back.transport).toBe('mcp');
  });

  it('a caller with no user (an App key) comes back without memos and with its roles as given, and no user is read', async () => {
    const reads: unknown[] = [];
    const counting = { user: { findUnique: async (args: unknown) => { reads.push(args); return null; } } } as unknown as AuthRequest['db'];
    const live = await liveCaller<Larger>({ db: counting, appId: 'app-1', memoryReadCache: new Map() });
    expect(live).toEqual({ db: counting, appId: 'app-1' });
    expect(reads).toEqual([]);
  });

  it('reads the user on the transaction client when one is given, and binds the copy to it', async () => {
    await db.$transaction(async (tx) => {
      // Visible only inside this transaction: a read on the pooled client would still see USER.
      await tx.user.update({ where: { id: user.id }, data: { roles: ['ADMIN'] } });
      const live = await liveCaller<Larger>({ db, userId: user.id, roles: ['READER'] }, tx);
      expect(live?.roles).toEqual(['ADMIN']);
      expect(live?.db).toBe(tx);
      expect((await liveCaller<Larger>({ db, userId: user.id, roles: ['READER'] }))?.roles).toEqual(['READER']);
    });
  });
});
