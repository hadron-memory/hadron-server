import type { ActAdmission, ActInstruction, StaffActAdmission } from '../../../platform/lib/auth/instructedAct.js';
import type { FindingCounts } from './findings.js';
/**
 * #1705 — the application writer of `agent_team_events` (cor:agt:050:11).
 * #2644: SQL emits only the fixed empty platform task.released event when
 * its blocker-state transition commits, including physical FK cascades.
 *
 * An event is append-only in the database (prisma/agent-task-invariants.sql),
 * so this module's job is the half the trigger cannot check: what goes into
 * `payload`. Its builders accept ids, counts, outcome words and booleans only,
 * so no message, title, description or summary text can reach the stream
 * (cor:agt:050:11, Proposed: "an event never holds message bodies"). A caller
 * that wants to record something new adds a typed builder here rather than
 * passing a bag through.
 */

import type { Prisma } from '../../../../generated/prisma/index.js';
import { currentActor } from '../../../../shared/lib/requestActor.js';
import { generateId } from '../../../../shared/lib/id.js';
import { toNaiveUtc } from '../../../platform/lib/sessionActivity.js';
import type { PropertiesFingerprint } from './properties.js';
import type { PrProtocolEvent } from './prProtocol.js';
export { PR_EVENT_TYPES } from './prProtocol.js';

/** The task event types T1 writes (cor:agt:050:11; `task.reassigned` is Proposed there). */
export const TASK_EVENT_TYPES = [
  'task.created',
  'task.assigned',
  'task.reassigned',
  'task.started',
  'task.progress',
  'task.finished',
  'task.finding-disposed',
  'task.cancelled',
  // #1754 — the backlog moves (cor:agt:050:02).
  'task.parked',
  'task.ready',
  'task.warning',
  'task.released', 'task.priority', 'task.blocker-added', 'task.blocker-removed',
  'task.edited',
  // #2420 (cor:agt:050:28): a change to the task's own properties, sizes and hashes only.
  'task.properties-changed',
  // #2651 (cor:agt:050:29): a started task handed back by its assignee; the reason code only, never its text.
  'task.handed-back',
  // #4084 (cor:agt:120:02, V87 Proposed): a task's external id released; the payload names the released id.
  'task.external-id-released',
  // #6207 (cor:agt:050:15, "A task waiting on a gate"): a waiting mark set or renewed, and cleared; the end only, never the reason.
  'task.waiting.set',
  'task.waiting.cleared',
] as const;
export type TaskEventType = (typeof TASK_EVENT_TYPES)[number];

/**
 * #1707 — the assignment events the matcher's slice writes (cor:agt:050:11):
 * `assignment.queued` when a task enters the queue (created with no
 * assignee), `assignment.matched` when the platform assigns it
 * (cor:agt:060:06). The matched event IS the assignment's record: the matcher
 * writes no `task.assigned` beside it. `assignment.unassignable` is the
 * stall evaluator's alarm (ALARM_EVENT_TYPES).
 */
export const ASSIGNMENT_EVENT_TYPES = ['assignment.queued', 'assignment.matched'] as const;

/**
 * The events that mark a worker as assigned, for "assigned least recently"
 * (cor:agt:060:06): each carries the new assignee as its subject worker.
 */
export const ASSIGNED_EVENT_TYPES = ['task.assigned', 'task.reassigned', 'assignment.matched'] as const;

/**
 * #3934 (cor:agt:050:02): the events that CLEAR a task's assignee, so whoever held it stops holding it there. A hand-back to the
 * queue is the only writer that does (a park to backlog refuses an assigned task, and a worker cannot be deleted while it holds
 * one). Typed against the event union below, so renaming the event type on the writer side breaks the build here instead of
 * silently desynchronising the reader of the holding stints (`endedAlarmEpisodeInstants`).
 */
export const ASSIGNEE_CLEARED_EVENT_TYPES = ['task.handed-back'] as const satisfies readonly TaskEventPayload['type'][];

/** Passive history must be excluded from EVERY later-event/activity predicate when a kind is added here. */
// #4286: a defect link (review.defect-linked) is a QA fact about the task, not its assignee acting on it, so it never
// clears an assignment or child-end wake (taskWakes.ts).
// #4431: an answer to a question that blocks the task, or its take-back, is a fact about the task (a decider acted on the
// question), never its assignee acting on the task, so neither clears a wake or counts as progress (Vera's draft of
// cor:agt:050:11).
// #4441: a verdict's withdrawal is a fact about a FINISHED seat, recorded by its holder or the coordinator, never its
// assignee working the task, so it never counts as activity or clears a wake.
export const PASSIVE_EVENT_TYPES = ['task.warning', 'task.edited', 'task.properties-changed', 'task.external-id-released', 'review.defect-linked', 'question.answered', 'question.answer-retracted', 'review.verdict.withdrawn'] as const;
/** #2609: only facts already readable by every team-event reader. Assignee state and future codes are excluded. */
export const RECORDED_TASK_WARNING_CODES = ['task.create.no-source', 'task.finish.open-children'] as const;
export type RecordedTaskWarningCode = (typeof RECORDED_TASK_WARNING_CODES)[number];

// #4856: endConditions too. #5910: finishWithChild is an edit like closeSessionWhenDone (cor:agt:050:09), never an assignee's properties write (:28).
export const TASK_EDIT_FIELDS = ['title', 'description', 'tags', 'requirements', 'startBy', 'finishBy', 'closeSessionWhenDone', 'references', 'finishWithChild', 'endConditions'] as const;
export type TaskEditField = typeof TASK_EDIT_FIELDS[number];

/**
 * #2651 (cor:agt:050:29, Proposed details): the closed set of reasons an assignee hands a started task back for, as
 * stored on the task and carried by `task.handed-back`. A code outside it is refused (the resolver, and
 * chk_agent_tasks_hand_back in the database).
 */
export const TASK_HAND_BACK_CODES = ['missing_input', 'cannot_do', 'refused', 'out_of_scope', 'duplicate'] as const;
export type TaskHandBackCode = (typeof TASK_HAND_BACK_CODES)[number];

