/**
 * #6360 — the role task a node write says it followed. `authoredWith` is the only task input (ruling QGE B): a claim
 * that passes is recorded as `updatedUsing`. It is a claim; nothing here proves the task was read or followed.
 *
 * This is apart from the authoring check (`authoringAttestation.ts`, cor:dmo:060:16), which judges a governed node
 * first and alone mints the stamp. Then, on every node, the claim must name a runnable task: for a worker session one
 * in its Agent's effective list (the slot `agentListsTask`), for anyone else one the caller can read (ruling QGF B).
 *
 * A door opts in by running its write inside {@link withTaskUsed}; the authoring seam (`assertAuthoring`) then
 * judges the claim before the first write. A write no door wraps (git sync, a run tool, a platform record) is never
 * checked, refused or warned.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { GraphQLError } from 'graphql';
import type { Prisma, PrismaClient } from '../../../generated/prisma/index.js';
import type { Context } from '../api/graphql/schema/resolvers.helpers.js';
import { isMemoryReadableFresh } from '../api/graphql/schema/resolvers.helpers.js';
import { coreNeeds } from '../needs.js';
import { resolveNodeRef } from './entityRef/nodeRef.js';
import { AmbiguousLegacyUrnError, EntityNotFoundError, UrnNotQualifiedError } from '../../../shared/lib/entityRef/errors.js';
import { currentActor } from '../../../shared/lib/requestActor.js';
import { taskUsedStorage, type TaskUsedScope } from '../../../shared/lib/taskUsedScope.js';

/** `authoredWith` as a write door takes it. `task` may be the literal `none`, with a reason and no revision. */
export interface AuthoredWithInput {
  task: string;
  revision?: number | null;
  reason?: string | null;
}

export const NO_TASK = 'none';
export const TASK_USED_REASON_MAX_LEN = 500;

export type TaskUsedRefusalCode = 'TASK_USED_NOT_IN_LIST' | 'TASK_USED_NONE_NEEDS_REASON' | 'TASK_USED_REQUIRED';

/** Fixed text: no node, memory, Agent or reason (cor:agt:110:02 item 4). */
const REFUSAL_TEXT: Record<TaskUsedRefusalCode, string> = {
  TASK_USED_NOT_IN_LIST: 'authoredWith names no role task you may record.',
  TASK_USED_NONE_NEEDS_REASON: 'authoredWith with task "none" requires a reason.',
  TASK_USED_REQUIRED: 'This write requires authoredWith: the task you followed, or task "none" with a reason.',
};

export class TaskUsedError extends GraphQLError {
  constructor(public readonly code: TaskUsedRefusalCode) {
    super(REFUSAL_TEXT[code], { extensions: { code } });
    this.name = 'TaskUsedError';
  }
}

export type TaskUsedEnforcement = 'accept' | 'warn' | 'refuse';

/** `TASK_USED_ENFORCEMENT`, read per call (ruling QGG B: `warn` from the first deploy). */
export function taskUsedEnforcement(): TaskUsedEnforcement {
  const raw = process.env.TASK_USED_ENFORCEMENT;
  if (raw === undefined || raw === '') return 'warn';
  if (raw === 'accept' || raw === 'warn' || raw === 'refuse') return raw;
  console.warn('[task-used] TASK_USED_ENFORCEMENT is not accept, warn or refuse; using warn');
  return 'warn';
}

/** One door's claim, held for the writes it makes. */
interface TaskUsedState extends TaskUsedScope {
  ctx: Context;
  claim: AuthoredWithInput | null;
  /** A worker session named nothing under `warn`: warned once the write has committed. */
  missing: boolean;
  /** #6652 — the database ids of the transactions that left something to warn about. */
  missingTxIds: string[];
  /** The transaction the claim was last judged in: a retry opens a new one and is judged again (#6360, blind P2). */
  judgedIn: object | null;
}

const badInput = (message: string) => new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT' } });

/** The input's shape, refused before any read. */
function parseClaim(input: AuthoredWithInput | null | undefined): AuthoredWithInput | null {
  if (!input) return null;
  if (input.reason != null && input.reason.length > TASK_USED_REASON_MAX_LEN) {
    throw badInput(`authoredWith.reason is at most ${TASK_USED_REASON_MAX_LEN} characters.`);
  }
  if (input.task === NO_TASK) {
    if (input.revision != null) throw badInput('authoredWith.revision is omitted when task is "none".');
  } else if (!Number.isInteger(input.revision) || (input.revision as number) < 1) {
    throw badInput('authoredWith.revision is required unless task is "none", and is a positive whole number.');
  }
  return input;
}

