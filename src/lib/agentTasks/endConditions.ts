/**
 * #4856 (Holger's ruling (a), 2026-11-30, relayed by Fiona in team chat #161948; recorded on the issue, comment
 * 7281191580): a task may finish only after the end condition its brief states holds. Two conditions exist, as ruled:
 * the build's PR head is frozen, and its review seats are started. The refusal's shape is Vera's recommendation,
 * Proposed (issue comment 7281346597): judged after the assignee check and before any write; a typed code plus which
 * stated conditions do not hold, naming nothing the caller cannot read.
 *
 * Spec: hrn:node:hadronmemory.com:specs:cor:agt:050:08 and hrn:node:hadronmemory.com:specs:cor:agt:050:02 (today the
 * assignee finishes a started task with no precondition; this adds one), hrn:node:hadronmemory.com:specs:cor:agt:050:10
 * (the short-lived worker, Proposed). Cancel (cor:agt:050:09) and hand-back (cor:agt:050:29) are not judged by it.
 */
import { GraphQLError } from 'graphql';

/** The stored words, in the order a refusal lists them. A new condition is a later change (the issue's Ask). */
export const TASK_END_CONDITIONS = ['pr_frozen', 'seats_started'] as const;
export type StoredTaskEndCondition = (typeof TASK_END_CONDITIONS)[number];

/**
 * #4856: a row's stored conditions as the canonical list: each known word once, in the closed set's order; NULL and
 * unknown words state nothing. The write doors store this form, but the CHECK admits a reordered or repeated list,
 * so every reader (the field, a clone, the finish judge) goes through here.
 */
export function storedEndConditions(stored: readonly string[] | null | undefined): StoredTaskEndCondition[] {
  return TASK_END_CONDITIONS.filter((c) => (stored ?? []).includes(c));
}

/** The GraphQL enum name (`PR_FROZEN`) of a stored word. */
export const endConditionName = (c: StoredTaskEndCondition): string => c.toUpperCase();

/** Convert a GraphQL enum name to its stored word; unknown inputs are refused by the caller. */
export const endConditionFromName = (value: unknown): StoredTaskEndCondition | null =>
  TASK_END_CONDITIONS.find((condition) => endConditionName(condition) === value) ?? null;

/**
 * The refusal of a finish whose stated end conditions do not all hold. `unmet` lists only conditions the task's own
 * brief states, which its assignee can read; no slot, seat, head or worker is named.
 */
export function endConditionUnmet(taskId: string, unmet: readonly StoredTaskEndCondition[]): GraphQLError {
  const names = unmet.map(endConditionName);
  return new GraphQLError(
    `This task's brief states an end condition that does not hold yet: ${names.join(', ')}. `
    + 'It stays started; meet the condition and finish again, or hand the task back.',
    { extensions: { code: 'TASK_END_CONDITION_UNMET', taskId, conditions: names } },
  );
}