/** A party to a task: exactly one of a Worker or a User. */
export type TaskParty = { workerId: string; userId?: never; via?: never } | { userId: string; workerId?: never; via?: 'manager' };

/** Who acted: the human credential, and the Worker / Agent the request's session is bound to (#1610). */
export type EventActor = {
  userId: string | null; workerId: string | null; agentId: string | null;
  /** #1756: the headless run that acted. Then the three above are null. */
  runId?: string | null;
  /** #3132 (cor:agt:050:23): the App key that acted (its claim). Then every other actor id is null. */
  appKeyId?: string | null;
};

/** Closed per-type payloads: ids/counts/outcomes and the explicitly prescribed PR reference fields.
 * Task properties and free-form task content never ride these events (cor:agt:050:28).
 */
export type TaskEventPayload =
  | PrProtocolEvent
  | { type: 'task.created'; parentTaskId: string | null; owner: TaskParty; hasAssignee: boolean; /** #2646: the task a clone was made from. */ clonedFromTaskId?: string | null }
  | { type: 'task.assigned'; assignee: TaskParty; closeSessionWhenDone: boolean }
  | { type: 'task.reassigned'; from: TaskParty; to: TaskParty; closeSessionWhenDone: boolean }
  | { type: 'task.warning'; code: RecordedTaskWarningCode }
  | { type: 'task.released' }
  | { type: 'task.priority'; priority: number }
  | { type: 'task.blocker-added' | 'task.blocker-removed'; blockerTaskId: string }
  | { type: 'task.edited'; fields: TaskEditField[] }
  /** #2420: `null` is no properties. Size and SHA-256 of the canonical JSON; never the content (cor:agt:050:28). */
  | { type: 'task.properties-changed'; from: PropertiesFingerprint | null; to: PropertiesFingerprint | null }
  | { type: 'task.started' }
  | { type: 'task.progress' }
  /** #6207: the mark's end and whether it replaced a mark already set; never the reason text (cor:agt:050:11). */
  | { type: 'task.waiting.set'; until: Date; renewed: boolean }
  | { type: 'task.waiting.cleared' }
  | { type: 'task.finding-disposed'; findingId: string; disposition: 'fixed' | 'accepted' | 'deferred' | 'rejected' }
  /**
   * #5910: `finishedByChildTaskId` is set only on a finish the PLATFORM made for a task marked finishWithChild (its actor is
   * {@link PLATFORM_ACTOR}): the direct child whose finish completed it, whose outcome it copied.
   */
  | { type: 'task.finished'; outcome: string; findingCounts?: FindingCounts; finishedByChildTaskId?: string }
  | { type: 'task.cancelled'; fromStatus: 'backlog' | 'pending' | 'started'; openChildCount: number }
  /** #2651: the code only. The optional reason text is on the task row, never here (cor:agt:050:29). */
  | { type: 'task.handed-back'; code: TaskHandBackCode }
  /**
   * #4280 (S12b): a defect found after the PR merged traces to this build task's PR. `defect`
   * is the issue URL as given; `introducedAtHead` a head frozen on this task, or null. Never a readiness input.
   */
  | { type: 'review.defect-linked'; defect: string; introducedAtHead: string | null }
  /**
   * #4431 (Questions S7): a question that blocks this task was answered, or its answer taken back. Ids, the code,
   * the question's revision after the write and its derived state after it: never the answer's option, text or
   * reason (cor:agt:050:11). Only `question.answered` wakes the task's assignee.
   */
  | { type: 'question.answered' | 'question.answer-retracted'; questionId: string; code: string; revision: number; state: string }
  /**
   * #4084 (cor:agt:120:02, V87 Proposed): the external id a release cleared. The id is readable to every reader of the
   * team's events already (it is on the task, under the same read gate, cor:agt:050:21), so naming it discloses nothing
   * new; the team's reconcile pass needs it, because the task no longer holds it.
   */
  | { type: 'task.external-id-released'; externalId: string }
  | { type: 'task.parked' }
  | { type: 'task.ready' }
  | { type: 'assignment.queued' }
  | { type: 'assignment.matched'; assignee: { workerId: string }; family: string; closeSessionWhenDone: boolean };

/** The event actor for the current request: `userId` from the credential, Worker / Agent from #1610. */
export function eventActor(userId: string | null | undefined): EventActor {
  const actor = currentActor();
  return { userId: userId ?? null, workerId: actor.workerId, agentId: actor.agentId };
}

/** A fingerprint is exactly a byte count and a SHA-256 hex digest: nothing else can ride this event (never content). */
function fingerprintJson(f: PropertiesFingerprint | null): Prisma.InputJsonObject | null {
  if (f === null) return null;
  if (!Number.isSafeInteger(f.bytes) || f.bytes < 0 || !/^[0-9a-f]{64}$/.test(f.sha256)) throw new Error('Unsupported properties fingerprint');
  return { bytes: f.bytes, sha256: f.sha256 };
}

function partyJson(p: TaskParty): Prisma.InputJsonObject {
  if (p.workerId) return { workerId: p.workerId };
  // `via: 'manager'` marks a chain entry that is there only because the person managed the App (#1761): it is
  // provenance, so a later demotion cannot turn it into an owner's standing to acknowledge.
  return p.via ? { userId: p.userId as string, via: p.via } : { userId: p.userId as string };
}

