import type { Prisma } from '../../../../generated/prisma/index.js';
import { LIVE_ORG_MEMBERSHIP } from '../auth/liveOrgMembership.js';
import { acquireAdvisoryKeySet } from '../../../../shared/lib/lockSet.js';
import { ownerId, ownerType, type OwnerRef } from '../owner.js';
import { ownerDefaultLimit } from './defaults.js';
import { OwnerLimitReachedError } from './errors.js';
import { OWNER_LIMIT_KEYS, type OwnerLimitKey } from './keys.js';

/** The one comparison the write and the `dryRun` preview share: adding `amount` to `used` would pass `limit`. */
const exceedsLimit = (used: bigint, amount: bigint, limit: bigint): boolean => used + amount > limit;

/** The `owner_limits` predicate of an owner. */
export const ownerLimitWhere = (owner: OwnerRef) =>
  'organizationId' in owner ? { organizationId: owner.organizationId } : { ownerUserId: owner.userId };

/** The limit in force: the owner's row (a null value lifts the default), else the default of the owner's type, else null (no limit). */
export const effectiveOwnerLimit = (owner: OwnerRef, key: OwnerLimitKey, row: { limitValue: bigint | null } | null): bigint | null =>
  row ? row.limitValue : ownerDefaultLimit(ownerType(owner), key);

async function readLimit(tx: Pick<Prisma.TransactionClient, 'ownerLimit'>, owner: OwnerRef, key: OwnerLimitKey): Promise<bigint | null> {
  const row = await tx.ownerLimit.findFirst({ where: { ...ownerLimitWhere(owner), key }, select: { limitValue: true } });
  return effectiveOwnerLimit(owner, key, row);
}

/**
 * Serialize on (owner, key) until the transaction ends. Several keys are locked in the order of their RESOLVED hash pairs, not of their
 * names: name order does not order hashed advisory keys, and two sets could deadlock (#1214). The prefix keeps these keys apart from the
 * `(memoryId, loc)` pairs `core` locks in the same two-argument lock space (`shared/lib/lockSet.ts`); a hash collision only delays.
 */
export async function lockOwnerLimitKeys(tx: Prisma.TransactionClient, owner: OwnerRef, keys: readonly OwnerLimitKey[]): Promise<void> {
  const domain = `owner-limit:${ownerType(owner)}:${ownerId(owner)}`;
  await acquireAdvisoryKeySet(tx, keys.map((key) => ({ domain, key })));
}

/**
 * Refuse with `OWNER_LIMIT_REACHED` when `owner` has no room for `amount` more of `key` (#5009).
 *
 * Call it inside the writing transaction and BEFORE the write, as the LAST lock the door takes (after its subtree and authority locks), so
 * two doors cannot take them in opposite orders. A door that needs several keys takes `lockOwnerLimitKeys` for all of them first and then
 * calls this once per key. Where no limit applies it costs one indexed lookup: no lock and no count. No read, export, update or delete
 * path may call it.
 *
 * Isolation: READ COMMITTED is the intended one, because each statement after the lock wait then sees what the lock holder committed.
 * REPEATABLE READ is a programming error and throws a plain Error: its snapshot predates the wait. SERIALIZABLE is admitted, and there a
 * stale count is caught (40001, the caller's own retry decides) only against other SERIALIZABLE writers; a door that races a
 * READ COMMITTED door on the same key must therefore be READ COMMITTED too.
 *
 * `caller` is the person whose act this is, and null for an unattended writer. A door running under impersonation or for a headless run
 * passes null: the refusal then names no owner and no number.
 */
