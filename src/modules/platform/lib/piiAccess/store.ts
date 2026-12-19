/**
 * #6321: the writes and reads of an App's personal-data list, its reviewers and its access record. Callers are already
 * judged (`access.ts`) and input is already checked (`input.ts`). No write sets `recordedAt`: the database does.
 */
import type { Prisma, PiiAccessRecord } from '../../../../generated/prisma/index.js';
import type { Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { canSeeUserPersonalFieldsMany } from '../../../auth/lib/auth/userVisibility.js';
import type { PiiActor } from './access.js';
import { badInput, GAP_CLOCK_SKEW_MS, type PiiAccessEntry, type PiiAccessListEntry } from './input.js';

type Db = Context['db'];

/** One settings change of an App at a time. Advisory, taken before any row lock (`withAuthorizedTx`'s `afterAnchors`). */
export async function lockPiiSettings(tx: Prisma.TransactionClient, appId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`pii-access-settings:${appId}`}, 0))`;
}

export async function readList(db: Pick<Db, 'appPiiAccessList'>, appId: string): Promise<{ appId: string; revision: number; entries: PiiAccessListEntry[] }> {
  const row = await db.appPiiAccessList.findUnique({ where: { appId }, select: { revision: true, entries: true } });
  return { appId, revision: row?.revision ?? 0, entries: (row?.entries ?? []) as unknown as PiiAccessListEntry[] };
}

/** Replace the whole list; the change is itself a row of the record. Under {@link lockPiiSettings}. */
export async function replaceList(tx: Prisma.TransactionClient, appId: string, entries: PiiAccessListEntry[], actorUserId: string) {
  const json = entries as unknown as Prisma.InputJsonValue;
  const { revision } = await tx.appPiiAccessList.upsert({
    where: { appId }, create: { appId, entries: json }, update: { entries: json, revision: { increment: 1 } }, select: { revision: true },
  });
  await tx.piiAccessRecord.create({ data: { appId, kind: 'LIST_CHANGE', actorUserId, listRevision: revision, settings: json } });
  return { appId, revision, entries };
}

/** Replace the whole set of reviewers; the change is itself a row of the record. Under {@link lockPiiSettings}. */
export async function replaceReviewers(tx: Prisma.TransactionClient, appId: string, userIds: string[], actorUserId: string): Promise<void> {
  await tx.appSecurityReviewer.deleteMany({ where: { appId } });
  await tx.appSecurityReviewer.createMany({ data: userIds.map((userId) => ({ appId, userId })) });
  await tx.piiAccessRecord.create({ data: { appId, kind: 'REVIEWERS_CHANGE', actorUserId, settings: userIds } });
}

/**
 * Append one entry under its actor.
 *
 * A GAP row's times are the host's (only the host saw the missed accesses). A last time more than
 * {@link GAP_CLOCK_SKEW_MS} ahead of the database clock is a fast host clock, not a refusal: the row is stored with the time
 * lowered to the database's, and the first time with it when it would lie after. Nothing missed can be later than the post
 * that reports it, so the lowered time is a true bound, and no stored row claims a time after it was recorded
 * (hadron-cli#4001; the draft rule "Gaps are recorded, never silent"). A refused gap row is lost: the host drops it.
 * The count and the structural checks (`input.ts`) are unchanged.
 */
export async function appendEntry(tx: Prisma.TransactionClient, appId: string, entry: PiiAccessEntry, actor: PiiActor) {
  if (entry.kind === 'ACCESS') {
    const { revision } = await readList(tx, appId);
    if (entry.listRevision > revision) throw badInput('listRevision is newer than the list of this App.');
  } else {
    const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
    if (entry.gapLastAt.getTime() > now.getTime() + GAP_CLOCK_SKEW_MS) {
      entry = { ...entry, gapLastAt: now, gapFirstAt: entry.gapFirstAt > now ? now : entry.gapFirstAt };
    }
  }
  return tx.piiAccessRecord.create({ data: { appId, ...entry, ...actor }, select: { id: true, recordedAt: true } });
}

/** One page of the record as this reader sees it, newest first. `after` is the `seq` of the last row already seen. */
export async function readRecords(ctx: Context, appId: string, take: number, after: bigint | null) {
  const found = await ctx.db.piiAccessRecord.findMany({
    where: { appId, ...(after === null ? {} : { seq: { lt: after } }) }, orderBy: { seq: 'desc' }, take: take + 1,
  });
  const page = found.slice(0, take);
  return { items: await withActors(ctx, page), hasMore: found.length > take, endCursor: page.at(-1)?.seq.toString() ?? null };
}

/**
 * One page of the deleted Apps whose record this person may still read and that still has a row, the latest deletion first
 * (#6737). `orgIds` are the organizations they administer now. `after` is the `seq` of the last App already seen.
 */
export async function readDeletedApps(db: Db, userId: string, orgIds: string[], take: number, after: bigint | null) {
  const found = await db.$queryRaw<Array<{ appId: string; name: string; deletedAt: Date; seq: bigint }>>`
    SELECT o.app_id AS "appId", o.app_name AS name, o.deleted_at AS "deletedAt", o.seq
    FROM pii_access_app_owners o
    WHERE (o.owner_user_id = ${userId} OR o.organization_id = ANY(${orgIds}::text[]))
      AND (${after}::bigint IS NULL OR o.seq < ${after}::bigint)
      AND EXISTS (SELECT 1 FROM pii_access_records r WHERE r.app_id = o.app_id)
    ORDER BY o.seq DESC
    LIMIT ${take + 1}::int`;
  const page = found.slice(0, take);
  return { items: page, hasMore: found.length > take, endCursor: page.at(-1)?.seq.toString() ?? null };
}

/**
 * The names of these people as this reader may see them (cor:acl:070:01). Null is the one answer for a name the reader may
 * not see and for a person without one: the handle never stands in, so the two read alike.
 */
export async function visibleNames(ctx: Context, people: ReadonlyArray<{ id: string; name: string | null }>): Promise<Map<string, string | null>> {
  const visible = await canSeeUserPersonalFieldsMany(ctx, people.map((p) => p.id));
  return new Map(people.map((p) => [p.id, visible.has(p.id) ? p.name || null : null]));
}

/** The rows as the log shows them. An account that is gone keeps its id and loses its name. */
async function withActors(ctx: Context, rows: PiiAccessRecord[]) {
  const { db } = ctx;
  const ids = (pick: (r: PiiAccessRecord) => string | null) => [...new Set(rows.map(pick).filter((id): id is string => id !== null))];
  const users = await db.user.findMany({ where: { id: { in: ids((r) => r.actorUserId) }, deletedAt: null }, select: { id: true, name: true } });
  const workers = await db.worker.findMany({ where: { id: { in: ids((r) => r.workerId) } }, select: { id: true, name: true } });
  const person = await visibleNames(ctx, users);
  const worker = new Map(workers.map((w) => [w.id, w.name]));
  return rows.map((r) => ({
    ...r,
    actor: r.workerId !== null
      ? { kind: 'WORKER', id: r.workerId, name: worker.get(r.workerId) ?? null, erased: !worker.has(r.workerId) }
      : { kind: 'PERSON', id: r.actorUserId!, name: person.get(r.actorUserId!) ?? null, erased: !person.has(r.actorUserId!) },
    entries: r.kind === 'LIST_CHANGE' ? r.settings : null,
    reviewerUserIds: r.kind === 'REVIEWERS_CHANGE' ? r.settings : null,
  }));
}