/** The stored `payload` for a typed event. Exhaustive over the union, so a new type must be built here. */
function payloadJson(e: TaskEventPayload): Prisma.InputJsonObject {
  switch (e.type) {
    case 'review.scheduled': return { slots: e.slots };
    case 'pr.frozen': return { head: e.head, pullRequest: e.pullRequest };
    case 'review.defect-linked': return { defect: e.defect, introducedAtHead: e.introducedAtHead };
    case 'question.answered':
    case 'question.answer-retracted':
      return { questionId: e.questionId, code: e.code, revision: e.revision, state: e.state };
    case 'review.seat.assigned': return { slot: e.slot, head: e.head, supersedes: e.supersedes };
    case 'review.verdict': return {
      slot: e.slot, head: e.head, verdict: e.verdict, node: e.node, receipt: e.receipt,
      reviewerFamily: e.reviewerFamily, reviewerModel: e.reviewerModel, modelReportedAt: e.modelReportedAt,
    };
    case 'review.verdict.withdrawn': return { slot: e.slot, head: e.head, verdictEventId: e.verdictEventId, verdict: e.verdict, receipt: e.receipt };
    case 'pr.ready': return { head: e.head };
    case 'task.edited':
      if (e.fields.some(f => !(TASK_EDIT_FIELDS as readonly string[]).includes(f))) throw new Error('Unsupported task edit field');
      return { fields: [...new Set(e.fields)] };
    case 'task.properties-changed':
      return { from: fingerprintJson(e.from), to: fingerprintJson(e.to) };
    case 'task.warning':
      if (!(RECORDED_TASK_WARNING_CODES as readonly string[]).includes(e.code)) throw new Error('Unsupported task warning history code');
      return { code: e.code };
    case 'task.created':
      // The owner rides task.created (#1757, cor:agt:050:01): a creator-named
      // owner is visible to the event stream from creation.
      return { parentTaskId: e.parentTaskId, owner: partyJson(e.owner), hasAssignee: e.hasAssignee, ...(e.clonedFromTaskId ? { clonedFromTaskId: e.clonedFromTaskId } : {}) };
    case 'task.assigned':
      return { assignee: partyJson(e.assignee), closeSessionWhenDone: e.closeSessionWhenDone };
    case 'task.reassigned':
      return { from: partyJson(e.from), to: partyJson(e.to), closeSessionWhenDone: e.closeSessionWhenDone };
    case 'task.priority': return { priority: e.priority };
    case 'task.blocker-added':
    case 'task.blocker-removed': return { blockerTaskId: e.blockerTaskId };
    case 'task.released':
    case 'task.started':
    case 'task.progress':
    case 'task.waiting.cleared':
      return {};
    case 'task.waiting.set': return { until: e.until.toISOString(), renewed: e.renewed };
    case 'task.finding-disposed': return { findingId: e.findingId, disposition: e.disposition };
    case 'task.finished':
      return {
        outcome: e.outcome,
        ...(e.findingCounts !== undefined ? { findingCounts: e.findingCounts } : {}),
        ...(e.finishedByChildTaskId !== undefined ? { finishedByChildTaskId: e.finishedByChildTaskId } : {}),
      };
    case 'task.cancelled':
      return { fromStatus: e.fromStatus, openChildCount: e.openChildCount };
    case 'task.handed-back':
      if (!(TASK_HAND_BACK_CODES as readonly string[]).includes(e.code)) throw new Error('Unsupported task hand-back code');
      return { code: e.code };
    case 'task.external-id-released':
      return { externalId: e.externalId };
    case 'task.parked':
    case 'task.ready':
    case 'assignment.queued':
      return {};
    case 'assignment.matched':
      return { assignee: partyJson(e.assignee), family: e.family, closeSessionWhenDone: e.closeSessionWhenDone };
  }
}

/** The worker an event concerns: the (new) assignee when it is a worker. */
function subjectWorkerId(e: TaskEventPayload): string | null {
  if (e.type === 'task.assigned') return e.assignee.workerId ?? null;
  if (e.type === 'task.reassigned') return e.to.workerId ?? null;
  if (e.type === 'assignment.matched') return e.assignee.workerId;
  return null;
}

/**
 * Append one ordinary (non-alarm) task event, inside the caller's transaction
 * so the event and the state change it records commit together.
 */
export async function appendTaskEvent(
  tx: Prisma.TransactionClient,
  args: {
    appId: string; taskId: string; actor: EventActor; event: TaskEventPayload; createdAt?: Date;
    /**
     * #3132 (cor:agt:050:11, rulings:0009): whom the action was for, when the actor (a key or a run) cannot resolve
     * it: recorded as the event's subject, never as its actor. A worker fills `subjectWorkerId` where the event
     * names none of its own; a person fills `subjectUserId`.
     */
    forParty?: TaskParty | null;
  },
): Promise<void> {
  const subject = subjectWorkerId(args.event) ?? args.forParty?.workerId ?? null;
  await tx.agentTeamEvent.create({
    data: {
      appId: args.appId,
      taskId: args.taskId,
      type: args.event.type,
      actorUserId: args.actor.userId,
      actorWorkerId: args.actor.workerId,
      actorAgentId: args.actor.agentId,
      actorRunId: args.actor.runId ?? null,
      actorAppKeyId: args.actor.appKeyId ?? null,
      subjectWorkerId: subject,
      subjectUserId: args.forParty?.userId ?? null,
      payload: payloadJson(args.event),
      ...(args.createdAt ? { createdAt: args.createdAt } : {}),
    },
  });
}

// ── #1706: alarms and availability ─────────────────────────────────────────

/**
 * The alarm types the stall evaluator writes (cor:agt:050:14–:17), one per
 * rule. `assignment.unassignable` is cor:agt:050:17's alarm; T3 writes the
 * ordinary `assignment.queued` / `.matched` events.
 */
/**
 * #4375 (rulings 0270, 0271): the cadence alarm's type, the only one emitted. The alarm watches every lead
 * (src/lib/agentTasks/leads.ts), so the type names the lead.
 */
export const LEAD_CADENCE_EVENT_TYPE = 'alarm.lead-cadence';
/**
 * The type the same alarm was raised under before #4375. Those `agent_team_events` rows are history and are never
 * rewritten, so every place that matches the type reads BOTH ({@link LEAD_CADENCE_EVENT_TYPES}); nothing emits this one.
 */
export const LEGACY_LEAD_CADENCE_EVENT_TYPE = 'alarm.coordinator-cadence';
/** Both spellings of the cadence alarm's type: read both, emit only {@link LEAD_CADENCE_EVENT_TYPE}. */
export const LEAD_CADENCE_EVENT_TYPES = [LEAD_CADENCE_EVENT_TYPE, LEGACY_LEAD_CADENCE_EVENT_TYPE] as const;

