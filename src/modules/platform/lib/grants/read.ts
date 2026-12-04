/**
 * #3789 (Grants S2a-read; cor:acl:140:05 List, :03 live, :01): the data-layer read of grants for a BOUND WORKER, shared by
 * the GraphQL `grant(ref:)` / `grants` resolvers and the run tool `hadron_list_grants` (#3710), which calls {@link listGrantsForRunAgent} directly and not through the resolver.
 *
 * Who is a reader is decided by the CALLER (the resolver's gate), which hands this module a {@link GrantReader}: a worker and
 * the App it belongs to. This module owns the row scope, and it is the same for every caller:
 *   - the reader's OWN App only (`app_id` is the reader's App; a row of another App naming the worker is absent);
 *   - the rows naming the worker DIRECTLY as holder, plus the rows the worker itself requested that are still PENDING
 *     (never activated, never withdrawn: once activated, the holder's arm decides), plus (#3711, ruling 0255 item 7) every row, in
 *     every state, held by the worker's ROLE AGENT in this App while that agent is installed and licensed here ({@link roleAgentReachedBy},
 *     the reach.ts boundary: never another App's rows, never a base agent's). Rows held by another worker, by a person or by an
 *     App are not listed;
 *   - a soft-deleted App conceals its grants (the join below), whatever the gate upstream concluded.
 * A row that is out of scope is simply absent. No error, no different answer from a missing id, no count that discloses it.
 *
 * The projection is ids and scalars only, with `allows` from S1a's one live function ({@link grantLiveSql}, the database
 * clock) and `state` from the one derivation (#4173, state.ts).
 */
import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { grantLiveSql } from './live.js';
import { grantStateSql, type GrantState } from './state.js';
import { roleAgentReachedBy } from './reach.js';
import { isAgentInstalledAndLicensed } from '../appAgent.js';
import { REASON_NOT_RECORDED, type DepartureReason } from './departure.js';

type Db = PrismaClient | Prisma.TransactionClient;

/** A worker reading its own grants, in the App the worker belongs to. */
export interface GrantReader { appId: string; workerId: string }

export type GrantHolderKind = 'USER' | 'AGENT' | 'WORKER' | 'APP';

export interface GrantView {
  id: string;
  appId: string;
  action: string;
  values: unknown;
  holderKind: GrantHolderKind;
  holderId: string;
  issuerUserId: string | null;
  requestedByUserId: string | null;
  requestedByWorkerId: string | null;
  requestedBySessionId: string | null;
  /** #4175: the agent whose grant request an install copied into this grant; null on every other grant. */
  requestedByAgentId: string | null;
  startsAt: Date | null;
  expiresAt: Date | null;
  maxUses: number | null;
  useCount: number;
  reason: string;
  createdAt: Date;
  activatedAt: Date | null;
  verificationKind: string | null;
  verifiedBy: string | null;
  signatureId: string | null;
  revokedAt: Date | null;
  /** #3711 (V56): the revoker and the holder's departure, filled ONLY on a manager's read ({@link listGrantsForManager}); undefined elsewhere. */
  revokedBy?: string | null;
  holderDepartedAt?: Date | null;
  /**
   * #3709: the owning App's CURRENT stored bare urn (`<root>:<slug>`), selected from the
   * scope's own join so the computed `hrn:grant` URN ({@link composeGrantUrn}) needs no
   * second query. The URN itself is never stored on the row.
   */
  appUrn: string;
  /** Live right now, on the database clock (S1a's definition). */
  allows: boolean;
  /** #4173 (cor:acl:140:03): the lifecycle state, derived from the record by the one derivation ({@link grantStateSql}), never stored. Every audience reads it. */
  state: GrantState;
  /**
   * #4180 (Holger R5, cor:acl:140:03): why the holder went, for a grant its holder ended; null for every other grant. A departure
   * stamped before causes were kept reads {@link REASON_NOT_RECORDED}, never a guess. Every audience that reads the row reads it
   * (Victor's FIT: the spec puts no extra limit on it), unlike the stamp's time, which stays the manager's (V56).
   */
  holderDepartureReason: DepartureReason | typeof REASON_NOT_RECORDED | null;
}

interface Row {
  id: string; app_id: string; app_urn: string; user_id: string | null; agent_id: string | null; worker_id: string | null; grantee_app_id: string | null;
  issuer_user_id: string | null; requested_by_user_id: string | null; requested_by_worker_id: string | null; requested_by_session_id: string | null;
  requested_by_agent_id: string | null;
  action: string; action_values: unknown; starts_at: Date | null; expires_at: Date | null; max_uses: number | null; use_count: number;
  reason: string; created_at: Date; activated_at: Date | null; verification_kind: string | null; verified_by: string | null;
  signature_id: string | null; revoked_at: Date | null; revoked_by: string | null; holder_departed_at: Date | null; allows: boolean; state: GrantState;
  holder_departure_reason: DepartureReason | null;
}