/** The claim the authoring check compares. `none` is no claim there (cor:dmo:060:17). */
export function attestedClaim(input: AuthoredWithInput | null | undefined): { task: string; revision: number } | null {
  return input && input.task !== NO_TASK && input.revision != null ? { task: input.task, revision: input.revision } : null;
}

export interface NodeWriteWarning {
  /** The GraphQL response key of the mutation; `mcp` for a tool call. */
  path: string;
  /** Who wrote, as the request's binding said at the write: the carrier answers the register for them. */
  workerId: string;
  agentId: string | null;
}

export const TASK_USED_MISSING_CODE = 'node.write.task-used-missing';

const warnings = new WeakMap<Context, NodeWriteWarning[]>();
/** A tool call's own list: a tool builds its resolver contexts itself, so no one context carries its warnings. */
const callWarnings = new AsyncLocalStorage<NodeWriteWarning[]>();

/** Run one tool call and hand back the warnings its committed writes filed. */
export async function collectNodeWriteWarnings<T>(call: () => Promise<T>): Promise<{ result: T; filed: NodeWriteWarning[] }> {
  const filed: NodeWriteWarning[] = [];
  return { result: await callWarnings.run(filed, call), filed };
}

/** The warnings this request's committed writes filed, once: the response carrier takes them. */
export function takeNodeWriteWarnings(ctx: Context): NodeWriteWarning[] {
  const filed = warnings.get(ctx) ?? [];
  warnings.delete(ctx);
  return filed;
}

/**
 * Run one door's write with its claim. The write must reach `assertAuthoring` (or {@link assertTaskUsed}) before it
 * changes a row; the warning is filed only when `write` resolved, so a refused or failed write carries none.
 */
export async function withTaskUsed<T>(
  ctx: Context,
  input: AuthoredWithInput | null | undefined,
  info: { path?: { key: string | number } } | null | undefined,
  write: () => Promise<T>,
): Promise<T> {
  const state: TaskUsedState = { ctx, claim: parseClaim(input), record: null, missing: false, missingTxIds: [], judgedIn: null };
  const result = await taskUsedStorage.run(state, write);
  if (await missingWasCommitted(state)) {
    const key = info?.path?.key;
    const actor = currentActor();
    const filed = callWarnings.getStore() ?? warnings.get(ctx) ?? [];
    filed.push({ path: typeof key === 'string' ? key : 'mcp', workerId: actor.workerId!, agentId: actor.agentId });
    if (!callWarnings.getStore()) warnings.set(ctx, filed);
  }
  return result;
}

/**
 * #6652 — whether a write that named nothing committed. The write having resolved does not say so: a door may carry on
 * past a transaction that rolled back, and with several transactions the last one says nothing about the others. So the
 * database is asked which of them committed. A warning never changes what a call does (cor:agt:110:02): a failed
 * question is logged, and the last judgement stands. A write that rejects warns nothing, whatever committed before it.
 */
async function missingWasCommitted(state: TaskUsedState): Promise<boolean> {
  if (state.missingTxIds.length === 0) return state.missing;
  try {
    const [row] = await state.ctx.db.$queryRaw<Array<{ committed: boolean | null }>>`
      SELECT bool_or(pg_xact_status(id::xid8) = 'committed') AS committed FROM unnest(${state.missingTxIds}::text[]) AS id`;
    return row?.committed === true;
  } catch (error) {
    console.warn('[task-used] could not tell which transactions committed', error);
    return state.missing;
  }
}

/**
 * {@link withTaskUsed} as a resolver: the door's claim is read from its arguments, and a warning is filed under the
 * response key `info` names (`mcp` when a tool calls the resolver).
 */
export function claimingDoor<A, R>(
  claimOf: (args: A) => AuthoredWithInput | null | undefined,
  resolve: (parent: unknown, args: A, ctx: Context) => Promise<R>,
) {
  return (parent: unknown, args: A, ctx: Context, info?: { path?: { key: string | number } }): Promise<R> =>
    withTaskUsed(ctx, claimOf(args), info, () => resolve(parent, args, ctx));
}

/** The claimed task as a live runnable node, or null for every other answer, so a refusal tells them apart to nobody. */
async function runnableTask(tx: Prisma.TransactionClient, ref: string): Promise<{ id: string; memoryId: string; loc: string } | null> {
  let id: string;
  try {
    ({ id } = await resolveNodeRef(tx as PrismaClient, ref));
  } catch (error) {
    if (error instanceof EntityNotFoundError || error instanceof AmbiguousLegacyUrnError || error instanceof UrnNotQualifiedError) return null;
    throw error;
  }
  const node = await tx.node.findFirst({
    where: { id, deletedAt: null, isRunnable: true, memory: { deletedAt: null } },
    select: { id: true, memoryId: true, loc: true },
  });
  return node;
}