/** #5704 / #5867: the relaunch-stuck alarm's type, defined once here (no imports, so every reader of an alarm type can take it). */
export const RELAUNCH_STUCK_EVENT_TYPE = 'alarm.relaunch-stuck' as const;

export const ALARM_EVENT_TYPES = [
  'stall.not-started',
  'stall.no-progress',
  'stall.owner-unreactive',
  'assignment.unassignable',
  // #2648: the finish-by deadline passed with the task neither finished nor cancelled (cor:agt:050:14).
  'stall.finish-by',
  // #2755: a worker gone dark (cor:agt:100:06, Proposed). Task-less; its episode lives in `dark_worker_episodes`.
  'alarm.dark-worker',
  // #2763, renamed by #4375: a lead that stopped assigning while a worker under it was free (cor:agt:050:31). Task-less;
  // its episode lives in `lead_cadence_episodes`. Only the new spelling is an emit type: the legacy one is history that
  // is read ({@link LEAD_CADENCE_EVENT_TYPES}), never written (#4950).
  LEAD_CADENCE_EVENT_TYPE,
  // #2014: a worker's team-chat post refused by the rate limit. Task-less; its episode lives in `post_limit_episodes`.
  'alarm.post-limit',
  // #4231: a worker whose platform starts keep failing (three in an hour). Task-less; its episode lives in `start_failing_episodes`.
  'alarm.start-failing',
  // #5704 (Holger QAI, answer A): a host has reported for longer than the App's `relaunchAlarmMinutes` that it cannot bring
  // a worker back. Task-less; its episode lives in `relaunch_stuck_episodes`.
  RELAUNCH_STUCK_EVENT_TYPE,
  // #4233: a host whose sweep stopped reporting (S10 of #4229). Task-less and workerless; its episode lives in `host_sweep_episodes`.
  'alarm.stale-sweep',
  // #5735: a host that stopped delivering wakes and chat. Task-less and workerless; its episode lives in
  // `host_delivery_episodes`, and its end by an acknowledgement is a `host.delivery-recovered` event.
  'alarm.host-delivery',
  // #3819 slice 1: a family/tier/role combination the platform could not give work to (cor:agt:060:14). Task-less and
  // workerless, with an empty chain; its episode lives in `saturation_episodes`.
  'alarm.saturation',
  // #4531 (cor:agt:050:34, Proposed): the whole team went dark. App-owned, task-less and workerless, with an empty chain; it
  // wakes nobody and cannot be acknowledged. Its episode lives in `team_dark_episodes`; its end is a `team.recovered` event.
  'team.dark',
] as const;
export type AlarmEventType = (typeof ALARM_EVENT_TYPES)[number];

/** The owner chain an alarm is raised with, nearest first (cor:agt:050:18). */
export type AlarmChain = TaskParty[];

/** What an alarm carries: its rule's window, and the ids that locate the stall. Never text. */
export type AlarmPayload = {
  windowMinutes: number;
  /** The assignee the stall concerns (not-started, no-progress, owner-unreactive). */
  assignee?: TaskParty | null;
  /** owner-unreactive: the finished child task whose finish began the episode. */
  childTaskId?: string;
};

/**
 * Append one stall alarm, once per episode (cor:agt:050:13). The episode's key
 * is (app, task, type, episodeStart) under the unique index
 * agent_team_events_episode_app_uniq, so a second insert of the same episode —
 * a re-run, or a concurrent evaluator pass on another instance — does
 * nothing: `ON CONFLICT DO NOTHING`, never a read-then-write. A concurrent
 * insert of the same key waits for the first to commit and then conflicts.
 *
 * Returns the new event's id, or null when the episode already has its alarm.
 * `createdAt` is the evaluator pass's clock; `episodeStart` is the instant of
 * the move that began the condition, so every pass computes the same key.
 */