function holderOf(r: Row): { kind: GrantHolderKind; id: string } {
  // chk_grants_exactly_one_holder: exactly one of the four is set.
  if (r.worker_id) return { kind: 'WORKER', id: r.worker_id };
  if (r.agent_id) return { kind: 'AGENT', id: r.agent_id };
  if (r.user_id) return { kind: 'USER', id: r.user_id };
  return { kind: 'APP', id: r.grantee_app_id as string };
}

function view(r: Row, manager = false): GrantView {
  const holder = holderOf(r);
  return {
    ...(manager ? { revokedBy: r.revoked_by, holderDepartedAt: r.holder_departed_at } : {}),
    id: r.id, appId: r.app_id, appUrn: r.app_urn, action: r.action, values: r.action_values, holderKind: holder.kind, holderId: holder.id,
    issuerUserId: r.issuer_user_id, requestedByUserId: r.requested_by_user_id, requestedByWorkerId: r.requested_by_worker_id,
    requestedBySessionId: r.requested_by_session_id, requestedByAgentId: r.requested_by_agent_id, startsAt: r.starts_at, expiresAt: r.expires_at, maxUses: r.max_uses,
    useCount: r.use_count, reason: r.reason, createdAt: r.created_at, activatedAt: r.activated_at, verificationKind: r.verification_kind,
    verifiedBy: r.verified_by, signatureId: r.signature_id, revokedAt: r.revoked_at, allows: r.allows, state: r.state,
    holderDepartureReason: r.holder_departed_at === null ? null : r.holder_departure_reason ?? REASON_NOT_RECORDED,
  };
}

/**
 * The scope, as the FROM/WHERE shared by the list, its count and the by-id read. `roleAgentId` (from {@link roleAgentReachedBy}) adds
 * the rows held by the worker's role agent in this App, in every state; null adds nothing.
 */
function scope(reader: GrantReader, roleAgentId: string | null): Prisma.Sql {
  const agentArm = roleAgentId ? Prisma.sql`OR g.agent_id = ${roleAgentId}` : Prisma.empty;
  return Prisma.sql`FROM grants g JOIN apps a ON a.id = g.app_id AND a.deleted_at IS NULL
    WHERE g.app_id = ${reader.appId}
      AND (g.worker_id = ${reader.workerId}
           OR (g.requested_by_worker_id = ${reader.workerId} AND g.activated_at IS NULL AND g.revoked_at IS NULL)
           ${agentArm})`;
}

const COLUMNS = Prisma.sql`g.id, g.app_id, a.urn AS app_urn, g.user_id, g.agent_id, g.worker_id, g.grantee_app_id, g.issuer_user_id, g.requested_by_user_id,
  g.requested_by_worker_id, g.requested_by_session_id, g.requested_by_agent_id, g.action, g.action_values, g.starts_at, g.expires_at, g.max_uses, g.use_count,
  g.reason, g.created_at, g.activated_at, g.verification_kind,
  -- #3649 slice D (cor:acl:140:08; Anne LOCAL P2-F1 on #3811): verified_by is the signer, a person; once their account is erased
  -- it reads null, as issuer_user_id does, so the sealed id is never echoed. A read-side mapping: the column is not written.
  (SELECT u.id FROM users u WHERE u.id = g.verified_by AND u.deleted_at IS NULL) AS verified_by,
  g.signature_id, g.revoked_at,
  -- #3711: the revoker is a person; an erased account reads null, as issuer_user_id does (read-side mapping, never written).
  (SELECT u.id FROM users u WHERE u.id = g.revoked_by AND u.deleted_at IS NULL) AS revoked_by,
  g.holder_departed_at, g.holder_departure_reason, ${grantLiveSql('g')} AS allows, ${grantStateSql('g')} AS state`;

/** The reader's grants, newest first. `take` 0 is count-only. The caller clamps `take` and `skip`. */
export async function listGrantsForWorker(db: Db, reader: GrantReader, page: { take?: number; skip?: number }): Promise<{ items: GrantView[]; total: number }> {
  const take = page.take ?? 20;
  const skip = page.skip ?? 0;
  const from = scope(reader, await roleAgentReachedBy(db, reader.appId, reader.workerId));
  const [{ n }] = await db.$queryRaw<Array<{ n: bigint }>>(Prisma.sql`SELECT count(*) AS n ${from}`);
  const total = Number(n);
  if (take === 0 || total === 0) return { items: [], total };
  const rows = await db.$queryRaw<Row[]>(Prisma.sql`SELECT ${COLUMNS} ${from} ORDER BY g.created_at DESC, g.id DESC LIMIT ${take} OFFSET ${skip}`);
  return { items: rows.map((r) => view(r)), total };
}

