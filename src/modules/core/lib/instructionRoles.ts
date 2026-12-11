/**
 * #5485 (Holger, 2026-11-28; the Proposed lines of cor:dmo:020:04 and cor:api:090:02) — the instruction role
 * families, and the task role family.
 *
 * The platform holds two classes of content: knowledge, which is inert, and instructions for an LLM, which act.
 * Node type `system` is the instruction class and the ROLE names the kind. The kinds are these families, listed
 * once here, in `core`; the boot-prompt predicates of #5453 live in `platform`'s `lib/bootPrompt.ts`.
 *
 * A task is still the runnable capability: `isRunnable` is what makes a node a task for role rules, running and
 * governance. The `task` role is added BESIDE it and removes or weakens no `isRunnable` check. The database holds
 * one direction only: a task-family role implies runnable (`chk_nodes_task_role_runnable`).
 */

import { GraphQLError } from 'graphql';
import { Prisma } from '../../../generated/prisma/index.js';

/** The role of a task: the base of the family. */
export const TASK_ROLE = 'task';
/** The role of a task that stands for a role: what `role-task` was called before #5485. */
export const TASK_ROLE_ROLE = 'task.role';
/** The role clients wrote for a role task before #5485. The migration renames every runnable row that carries it. */
export const LEGACY_ROLE_TASK_ROLE = 'role-task';
/** The role of a process, and the base of its family (cor:dmo:020:06). */
export const PROCESS_ROLE = 'process';
/** The node type of every instruction node in an Agent system memory or install memory (stage 1 of the retype). */
export const INSTRUCTION_NODE_TYPE = 'system';

/**
 * The instruction role families: the ONE list behind the lift of the `system` default (cor:api:090:02). A filter
 * naming one of these, or `isRunnable: true`, is an explicit ask for instructions.
 */
export const INSTRUCTION_ROLE_FAMILIES: readonly string[] = Object.freeze(['task', 'process', 'prompt', 'chatbot']);

/** Whether `role` is `family` or a dotted descendant of it. */
function inFamily(role: string | null | undefined, family: string): boolean {
  return typeof role === 'string' && (role === family || role.startsWith(`${family}.`));
}

/** Whether `role` is in an instruction family (task, process, prompt, chatbot). */
export function isInstructionRole(role: string | null | undefined): boolean {
  return INSTRUCTION_ROLE_FAMILIES.some((family) => inFamily(role, family));
}

/** Whether `role` is the task family: `task` or `task.*`. The database rule keys on exactly this. */
export function isTaskRole(role: string | null | undefined): boolean {
  return inFamily(role, TASK_ROLE);
}

/** Whether `role` is the process family: `process` or `process.*`. */
export function isProcessFamilyRole(role: string | null | undefined): boolean {
  return inFamily(role, PROCESS_ROLE);
}

/**
 * Whether a node filter is an explicit ask for instructions: `isRunnable: true`, or a `role` in an instruction
 * family. Read by `defaultExcludedNodeTypes`, the one function every default site asks.
 */
export function asksForInstructions(filter: { isRunnable?: unknown; role?: unknown } | null | undefined): boolean {
  if (!filter) return false;
  return filter.isRunnable === true || (typeof filter.role === 'string' && isInstructionRole(filter.role));
}

/**
 * What a capture made BEFORE #5485 is written back as: the role `role-task` becomes `task.role`, and, in an Agent
 * system memory (`systemPlacement`), a node typed `task`, or typed `info` with a task or process role, becomes
 * `system`. A capture in today's form, and every other row, comes back as it is. Runs after `modernBootPromptKind`.
 *
 * `isRunnable` is what the capture knew (undefined when it knew nothing, as an Agent snapshot does): a role that
 * is a task role is written only for a node that was a task, and `role-task` was only ever on one.
 */
export function modernTaskKind<T extends { nodeType?: string | null; role?: string | null }>(
  captured: T,
  opts: { isRunnable?: boolean | null; systemPlacement?: boolean } = {},
): T {
  const role = captured.role === LEGACY_ROLE_TASK_ROLE && opts.isRunnable !== false ? TASK_ROLE_ROLE
    : captured.role == null && opts.isRunnable === true ? TASK_ROLE
    : captured.role;
  const isInstruction = isTaskRole(role) || isProcessFamilyRole(role);
  const retype = opts.systemPlacement === true
    && (captured.nodeType === 'task' || (captured.nodeType === 'info' && isInstruction));
  if (role === captured.role && !retype) return captured;
  return { ...captured, role, ...(retype ? { nodeType: INSTRUCTION_NODE_TYPE } : {}) };
}