const currentState = (): TaskUsedState | undefined => taskUsedStorage.getStore() as TaskUsedState | undefined;

/** What a judged claim leaves: the record a write stamps, or that the writer named nothing and `warn` applies. */
interface ClaimVerdict {
  record: TaskUsedState['record'];
  missing: boolean;
}

/**
 * The judgement itself, on whatever client it is handed. Throws the refusal. No claim: refused under `refuse` for a
 * worker session, else `missing` under `warn`. A claim naming a task the writer may not record is refused under every
 * setting.
 */
async function judgeClaim(tx: Prisma.TransactionClient, state: TaskUsedState): Promise<ClaimVerdict> {
  const { ctx, claim } = state;
  const actor = currentActor();
  const worker = actor.workerId != null;
  if (!claim) {
    const mode = worker ? taskUsedEnforcement() : 'accept';
    if (mode === 'refuse') throw new TaskUsedError('TASK_USED_REQUIRED');
    return { record: null, missing: mode === 'warn' };
  }
  if (claim.task === NO_TASK) {
    if (!claim.reason?.trim()) throw new TaskUsedError('TASK_USED_NONE_NEEDS_REASON');
    return { record: { updatedUsing: null, updatedUsingRevision: null, updatedUsingReason: claim.reason }, missing: false };
  }
  const task = await runnableTask(tx, claim.task);
  const allowed = !!task && (worker
    ? !!actor.agentId && await coreNeeds.use('agentListsTask')(tx, ctx, actor.agentId, task.id)
    : await (ctx.readsAuthorTask ? ctx.readsAuthorTask(tx, task.memoryId, task.loc) : isMemoryReadableFresh(ctx, task.memoryId, tx)));
  if (!allowed) throw new TaskUsedError('TASK_USED_NOT_IN_LIST');
  return { record: { updatedUsing: task!.id, updatedUsingRevision: claim.revision!, updatedUsingReason: claim.reason?.trim() ? claim.reason : null }, missing: false };
}

/**
 * #7040 — judge the door's claim once, up front, before any node is read or written, for a door whose writes are each
 * their own transaction (`updateNodes`). It refuses the whole call with the door's existing code and changes no state: it
 * records nothing to stamp and files no warning (the per-node writes do both, in their own transactions). Outside a door
 * it does nothing. Read-only, on the pooled client; a dry run goes through it too.
 */
export async function judgeTaskUsedAtDoor(ctx: Context): Promise<void> {
  const state = currentState();
  if (!state) return;
  await judgeClaim(ctx.db as unknown as Prisma.TransactionClient, state);
}

/**
 * Judge the door's claim, once per door, in the write's transaction. Throws the refusal; on a pass, sets the record
 * that the database client and the revision snapshot read. Outside a door it does nothing.
 */
export async function assertTaskUsed(tx: Prisma.TransactionClient, opts?: { changesNothing?: boolean }): Promise<void> {
  const state = currentState();
  if (!state || state.judgedIn === tx) return;
  // A new transaction (a deadlock retry, or the next row of a bulk door) is judged afresh: what the last one found may no
  // longer hold, and what it set is not this one's. What the last one left to warn about stays in `missingTxIds` (#6652).
  state.judgedIn = null;
  state.record = null;
  state.missing = false;
  const verdict = await judgeClaim(tx, state);
  state.record = verdict.record;
  state.missing = verdict.missing && !opts?.changesNothing;
  if (state.missing) {
    const [{ id }] = await tx.$queryRaw<[{ id: string }]>`SELECT pg_current_xact_id()::text AS id`;
    state.missingTxIds.push(id);
  }
  state.judgedIn = tx;
}

/**
 * Store a passed claim on a row the write does not otherwise author (an identical save, an edge-only update). Raw SQL,
 * so neither `updatedAt` nor any authored column moves: a claim makes no revision and leaves the stamp.
 */
export async function recordTaskUsed(tx: Prisma.TransactionClient, nodeId: string): Promise<void> {
  const record = currentState()?.record;
  if (!record) return;
  await tx.$executeRaw`UPDATE nodes SET updated_using = ${record.updatedUsing},
    updated_using_revision = ${record.updatedUsingRevision}::int, updated_using_reason = ${record.updatedUsingReason}
    WHERE id = ${nodeId}`;
}