export async function appendAlarmEvent(
  tx: Prisma.TransactionClient,
  args: {
    appId: string;
    taskId: string;
    type: AlarmEventType;
    episodeStart: Date;
    chain: AlarmChain;
    subjectWorkerId: string | null;
    payload: AlarmPayload;
    createdAt: Date;
  },
): Promise<string | null> {
  const payload: Prisma.InputJsonObject = {
    windowMinutes: args.payload.windowMinutes,
    ...(args.payload.assignee ? { assignee: partyJson(args.payload.assignee) } : {}),
    ...(args.payload.childTaskId ? { childTaskId: args.payload.childTaskId } : {}),
  };
  const chain = args.chain.map(partyJson);
  // Naive-UTC literals: these columns are timestamp WITHOUT time zone
  // (findings:prisma-naive-timestamp-raw-sql).
  const rows = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO agent_team_events
      (id, app_id, type, task_id, subject_worker_id, severity, chain, payload, created_at, episode_start)
    VALUES (
      ${generateId()}, ${args.appId}, ${args.type}, ${args.taskId}, ${args.subjectWorkerId}, 'alarm',
      ${JSON.stringify(chain)}::jsonb, ${JSON.stringify(payload)}::jsonb,
      ${toNaiveUtc(args.createdAt)}::timestamp, ${toNaiveUtc(args.episodeStart)}::timestamp
    )
    ON CONFLICT (app_id, task_id, type, episode_start) DO NOTHING
    RETURNING id`;
  return rows[0]?.id ?? null;
}

/**
 * cor:agt:060:02 / :03 — who set an availability record: cor:agt:060:08's
 * setter classes (`reports-to`, #1759: the worker it reports to, clearing a
 * stall), plus `lapse` (#1766): the platform writing down that an `until`
 * passed (cor:agt:060:02).
 */
export type AvailabilitySetter = 'worker' | 'holder' | 'app-manager' | 'reports-to' | 'stall-rule' | 'host' | 'lapse' | 'context-reset';
/** #2162: `resetting` is written only by the platform's context reset (cor:agt:050:27); no caller sets it. */
export type AvailabilityReason = 'stalled' | 'out-of-tokens' | 'host-down' | 'other' | 'resetting';

/** `availability.changed`: a worker's or a model family's record changed. Words and ids only. */
export type AvailabilityEvent =
  | {
      kind: 'worker';
      workerId: string;
      state: 'available' | 'unavailable';
      reason: AvailabilityReason | null;
      until: Date | null;
      setBy: AvailabilitySetter;
      /** The alarm that made the worker unavailable (cor:agt:060:07). */
      alarmEventId?: string;
      /** #1766: the `until` that passed, when the lapse made the worker available (cor:agt:060:02). */
      lapsedAt?: Date;
      /** #1709: the host whose key set it (`setBy: 'host'`, cor:agt:060:08). */
      hostId?: string;
      /** #2162: the context reset that set or released it (`setBy: 'context-reset'`). */
      resetId?: string;
    }
  | {
      kind: 'family';
      family: string;
      state: 'available' | 'unavailable';
      reason: AvailabilityReason | null;
      until: Date | null;
    };

/** Append one `availability.changed` event in the caller's transaction. */
export async function appendAvailabilityEvent(
  tx: Prisma.TransactionClient,
  args: { appId: string; actor: EventActor; event: AvailabilityEvent; createdAt?: Date },
): Promise<void> {
  const e = args.event;
  const common = { state: e.state, reason: e.reason, until: e.until ? e.until.toISOString() : null };
  const payload: Prisma.InputJsonObject = e.kind === 'worker'
    ? {
        ...common,
        setBy: e.setBy,
        ...(e.alarmEventId ? { alarmEventId: e.alarmEventId } : {}),
        ...(e.lapsedAt ? { lapsedAt: e.lapsedAt.toISOString() } : {}),
        ...(e.hostId ? { hostId: e.hostId } : {}),
        ...(e.resetId ? { resetId: e.resetId } : {}),
      }
    : { ...common, family: e.family };
  await tx.agentTeamEvent.create({
    data: {
      appId: args.appId,
      type: 'availability.changed',
      actorUserId: args.actor.userId,
      actorWorkerId: args.actor.workerId,
      actorAgentId: args.actor.agentId,
      subjectWorkerId: e.kind === 'worker' ? e.workerId : null,
      payload,
      ...(args.createdAt ? { createdAt: args.createdAt } : {}),
    },
  });
}

/** The actor of a platform-made change (the stall evaluator, a lapse): nobody. */
export const PLATFORM_ACTOR: EventActor = { userId: null, workerId: null, agentId: null };

// ── #1707: host registrations ──────────────────────────────────────────────

/** The host events (cor:agt:050:11, Proposed: "host registered, host lost"). */
export const HOST_EVENT_TYPES = ['host.registered', 'host.lost'] as const;
export type HostEventType = (typeof HOST_EVENT_TYPES)[number];

/**
 * Append a host event. Carries the registration's id, the host's token id and
 * a count — never the label, which is free text (cor:agt:050:11).
 */
export async function appendHostEvent(
  tx: Prisma.TransactionClient,
  args: { appId: string; type: HostEventType; registrationId: string; hostId: string; workerCount: number; createdAt: Date },
): Promise<void> {
  await tx.agentTeamEvent.create({
    data: {
      appId: args.appId,
      type: args.type,
      actorUserId: null,
      actorWorkerId: null,
      actorAgentId: null,
      payload: { registrationId: args.registrationId, hostId: args.hostId, workerCount: args.workerCount },
      createdAt: args.createdAt,
    },
  });
}

// ── #5259: the hosts of a team App (hrn:node:hadronmemory.com:specs:cor:agt:070:01) ───────────────────────

/** A host joined to the App, its settings changed, or its removal. */
export const TEAM_HOST_EVENT_TYPES = ['host.joined', 'host.updated', 'host.removed'] as const;
export type TeamHostEventType = (typeof TEAM_HOST_EVENT_TYPES)[number];

/**
 * Append a team-host event in the write's transaction. The host's token id only, and for a join whether it replaced a
 * live key: never the label, which is free text (cor:agt:050:11), and never a key, raw or hashed.
 */
export async function appendTeamHostEvent(
  tx: Prisma.TransactionClient,
  args: { appId: string; type: TeamHostEventType; hostId: string; actorUserId: string | null; actorWorkerId?: string | null; replaced?: boolean; createdAt: Date },
): Promise<void> {
  await tx.agentTeamEvent.create({
    data: {
      appId: args.appId,
      type: args.type,
      actorUserId: args.actorUserId,
      actorWorkerId: args.actorWorkerId ?? null,
      actorAgentId: null,
      payload: { hostId: args.hostId, ...(args.replaced === undefined ? {} : { replaced: args.replaced }) },
      createdAt: args.createdAt,
    },
  });
}

// ── #1709: host operation outcomes ─────────────────────────────────────────

/** A host operation's outcome (cor:agt:070:02: each outcome is also an event). */
export const HOST_OPERATION_EVENT_TYPES = ['host.operation.succeeded', 'host.operation.failed'] as const;
export type HostOperationEventType = (typeof HOST_OPERATION_EVENT_TYPES)[number];

/**
 * Append a host operation's outcome event, in the report's transaction. Ids
 * and the operation's type only: never its arguments (branch and repo names)
 * or the host's failure reason, which is free text the host wrote and stays
 * on the operation row (cor:agt:050:11).
 */
export async function appendHostOperationEvent(
  tx: Prisma.TransactionClient,
  args: { appId: string; type: HostOperationEventType; operationId: string; hostId: string; operationType: string; workerId: string; createdAt: Date },
): Promise<void> {
  await tx.agentTeamEvent.create({
    data: {
      appId: args.appId,
      type: args.type,
      actorUserId: null,
      actorWorkerId: null,
      actorAgentId: null,
      subjectWorkerId: args.workerId,
      payload: { operationId: args.operationId, hostId: args.hostId, operationType: args.operationType },
      createdAt: args.createdAt,
    },
  });
}

// ── #1726: who a worker reports to ─────────────────────────────────────────

/**
 * Who changed a worker's `reportsTo` (#1726), as a word: the worker it
 * reported to, a worker claiming it, its holder, whoever manages the App, the worker's own
 * bind (`startSession`), or the platform clearing it on retirement.
 */
export type ReportsToSetter = 'current' | 'claimant' | 'holder' | 'app-manager' | 'bind' | 'retirement' | 'cast';

/**
 * #2458 (cor:dmo:050:11): append the one `worker.casting` event a change of a worker's agent writes, in the change's
 * own transaction: who, the worker, the old and new agent and role, and the per-worker boot-prompt pointer the change
 * cleared (null when none was set). Ids and role words only.
 */
export async function appendWorkerCastingEvent(
  tx: Prisma.TransactionClient,
  args: {
    appId: string; actor: EventActor; workerId: string;
    fromAgentId: string; toAgentId: string; fromRole: string | null; toRole: string | null;
    clearedBootPromptNodeId: string | null; instruction?: ActInstruction;
  },
): Promise<void> {
  await tx.agentTeamEvent.create({
    data: {
      appId: args.appId,
      type: 'worker.casting',
      actorUserId: args.actor.userId,
      actorWorkerId: args.actor.workerId,
      actorAgentId: args.actor.agentId,
      subjectWorkerId: args.workerId,
      payload: {
        fromAgentId: args.fromAgentId, toAgentId: args.toAgentId, fromRole: args.fromRole, toRole: args.toRole,
        clearedBootPromptNodeId: args.clearedBootPromptNodeId,
        ...(args.instruction ? { instruction: {kind:args.instruction.kind,ref:args.instruction.ref} } : {}),
      },
    },
  });
}

// ── #2766 (S2a of #2483): who staffed or changed the team ──────────────────

/**
 * The member and staffing acts the five doors record (cor:agt:050:11, Proposed). Each is appended in the act's own
 * transaction, after every refusal and before commit, by a person and a worker session alike (`actorWorkerId` is null
 * for a person). Ids and role words only: no name, email, signature, message text or key.
 */
export const STAFFING_EVENT_TYPES = [
  'member.added', 'member.role-changed', 'member.removed', 'worker.cast', 'worker.retired', 'worker.deleted', 'worker.instruction-claimed',
] as const;
export type StaffingEventType = (typeof STAFFING_EVENT_TYPES)[number];

/** The census treats these on the subject as bookkeeping, not use. Instruction-claim subjects occur for no-op retirement and delete previews (#3599). */
export const SELF_BOOKKEEPING_EVENT_TYPES = ['worker.cast', 'worker.retired', 'worker.instruction-claimed'] as const;

async function appendStaffingEvent(
  tx: Prisma.TransactionClient,
  args: { appId: string; actor: EventActor; type: StaffingEventType; subjectWorkerId?: string; payload: Prisma.InputJsonObject },
): Promise<void> {
  await tx.agentTeamEvent.create({
    data: {
      appId: args.appId,
      type: args.type,
      actorUserId: args.actor.userId,
      actorWorkerId: args.actor.workerId,
      actorAgentId: args.actor.agentId,
      subjectWorkerId: args.subjectWorkerId ?? null,
      payload: args.payload,
    },
  });
}

/** `member.added` (a new membership) or `member.role-changed` (an existing member's role changed); nothing for an unchanged role. */
export async function appendMemberSetEvent(
  tx: Prisma.TransactionClient,
  args: { appId: string; actor: EventActor; userId: string; priorRole: string | null; role: string; instruction?: ActInstruction },
): Promise<void> {
  if (args.priorRole === args.role) return;
  if (args.priorRole === null) {
    return appendStaffingEvent(tx, { appId: args.appId, actor: args.actor, type: 'member.added', payload: { userId: args.userId, role: args.role, ...instructionPayload(args.instruction) } });
  }
  return appendStaffingEvent(tx, {
    appId: args.appId, actor: args.actor, type: 'member.role-changed',
    payload: { userId: args.userId, fromRole: args.priorRole, toRole: args.role, ...instructionPayload(args.instruction) },
  });
}

export async function appendMemberRemovedEvent(
  tx: Prisma.TransactionClient,
  args: { appId: string; actor: EventActor; userId: string; role: string; instruction?: ActInstruction },
): Promise<void> {
  await appendStaffingEvent(tx, { appId: args.appId, actor: args.actor, type: 'member.removed', payload: { userId: args.userId, role: args.role, ...instructionPayload(args.instruction) } });
}

export async function appendWorkerCastEvent(
  tx: Prisma.TransactionClient,
  args: { appId: string; actor: EventActor; workerId: string; agentId: string; role: string | null; reportsToWorkerId: string | null; instruction?: ActInstruction },
): Promise<void> {
  await appendStaffingEvent(tx, {
    appId: args.appId, actor: args.actor, type: 'worker.cast', subjectWorkerId: args.workerId,
    payload: { workerId: args.workerId, agentId: args.agentId, role: args.role, reportsToWorkerId: args.reportsToWorkerId, ...instructionPayload(args.instruction) },
  });
}

export async function appendWorkerRetiredEvent(
  tx: Prisma.TransactionClient,
  args: { appId: string; actor: EventActor; workerId: string; instruction?: ActInstruction },
): Promise<void> {
  await appendStaffingEvent(tx, { appId: args.appId, actor: args.actor, type: 'worker.retired', subjectWorkerId: args.workerId, payload: { workerId: args.workerId, ...instructionPayload(args.instruction) } });
}

export async function appendWorkerDeletedEvent(
  tx: Prisma.TransactionClient,
  args: { appId: string; actor: EventActor; workerId: string; instruction?: ActInstruction },
): Promise<void> {
  // The id rides the payload only: a `subject_worker_id` naming a worker that no longer exists is refused by the
  // worker-reference fence (#1162), and this event is written after the row is gone.
  await appendStaffingEvent(tx, { appId: args.appId, actor: args.actor, type: 'worker.deleted', payload: { workerId: args.workerId, ...instructionPayload(args.instruction) } });
}

// ── #3125 S1 (V43): who changed the App's properties ─────────────────────

/**
 * `app.properties-changed` (cor:agt:050:11): appended in the `setAppProperties` write's own transaction, after every
 * refusal and before commit, only when the object changed. The payload names the changed TOP-LEVEL keys, sorted;
 * never a value and never a nested path (Holger, V43). Each key must be a string; nothing else can ride this event.
 */
export async function appendAppPropertiesChangedEvent(
  tx: Prisma.TransactionClient,
  args: { appId: string; actor: EventActor; keys: string[] },
): Promise<void> {
  if (!args.keys.every((k) => typeof k === 'string')) throw new Error('Unsupported app.properties-changed payload');
  await tx.agentTeamEvent.create({
    data: {
      appId: args.appId,
      type: 'app.properties-changed',
      actorUserId: args.actor.userId,
      actorWorkerId: args.actor.workerId,
      actorAgentId: args.actor.agentId,
      payload: { keys: [...args.keys] },
    },
  });
}

/**
 * Append one `worker.reports-to` event: a set, handover or clear. The Worker
 * row holds only the current value; these events are its history. Ids and a
 * setter word only.
 */
export async function appendReportsToEvent(
  tx: Prisma.TransactionClient,
  args: { appId: string; actor: EventActor; workerId: string; from: string | null; to: string | null; setBy: ReportsToSetter; oldExplicitNoTeam?: boolean; newExplicitNoTeam?: boolean },
): Promise<void> {
  await tx.agentTeamEvent.create({
    data: {
      appId: args.appId,
      type: 'worker.reports-to',
      actorUserId: args.actor.userId,
      actorWorkerId: args.actor.workerId,
      actorAgentId: args.actor.agentId,
      subjectWorkerId: args.workerId,
      payload: { from: args.from, to: args.to, setBy: args.setBy,
        ...(args.oldExplicitNoTeam !== undefined ? { oldExplicitNoTeam: args.oldExplicitNoTeam, newExplicitNoTeam: args.newExplicitNoTeam } : {}),
      },
    },
  });
}

/**
 * #4224 (S3 of #4229): one `worker.leave-alone-changed` event per change of a worker's leave-alone marker, in the
 * write's own transaction. The marker's new value only: the reason is text and stays on the worker row
 * (cor:agt:050:11, ids only).
 */
export async function appendLeaveAloneChangedEvent(
  tx: Prisma.TransactionClient,
  args: { appId: string; actor: EventActor; workerId: string; leaveAlone: boolean },
): Promise<void> {
  await tx.agentTeamEvent.create({
    data: {
      appId: args.appId,
      type: 'worker.leave-alone-changed',
      actorUserId: args.actor.userId,
      actorWorkerId: args.actor.workerId,
      actorAgentId: args.actor.agentId,
      subjectWorkerId: args.workerId,
      payload: { leaveAlone: args.leaveAlone },
    },
  });
}

/** #4224 (S3 of #4229): one `team.sweep-mode-changed` event per change of the App's sweep mode: from and to. */
export async function appendSweepModeChangedEvent(
  tx: Prisma.TransactionClient,
  args: { appId: string; actor: EventActor; from: string; to: string },
): Promise<void> {
  await tx.agentTeamEvent.create({
    data: {
      appId: args.appId,
      type: 'team.sweep-mode-changed',
      actorUserId: args.actor.userId,
      actorWorkerId: args.actor.workerId,
      actorAgentId: args.actor.agentId,
      payload: { from: args.from, to: args.to },
    },
  });
}

/** #3307 / cor:dmo:050:12: one instruction record for a signature/trailer act; no template text is recorded. */
export async function appendWorkerSignatureInstructionEvent(
 tx: Prisma.TransactionClient,
 args: {appId:string;workerId:string;admission:ActAdmission;fields:string[]},
): Promise<void> {
 if(args.admission.kind !== 'instructed-worker') return;
 const a=args.admission;
 await tx.agentTeamEvent.create({data:{appId:args.appId,type:'worker.signature-changed',subjectWorkerId:args.workerId,
  actorUserId:a.userId,actorWorkerId:a.workerId,actorAgentId:a.agentId,
  payload:{fields:args.fields.sort(),instruction:{kind:a.instruction.kind,ref:a.instruction.ref}}}});
}

/** #3308: explicit persisted admission supplies row-only session attribution too. */
export function staffingActActor(admission: StaffActAdmission): EventActor {
  return { userId: admission.userId, workerId: admission.kind === 'person' ? null : admission.workerId,
    agentId: admission.kind === 'person' ? null : admission.agentId };
}
export function staffingInstruction(admission: StaffActAdmission): ActInstruction | undefined {
  return admission.kind === 'instructed-worker' ? admission.instruction : undefined;
}
function instructionPayload(instruction?: ActInstruction): Prisma.InputJsonObject {
  return instruction ? { instruction: { kind: instruction.kind, ref: instruction.ref } } : {};
}
/** One ids-only claim on an admitted instructed preview/no-op; never pretend the state changed (#3308/0111). */
export async function appendStaffingInstructionClaim(
  tx: Prisma.TransactionClient,
  args: { appId: string; admission: StaffActAdmission } & (
    | { operation: 'worker.retire' | 'worker.delete-preview'; workerId: string; userId?: never; agentId?: never }
    | { operation: 'worker.preview'; agentId: string; workerId?: never; userId?: never }
    | { operation: 'member.ensure' | 'member.remove'; userId: string; workerId?: never; agentId?: never }
  ),
): Promise<void> {
  const instruction = staffingInstruction(args.admission);
  if (!instruction) return;
  await appendStaffingEvent(tx, { appId: args.appId, actor: staffingActActor(args.admission),
    type: 'worker.instruction-claimed', subjectWorkerId: (args.operation === 'worker.retire' || args.operation === 'worker.delete-preview') ? args.workerId : undefined,
    payload: { operation: args.operation, ...((args.operation === 'worker.retire' || args.operation === 'worker.delete-preview') ? { workerId: args.workerId } : {}),
      ...(args.userId ? { userId: args.userId } : {}), ...(args.agentId ? { agentId: args.agentId } : {}),
      ...instructionPayload(instruction) } });
}

/** What an instructed credential act was: a revoke, or a list call (hrn:node:hadronmemory.com:specs:cor:dmo:050:12 S6). */
export type CredentialAct =
  | 'app-key.revoke' | 'app-key.scope-revoke' | 'app-grant.revoke' | 'app-write-grant.revoke'
  | 'app-key.list' | 'app-write-grant.list'
  | 'automation-read-grant.revoke' | 'automation-read-grant.list'
  | 'automation-team-snapshot-grant.revoke' | 'automation-team-snapshot-grant.list'
  /** #3711: an instructed revoke of a grant (cor:acl:140:05). */
  | 'grant.revoke'
  /** #3322: an instructed switch of an App memory asset's public link that changed the flag. */
  | 'asset.public-link';

/**
 * #3311 / rulings 0098, 0109, 0111: one record per admitted instructed revoke or list call. Names the worker, the
 * instructing person, the App, the act kind and the instruction; NEVER a key, scope or grant id, and no key details
 * (cor:agt:050:11: ids only, and this slice adds no manager-only events read gate). A person records nothing.
 */
export async function appendCredentialInstructionEvent(
  tx: Prisma.TransactionClient,
  args: { appId: string; admission: ActAdmission; act: CredentialAct },
): Promise<void> {
  if (args.admission.kind !== 'instructed-worker') return;
  const a = args.admission;
  await tx.agentTeamEvent.create({ data: {
    appId: args.appId, type: 'app.credential-act',
    actorUserId: a.userId, actorWorkerId: a.workerId, actorAgentId: a.agentId,
    payload: { act: args.act, instruction: { kind: a.instruction.kind, ref: a.instruction.ref } },
  } });
}

/** #3323: which S4a door an instructed App-manager act went through (hrn:node:hadronmemory.com:specs:cor:dmo:050:12). */
export type ManagerAct =
  | 'task.assign' | 'task.reassign' | 'task.cancel' | 'task.park' | 'task.ready' | 'task.update'
  | 'task.finding-dispose' | 'task.priority' | 'task.release-external-id' | 'task.blocker-add' | 'task.blocker-remove' | 'task.create'
  | 'alarm.acknowledge' | 'worker.availability' | 'model-family.availability' | 'app.stall-schedule'
  // #4441: a coordinator's (or manager's) withdrawal of another reviewer's negative verdict.
  | 'review.verdict-withdraw'
  // #4777: the saturation-alarm wake-roles list (cor:agt:060:16).
  | 'app.saturation-wake-roles'
  | 'app.role-list'
  // #4937: the App's report of whether external tasks exist (cor:agt:050:31).
  | 'app.external-tasks-report'
  | 'app.model-group.set' | 'app.model-group.delete' | 'app.properties'
  // #3321 (S4b): the host-operation, stop-signal, ticker, settings, isolation and wake doors.
  | `host-operation.${'worker.start' | 'worker.end' | 'worktree.create' | 'worktree.remove'}`
  | 'stop.set' | 'stop.lift' | 'ticker.update' | 'ticker.delete' | 'ticker.subscribe' | 'ticker.unsubscribe'
  | 'ticker.templates-apply' | 'worker.wake-settings'
  | 'app.ticker-settings' | 'app.delivery-settings' | 'team.pause' | 'team.resume' | 'wake.read'
  // #4224 (S3 of #4229): the leave-alone marker and the App's sweep mode.
  | 'worker.leave-alone' | 'app.sweep-mode'
  // #4222: the host-setup doors (which workers a host runs, and the App's switch for it).
  | 'host-setup.assign' | 'host-setup.unassign' | 'host-setup.source'
  // #5259: a host's settings (joining and removing a host are person-only, so they record no instructed act).
  | 'agent-team-host.update'
  // #4280 (S12b): linking a post-merge defect to the PR it escaped from.
  | 'review.defect-link';

/** The ids an instructed App-manager act concerns; never content (cor:agt:050:11). */
export type ManagerActSubject = { taskId?: string; workerId?: string; eventId?: string; tickerId?: string; signalId?: string };

/**
 * #3323 (S4a of #2483): one record per admitted instructed App-manager act, in the act's transaction. Names the worker,
 * the instructing holder, the act, the instruction and the ids the act concerns; never a title, description,
 * properties, patterns or any other content (cor:agt:050:11, ids only). The ids sit in the payload, not in `taskId` or
 * `subjectWorkerId`, so the record never reads as a task's own transition or an assignment. A person records nothing.
 */
export async function appendManagerInstructionEvent(
  tx: Prisma.TransactionClient,
  args: { appId: string; admission: ActAdmission; act: ManagerAct; subject: ManagerActSubject },
): Promise<void> {
  if (args.admission.kind !== 'instructed-worker') return;
  const a = args.admission;
  const subject = Object.fromEntries(Object.entries(args.subject).filter(([, v]) => typeof v === 'string'));
  await tx.agentTeamEvent.create({ data: {
    appId: args.appId, type: 'app.manager-act',
    actorUserId: a.userId, actorWorkerId: a.workerId, actorAgentId: a.agentId,
    payload: { act: args.act, ...subject, instruction: { kind: a.instruction.kind, ref: a.instruction.ref } },
  } });
}

/**
 * #3449 (cor:agt:110:01, :050:21/:23): App-defined events are the explicit opaque-payload exception to
 * the fixed platform builders above. Caller validates the code/current slug and 4KiB JSON object under
 * the ordinary creator gate. App-wide readable: never put secrets here. No platform list gains the code.
 */
export async function appendAppActionEvent(tx: Prisma.TransactionClient, args: {
  appId: string; taskId: string | null; code: string; payload: Prisma.InputJsonObject; actor: EventActor;
}): Promise<string> {
  const row = await tx.agentTeamEvent.create({ data: {
    id: generateId(), appId: args.appId, taskId: args.taskId, type: args.code,
    payload: { payload: args.payload }, actorUserId: args.actor.userId,
    actorWorkerId: args.actor.workerId, actorAgentId: args.actor.agentId,
    actorRunId: args.actor.runId ?? null, actorAppKeyId: args.actor.appKeyId ?? null,
  }, select: { id: true } });
  return row.id;
}