/**
 * #5485 Ask 1 — the role a TASK DOOR writes, judged on the RESULTING state (the input over the existing row).
 *
 * - A runnable result with no role gets `task`, create OR update (#5489 review, Bindi F4: a node promoted, or one already
 *   runnable and roleless), so what the doors write matches what the migration made of the rows before it. Generic doors
 *   never produce a runnable node (the governed gate refuses one), so this is the task doors' rule only.
 * - A task retired through its door (`isRunnable` cleared, no role named) leaves no task-family role behind. A generic
 *   door does NOT clear it: that write is refused (`assertTaskRoleRunnable`), because a governed role must never disappear
 *   as a side effect of a write that did not name it.
 *
 * `undefined` means "leave the input's role as it is". A role the caller names is never replaced.
 */
export function taskDoorRole(
  mode: 'create' | 'update',
  existing: { role?: string | null; isRunnable?: boolean | null } | null | undefined,
  input: { role?: string | null; isRunnable?: boolean | null },
): string | null | undefined {
  void mode; // both modes judge the same resulting state: a create over a tombstone keeps the tombstone's omitted fields
  const runnable = (input.isRunnable === undefined ? existing?.isRunnable : input.isRunnable) === true;
  const role = input.role === undefined ? (existing?.role ?? null) : input.role;
  if (runnable) return role == null ? TASK_ROLE : undefined;
  return input.role === undefined && isTaskRole(role) ? null : undefined;
}

/** #5489 review (Ella F1, Bob P2): the one refusal for a task-family role on a node that is not runnable. */
export const TASK_ROLE_NOT_RUNNABLE_CODE = 'TASK_ROLE_NOT_RUNNABLE';
export const TASK_ROLE_NOT_RUNNABLE_MESSAGE =
  'A task-family role (task, task.*) is allowed only on a runnable node: set isRunnable true, or give the node another role.';

export function taskRoleNotRunnableError(): GraphQLError {
  return new GraphQLError(TASK_ROLE_NOT_RUNNABLE_MESSAGE, { extensions: { code: TASK_ROLE_NOT_RUNNABLE_CODE } });
}

/**
 * #5489 review — refuse, before any write, a resulting state the database CHECK `chk_nodes_task_role_runnable` would
 * refuse: a task-family role on a row that is not runnable (a comment row is exempt, as in the CHECK). Called by the doors
 * on the state they are about to write; the CHECK stays the net for every other writer and for a race (its violation is
 * mapped to the same refusal at the GraphQL and MCP boundaries: `isTaskRoleRunnableViolation`).
 */
export function assertTaskRoleRunnable(state: { role?: string | null; isRunnable?: boolean | null; nodeType?: string | null }): void {
  if (state.nodeType === 'comment') return;
  if (isTaskRole(state.role) && state.isRunnable !== true) throw taskRoleNotRunnableError();
}

/** The PRIMARY fields of the Postgres error inside a model write's message (the anchored form of mintPrincipal.ts). */
const ENGINE_PRIMARY_ERROR_RE = /PostgresError \{ code: "([0-9A-Z]{5})", message: "((?:[^"\\]|\\.)*)"/;
const TASK_ROLE_CHECK_RE = /\\?["«»]\s*chk_nodes_task_role_runnable\s*\\?["«»]/;

/**
 * #5489 review — true iff `err` is Postgres refusing a row under `chk_nodes_task_role_runnable` (SQLSTATE 23514), in
 * either shape Prisma reports it: a model write's unknown request error carrying the engine's rendering, or a raw
 * statement's P2010 with the SQLSTATE and the server's text in `meta`. Only the primary error is judged, so the
 * constraint name echoed in a detail line or request text proves nothing; anything else stays untyped.
 */
export function isTaskRoleRunnableViolation(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientUnknownRequestError) {
    const primary = ENGINE_PRIMARY_ERROR_RE.exec(err.message);
    return primary !== null && primary[1] === '23514' && TASK_ROLE_CHECK_RE.test(primary[2]);
  }
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2010') {
    const meta = err.meta as { code?: unknown; message?: unknown } | undefined;
    return meta?.code === '23514' && typeof meta.message === 'string' && TASK_ROLE_CHECK_RE.test(meta.message.split('\n', 1)[0]);
  }
  return false;
}

/** #5489 review — the typed refusal or the CHECK violation it stands in for: one test for the MCP doors' catch lists. */
export function isTaskRoleNotRunnableRefusal(err: unknown): boolean {
  return (err instanceof GraphQLError && err.extensions?.code === TASK_ROLE_NOT_RUNNABLE_CODE) || isTaskRoleRunnableViolation(err);
}
