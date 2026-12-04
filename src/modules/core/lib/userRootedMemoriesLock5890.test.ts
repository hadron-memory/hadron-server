/**
 * #5890 (follow-up to #5683): `lockUserRootedMemories` takes the user's promoted private memories `FOR UPDATE OF m`,
 * and the handle-rename and account-merge cascades write their alias and rewrite from those ids
 * (hrn:node:hadronmemory.com:hadron-server:findings:rename-cascade-two-statements-race-5671). These pins hold the lock
 * on both callers: between the lock and the rewrite, a second connection's `FOR UPDATE NOWAIT` on the promoted row is
 * refused with 55P03 (lock_not_available). Dropping `FOR UPDATE OF m` makes both probes succeed.
 * Modelled on `resolvers.promotionUserRoot5671.test.ts` (the organization arm's lock pin).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { renameOwnerNamespacedUrns } from '../../platform/lib/ownerUrnRename.js';
import { mergeOwnerNamespacedUrns } from '../../platform/lib/mergeOwnerNamespacedUrns.js';

const ORG = 'lock5890.test';
let orgId: string;

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { name: 'Lock', urn: ORG } })).id;
});

/** A user holding `handle`, with a #5671 promoted-shaped memory (organization-owned, private) rooted under it. */
async function promotedFor(handle: string) {
  const principal = await db.principal.create({ data: { name: handle, kind: 'user', status: 'active' } });
  const user = await db.user.create({ data: { id: generateId(), handle, principalId: principal.id } });
  const memory = await db.memory.create({ data: { name: 'diary', urn: `${handle}:diary`, organizationId: orgId, class: 'private', userId: user.id } });
  return { user, memory };
}

/**
 * Try to take the row lock from a second connection: 'locked' when Postgres refuses with 55P03 (lock_not_available),
 * 'free' when the lock was taken. Any other error is rethrown, so a connection or query failure keeps its diagnostics.
 */
const tryLockFromAnotherConnection = (memoryId: string): Promise<'locked' | 'free'> =>
  db.$queryRaw`SELECT id FROM memories WHERE id = ${memoryId} FOR UPDATE NOWAIT`.then(
    () => 'free' as const,
    (e: unknown) => {
      if (String((e as Error)?.message).includes('55P03')) return 'locked' as const;
      throw e;
    },
  );

const urnOf = async (id: string) => (await db.memory.findUniqueOrThrow({ where: { id } })).urn;

describe('#5890 the promoted memories stay locked from the decision to the rewrite', () => {
  it('a handle rename: the row is locked after its alias is written and before its URN is rewritten', async () => {
    const { user, memory } = await promotedFor('before5890');
    let aliasWritten = false;
    let beforeAlias: 'locked' | 'free' | undefined;
    let beforeRewrite: 'locked' | 'free' | undefined;
    await db.$transaction(async (tx) => {
      const paused = new Proxy(tx, {
        get(target, property) {
          if (property !== '$executeRaw') return Reflect.get(target, property);
          return async (strings: TemplateStringsArray, ...values: unknown[]) => {
            const sql = strings.join('?');
            const promotedSet = values.some((v) => Array.isArray(v) && v.includes(memory.id));
            // The first write that consumes the locked set (its alias INSERT): the row is already locked here, so the
            // lock covers the decision and the alias write, not only the rewrite (blind seat on PR #6006, F1).
            if (promotedSet && sql.includes('INSERT INTO urn_aliases') && beforeAlias === undefined) {
              beforeAlias = await tryLockFromAnotherConnection(memory.id);
            }
            // The rewrite of the promoted set: probe again, after its alias write and before the UPDATE runs.
            if (promotedSet && /^\s*UPDATE memories/.test(sql) && beforeRewrite === undefined) {
              expect(aliasWritten).toBe(true);
              beforeRewrite = await tryLockFromAnotherConnection(memory.id);
            }
            const written = await target.$executeRaw(strings, ...values);
            if (promotedSet && sql.includes('INSERT INTO urn_aliases')) aliasWritten = true;
            return written;
          };
        },
      });
      await renameOwnerNamespacedUrns(paused, user.id, 'before5890', 'after5890');
    }, { timeout: 30_000 });
    // 55P03 lock_not_available at both points: a concurrent writer of this row waits for the rename instead of slipping in.
    expect({ beforeAlias, beforeRewrite }).toEqual({ beforeAlias: 'locked', beforeRewrite: 'locked' });
    expect(await urnOf(memory.id)).toBe('after5890:diary');
    // The alias the cascade wrote maps the old address to the new one.
    expect(await db.urnAlias.findMany({ where: { entityId: memory.id }, select: { urn: true, replacedByUrn: true } }))
      .toEqual([{ urn: 'before5890:diary', replacedByUrn: 'after5890:diary' }]);
  }, 60_000);

  it('an account merge: the row is locked when the merge re-roots it', async () => {
    const { user: source, memory } = await promotedFor('source5890');
    const target = await db.user.create({ data: { id: generateId(), handle: 'target5890' } });
    let refusal: 'locked' | 'free' | undefined;
    await db.$transaction(async (tx) => {
      const paused = new Proxy(tx, {
        get(txTarget, property) {
          const value = Reflect.get(txTarget, property);
          if (property !== 'memory') return value;
          return new Proxy(value, {
            get(delegate, method) {
              if (method !== 'update') return Reflect.get(delegate, method);
              return async (args: { where: { id?: string } }) => {
                // The promoted row's re-root, the merge's first write that consumes the locked set (its alias follows the
                // update): probe once, before the UPDATE runs.
                if (args.where.id === memory.id && refusal === undefined) refusal = await tryLockFromAnotherConnection(memory.id);
                return delegate.update(args as never);
              };
            },
          });
        },
      });
      await mergeOwnerNamespacedUrns(paused, { sourceUserId: source.id, targetUserId: target.id, targetHandle: 'target5890', sourceHandle: 'source5890' });
    }, { timeout: 30_000 });
    // 55P03 lock_not_available.
    expect(refusal).toBe('locked');
    expect(await urnOf(memory.id)).toBe('target5890:diary');
  }, 60_000);
});