/** A RUN reading its own agent's grants (#3710): the run's App and the Agent the run names (`AppRun.agentId`, required by #3689). */
export interface GrantRunReader { appId: string; agentId: string }

/**
 * #3710 (cor:acl:140:05 "An agent reads its own grants"; ruling 0255 items 20, 20a, 20b; Peter's call on #4598: App-held grants are in): the
 * grants a run holds, in the run's own App, in every state, newest first, through the same projection as the worker's read. "Held" means
 * the run's AGENT in this App (`agent_id`) and the App itself (`grantee_app_id` = this App). The caller (the run tool) judges that this
 * is a run; this module owns the row scope:
 *   - `app_id` is the run's App, so another App's rows are absent, App-held or not. A grant is held by the PAIR (agent, App): the same
 *     agent's grant in another App is absent (20b), and nothing passes down the base-agent chain (20a: only this agent's own rows);
 *   - rows held by a worker or a person are not listed;
 *   - the agent must be installed and licensed in the App (the {@link isAgentInstalledAndLicensed} test, as the reach rule applies it),
 *     judged in the same snapshot as the rows, which also carry the SQL twin of the installation test (`hadron_agent_installed_in_app`);
 *   - a soft-deleted App conceals its grants (the join).
 * The eligibility check, the total and the page are read in ONE RepeatableRead snapshot, so the metadata describes the rows returned and
 * no concurrent uninstall, licence change or insert can split them. A row out of scope is simply absent. `take` 0 is count-only. The caller clamps `take` and `skip`.
 */
export async function listGrantsForRunAgent(db: Db, reader: GrantRunReader, page: { take?: number; skip?: number }): Promise<{ items: GrantView[]; total: number }> {
  // ONE snapshot for the eligibility check, the rows and the total (BLIND P2s on #4598): a client opens a RepeatableRead transaction. A caller
  // already inside one hands its own transaction client, and its isolation is whatever that caller chose: a ReadCommitted transaction would
  // see the eligibility, the total and the page at three different moments, so it is REFUSED (BLIND delta on #4598, Peter #125292), never read.
  const read = (tx: Db) => readRunAgentGrants(tx, reader, page);
  if ('$transaction' in db) return db.$transaction(read, { isolationLevel: 'RepeatableRead' });
  await requireSnapshotIsolation(db);
  return read(db);
}

/** The isolation in effect for the open transaction `db` belongs to must be RepeatableRead or stronger, so one read sees one snapshot. */
async function requireSnapshotIsolation(db: Prisma.TransactionClient): Promise<void> {
  const [{ level }] = await db.$queryRaw<Array<{ level: string }>>(Prisma.sql`SELECT current_setting('transaction_isolation') AS level`);
  if (level !== 'repeatable read' && level !== 'serializable') throw new Error('listGrantsForRunAgent needs a RepeatableRead or Serializable transaction, or a client that opens its own');
}

async function readRunAgentGrants(db: Db, reader: GrantRunReader, page: { take?: number; skip?: number }): Promise<{ items: GrantView[]; total: number }> {
  const take = page.take ?? 20;
  const skip = page.skip ?? 0;
  if (!(await isAgentInstalledAndLicensed(db, reader.appId, reader.agentId))) return { items: [], total: 0 };
  const from = Prisma.sql`FROM grants g JOIN apps a ON a.id = g.app_id AND a.deleted_at IS NULL
    WHERE g.app_id = ${reader.appId} AND (g.agent_id = ${reader.agentId} OR g.grantee_app_id = ${reader.appId})
      AND hadron_agent_installed_in_app(${reader.appId}, ${reader.agentId})`;
  const [{ n }] = await db.$queryRaw<Array<{ n: bigint }>>(Prisma.sql`SELECT count(*) AS n ${from}`);
  const total = Number(n);
  if (take === 0 || total === 0) return { items: [], total };
  const rows = await db.$queryRaw<Row[]>(Prisma.sql`SELECT ${COLUMNS} ${from} ORDER BY g.created_at DESC, g.id DESC LIMIT ${take} OFFSET ${skip}`);
  return { items: rows.map((r) => view(r)), total };
}

const managerAudience = new WeakSet<object>();
/** #3711 (V56): mark a row a MANAGER read. Like the person mark, a mark on the parent object: aliases and fragments cannot bypass it and the shared status load never carries it. */
export function markManagerAudience<T extends object>(row: T): T { managerAudience.add(row); return row; }
export function isManagerAudience(row: object): boolean { return managerAudience.has(row); }

const personAudience = new WeakSet<object>();
/** Mark a row as one a PERSON listed through `myGrants`. A mark on the parent object, so aliases and fragments cannot bypass it and the shared per-request status load never carries it. */
export function markPersonAudience<T extends object>(row: T): T { personAudience.add(row); return row; }
export function isPersonAudience(row: object): boolean { return personAudience.has(row); }