export async function requireOwnerHeadroom(
  tx: Prisma.TransactionClient,
  { owner, key, amount = 1n, caller, alreadyWritten = 0n }: {
    owner: OwnerRef; key: OwnerLimitKey; amount?: bigint; caller: { userId: string } | null;
    /**
     * #5015: how many of `amount` this transaction has ALREADY written, and so are in the count. Every door that judges
     * after a counted write must pass it, or those rows count twice: the GitHub sync (its net is known only at the end), a
     * merge batch (its rows are re-homed first) and the first createRevision (its parent). A refusal rolls the
     * transaction back. Never more than `amount`.
     */
    alreadyWritten?: bigint;
  },
): Promise<void> {
  if (amount < 0n) throw new Error('requireOwnerHeadroom: amount must not be negative');
  if (alreadyWritten < 0n || alreadyWritten > amount) throw new Error('requireOwnerHeadroom: alreadyWritten must be between 0 and amount');
  // Adding nothing is never refused, also for an owner already over the limit.
  if (amount === 0n) return;
  if ((await readLimit(tx, owner, key)) === null) return;
  const [{ isolation }] = await tx.$queryRaw<Array<{ isolation: string }>>`SELECT current_setting('transaction_isolation') AS isolation`;
  if (isolation === 'repeatable read') {
    throw new Error('requireOwnerHeadroom must not run under REPEATABLE READ: the snapshot predates the lock wait');
  }
  await lockOwnerLimitKeys(tx, owner, [key]);
  // Again after the wait: a setOwnerLimits that held this lock may have changed or lifted the limit.
  const limit = await readLimit(tx, owner, key);
  if (limit === null) return;
  const used = await OWNER_LIMIT_KEYS[key].count(tx, owner);
  if (exceedsLimit(used - alreadyWritten, amount, limit)) {
    throw new OwnerLimitReachedError({ key, owner, limit, callerCanManageOwner: await canManageOwner(tx, owner, caller) });
  }
}

/**
 * One door, several keys (#5016): a clone of an Agent adds an Agent and its nodes, a transfer adds a memory and its nodes. Every key
 * that has a limit is locked FIRST, in resolved hash order (`lockOwnerLimitKeys`), and then checked one by one, so the door takes no
 * second owner-limit lock after a first. A zero amount is skipped; a key with no limit is neither locked nor counted.
 */
export async function requireOwnerHeadroomMany(
  tx: Prisma.TransactionClient,
  { owner, checks, caller }: { owner: OwnerRef; checks: ReadonlyArray<{ key: OwnerLimitKey; amount: bigint }>; caller: { userId: string } | null },
): Promise<void> {
  const active: Array<{ key: OwnerLimitKey; amount: bigint }> = [];
  for (const c of checks) {
    if (c.amount < 0n) throw new Error('requireOwnerHeadroomMany: amount must not be negative');
    if (c.amount !== 0n && (await readLimit(tx, owner, c.key)) !== null) active.push(c);
  }
  if (active.length === 0) return;
  await lockOwnerLimitKeys(tx, owner, active.map((c) => c.key));
  for (const c of active) await requireOwnerHeadroom(tx, { owner, key: c.key, amount: c.amount, caller });
}

/**
 * What a preview may say (#5016): the refusals a write of these amounts would meet right now, in the caller's own form, WITHOUT a lock
 * and without writing. The write itself still goes through `requireOwnerHeadroomMany`; this answers a `dryRun` only.
 */
export async function ownerHeadroomRefusals(
  db: Prisma.TransactionClient,
  { owner, checks, caller }: { owner: OwnerRef; checks: ReadonlyArray<{ key: OwnerLimitKey; amount: bigint }>; caller: { userId: string } | null },
): Promise<OwnerLimitReachedError[]> {
  const out: OwnerLimitReachedError[] = [];
  for (const c of checks) {
    if (c.amount <= 0n) continue;
    const limit = await readLimit(db, owner, c.key);
    if (limit === null) continue;
    if (exceedsLimit(await OWNER_LIMIT_KEYS[c.key].count(db, owner), c.amount, limit)) {
      out.push(new OwnerLimitReachedError({ key: c.key, owner, limit, callerCanManageOwner: await canManageOwner(db, owner, caller) }));
    }
  }
  return out;
}

/** The caller is the limited person, or a live OWNER or ADMIN of the limited organization. A platform role alone does not count. */
async function canManageOwner(
  tx: Pick<Prisma.TransactionClient, 'orgMember'>,
  owner: OwnerRef,
  caller: { userId: string } | null,
): Promise<boolean> {
  if (!caller) return false;
  if ('userId' in owner) return caller.userId === owner.userId;
  const member = await tx.orgMember.findFirst({
    where: { organizationId: owner.organizationId, userId: caller.userId, role: { in: ['OWNER', 'ADMIN'] }, ...LIVE_ORG_MEMBERSHIP },
    select: { userId: true },
  });
  return member !== null;
}