/** One grant by id, null when it is absent or out of scope (the same answer for both). */
export async function getGrantForWorker(db: Db, reader: GrantReader, id: string): Promise<GrantView | null> {
  const from = scope(reader, await roleAgentReachedBy(db, reader.appId, reader.workerId));
  const rows = await db.$queryRaw<Row[]>(Prisma.sql`SELECT ${COLUMNS} ${from} AND g.id = ${id}`);
  return rows[0] ? view(rows[0]) : null;
}

/**
 * #3800 (cor:acl:140:05 List, ruling 0255 item 8): a PERSON's own grants. The rows naming the person DIRECTLY as holder
 * (`user_id`), in every App and Org and every state (pending, active, revoked, expired, spent), newest first. Never a row the
 * person only issued or requested for someone else, never another holder's. Membership of the App's Org is NOT a condition
 * (leaving an Org is not a departure under cor:acl:140:03). The row is ids and scalars, and each item is marked
 * ({@link markPersonAudience}) so the one nested field that reaches another tenant's person, `Grant.signatureStatus`'s
 * signature list (signer handle/URN, passkey label), is withheld from this audience (gate call, #3800 P2-2). A soft-deleted App
 * conceals its grants.
 */
export async function listGrantsForPerson(db: Db, userId: string, page: { take?: number; skip?: number }): Promise<{ items: GrantView[]; total: number }> {
  const take = page.take ?? 20;
  const skip = page.skip ?? 0;
  const from = Prisma.sql`FROM grants g JOIN apps a ON a.id = g.app_id AND a.deleted_at IS NULL WHERE g.user_id = ${userId}`;
  const [{ n }] = await db.$queryRaw<Array<{ n: bigint }>>(Prisma.sql`SELECT count(*) AS n ${from}`);
  const total = Number(n);
  if (take === 0 || total === 0) return { items: [], total };
  const rows = await db.$queryRaw<Row[]>(Prisma.sql`SELECT ${COLUMNS} ${from} ORDER BY g.created_at DESC, g.id DESC LIMIT ${take} OFFSET ${skip}`);
  return { items: rows.map((r) => markPersonAudience(view(r))), total };
}

/**
 * #3711 (cor:acl:140:05 List, ruling 0253 item 4, V56): every grant of ONE App, in every state, newest first, for whoever manages
 * it. WHO may call is the caller's gate (the resolver judges `managesApp` as a person); this module owns the row scope: the
 * App's own rows only, a soft-deleted App concealing its grants as everywhere. Each item carries the audit facts (revoker,
 * the holder's departure) and is marked ({@link markManagerAudience}) so its nested signature list is the manager's.
 */
export async function listGrantsForManager(db: Db, appId: string, page: { take?: number; skip?: number }): Promise<{ items: GrantView[]; total: number }> {
  const take = page.take ?? 20;
  const skip = page.skip ?? 0;
  const from = Prisma.sql`FROM grants g JOIN apps a ON a.id = g.app_id AND a.deleted_at IS NULL WHERE g.app_id = ${appId}`;
  const [{ n }] = await db.$queryRaw<Array<{ n: bigint }>>(Prisma.sql`SELECT count(*) AS n ${from}`);
  const total = Number(n);
  if (take === 0 || total === 0) return { items: [], total };
  const rows = await db.$queryRaw<Row[]>(Prisma.sql`SELECT ${COLUMNS} ${from} ORDER BY g.created_at DESC, g.id DESC LIMIT ${take} OFFSET ${skip}`);
  return { items: rows.map((r) => markManagerAudience(view(r, true))), total };
}

/**
 * One grant of the App by id, null when absent or in another App. `asManager` (required, so a caller must choose) true is a manager's read (the audit facts and the
 * manager audience mark); false is the plain record with neither and with the signature list withheld (the person mark), for an issuer or requester who does not manage the App.
 */
export async function getGrantForManager(db: Db, appId: string, id: string, asManager: boolean): Promise<GrantView | null> {
  const rows = await db.$queryRaw<Row[]>(Prisma.sql`SELECT ${COLUMNS} FROM grants g JOIN apps a ON a.id = g.app_id AND a.deleted_at IS NULL
    WHERE g.app_id = ${appId} AND g.id = ${id}`);
  if (!rows[0]) return null;
  // A non-manager (the issuer, a requester who no longer manages the App) reads the PERSON projection: the signature list stays withheld, as
  // myGrants withholds it (V56; Dorian F1 and Riana P2-2 on 91002379).
  return asManager ? markManagerAudience(view(rows[0], true)) : markPersonAudience(view(rows[0]));
}
