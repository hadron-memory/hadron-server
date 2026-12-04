/**
 * #1706 (Task Management T2) — the stall evaluator loop (plan
 * design:agent-tasks §4). Every minute:
 *
 *   1. evaluate every open task against the four stall rules and raise each
 *      due alarm once per episode (cor:agt:050:13–:17);
 *   2. wake the next owner up the chain of every alarm still unacknowledged
 *      one window on (cor:agt:050:19, :20);
 *   3. write down that a stalled worker acted again (cor:agt:060:07);
 *   4. (#1708) record, once, each task wake whose subject is dormant and so
 *      cannot be delivered (cor:agt:080:11). It launches nothing (T6).
 *   5. (#1709) resolve each session-end request whose grace has passed
 *      (cor:agt:050:10): the session ended, or the platform issues
 *      `worker.end` for it to a live host, or there is no live host.
 *   6. (#2162) end each context reset whose claim lease lapsed, whose session
 *      ended, or whose `worker.reset-context` operation settled, and release
 *      the `resetting` marks they held (cor:agt:050:27). It runs after the
 *      host-operation settle so an operation timed out this pass ends its
 *      reset in the same pass.
 *   7. (#2755) raise the dark-worker alarm for each worker that is OVERDUE or has a wake unacknowledged past the
 *      App's window, once per episode, and end the episodes that cleared (cor:agt:100:06, Proposed).
 *   8. (#2763, #4375) raise the lead-cadence alarm for each lead that made no assignment for 60 minutes while a
 *      worker under it was free for work, once per episode (cor:agt:050:31).
 *   9. (#3819 slice 1) open and end the saturation episodes, raising one task-less, chain-less alarm per episode for a
 *      family/tier/role combination the platform could not give work to (cor:agt:060:14, :15, Proposed).
 *  10. (#4531) open and end the dark-team episode of each App, raising one chain-less, wake-less `team.dark` alarm per
 *      episode and one `team.recovered` when it clears (cor:agt:050:34, Proposed).
 *  11. (#5704) end the relaunch-stuck episodes whose condition is gone and raise one `alarm.relaunch-stuck` for each
 *      episode open longer than its App's `relaunchAlarmMinutes` (cor:agt:070:01, Holger QAI answer A).
 *  12. (#5735) raise the host-delivery alarm for each host with an overdue wake that acknowledged nothing inside the
 *      App's window, once per episode; it runs before step 7, which holds that host's dark-worker notices.
 *
 * No claim race, unlike the scheduler: every write is idempotent on its own
 * key (the episode's unique index, a conditional wake stamp, a conditional
 * availability update), so several instances may run it at once and a re-run
 * is a no-op. Delivering a wake is the router's, through the due-wake read
(src/lib/agentTasks/taskWakes.ts); this loop never delivers.
 *
 * Off under NODE_ENV=test (tests drive `taskStallTick` with a controllable
 * clock) and when DISABLE_TASK_STALL_EVALUATOR=true.
 */

import type { PrismaClient } from '../../../generated/prisma/index.js';
import { evaluateStalls, recordEndedEscalations, wakeDueOwners } from '../lib/agentTasks/stall.js';
import { clearStalledMarks } from '../lib/agentTasks/availability.js';
import { recordUndeliverableTaskWakes } from '../lib/agentTasks/taskWakes.js';
import { sweepSessionEndRequests } from '../../team/lib/hostOperations/sessionEnd.js';
import { sweepUnreportedHostOperations } from '../../team/lib/hostOperations/settle.js';
import { anchorNow } from '../../team/lib/stopSignals/state.js';
import { sweepContextResets } from '../../team/lib/contextReset/contextReset.js';
import { recordStallPass } from '../lib/agentTasks/stallGap.js';
import { evaluateDarkWorkers } from '../../team/lib/agentTasks/darkWorker.js';
import { evaluateLeadCadence } from '../lib/agentTasks/leadCadence.js';
import { evaluateStaleSweeps, postPendingSweepSummaries } from '../../team/lib/agentTasks/sweepRuns.js';
import { evaluateSaturation } from '../lib/agentTasks/saturation.js';
import { evaluateTeamDark } from '../../team/lib/agentTasks/teamDark.js';
import { evaluateRelaunchStuck } from '../../team/lib/agentTasks/relaunchStuck.js';
import { evaluateHostDelivery } from '../../team/lib/agentTasks/hostDelivery.js';
import { probeStalledWorkers } from '../lib/agentTasks/stallProbe.js';

export type TaskStallTickResult = { raised: number; woken: number; cleared: number; undeliverable: number; sessionEnds: number; hostOperationsSettled: number; contextResetsEnded: number; darkRaised: number; cadenceRaised: number; staleSweepRaised: number; sweepSummariesPosted: number; saturationRaised: number; teamDarkRaised: number; relaunchStuckRaised: number; hostDeliveryRaised: number; stallProbesPosted: number };

/** One pass at `now`. Each step runs even when an earlier one failed. */
export async function taskStallTick(db: PrismaClient, now = new Date()): Promise<TaskStallTickResult> {
  const result: TaskStallTickResult = { raised: 0, woken: 0, cleared: 0, undeliverable: 0, sessionEnds: 0, hostOperationsSettled: 0, contextResetsEnded: 0, darkRaised: 0, cadenceRaised: 0, staleSweepRaised: 0, sweepSummariesPosted: 0, saturationRaised: 0, teamDarkRaised: 0, relaunchStuckRaised: 0, hostDeliveryRaised: 0, stallProbesPosted: 0 };
  // #2022: the monotonic half of `now`'s sample, so a raise decides at its own moment (stall.ts raiseStallAlarm).
  const anchor = anchorNow();
  try {
    result.raised = (await evaluateStalls(db, now, anchor)).length;
  } catch (err) {
    console.error('[task-stall] evaluation failed:', err);
  }
  // #5735: before the dark-worker pass, so a dark alarm raised in this pass is already held.
  try {
    result.hostDeliveryRaised = (await evaluateHostDelivery(db, now)).length;
  } catch (err) {
    console.error('[task-stall] host-delivery evaluation failed:', err);
  }
  // #2755: before the escalation below, so an episode whose conditions cleared is ended first and its next owner is not
  // woken on a stale schedule (the task alarms re-derive that inside wakeDueOwners; the dark alarm settles it here).
  try {
    result.darkRaised = (await evaluateDarkWorkers(db, now)).length;
  } catch (err) {
    console.error('[task-stall] dark-worker evaluation failed:', err);
  }
  // #2763: with the dark-worker pass, before the escalation, for the same reason.
  try {
    result.cadenceRaised = (await evaluateLeadCadence(db, now)).length;
  } catch (err) {
    console.error('[task-stall] lead-cadence evaluation failed:', err);
  }
  // #4233: a host whose sweep stopped reporting; before the escalation, for the same reason.
  try {
    result.staleSweepRaised = (await evaluateStaleSweeps(db, now)).length;
  } catch (err) {
    console.error('[task-stall] stale-sweep evaluation failed:', err);
  }
  // #3819 slice 1: the saturation episodes and their alarm (cor:agt:060:14, :15). Its alarm has no chain, so the
  // escalation below never wakes anyone for it; it runs with the other episode passes for one ordering.
  try {
    result.saturationRaised = (await evaluateSaturation(db, now)).length;
  } catch (err) {
    console.error('[task-stall] saturation evaluation failed:', err);
  }
  // #4531: the dark-team episode and its alarm (cor:agt:050:34). Its alarm has no chain and no schedule row, so the
  // escalation below never wakes anyone for it; it runs with the other episode passes for one ordering.
  try {
    result.teamDarkRaised = (await evaluateTeamDark(db, now)).length;
  } catch (err) {
    console.error('[task-stall] team-dark evaluation failed:', err);
  }
  // #5704: a host that has reported for longer than the App's limit that it cannot bring a worker back. Before the
  // escalation, so an episode whose condition is gone is ended first and its next owner is not woken.
  try {
    result.relaunchStuckRaised = (await evaluateRelaunchStuck(db, now)).length;
  } catch (err) {
    console.error('[task-stall] relaunch-stuck evaluation failed:', err);
  }
  // #4255 (Clark F1): a sweep summary whose deferred post was lost is posted from the persisted run.
  try {
    result.sweepSummariesPosted = await postPendingSweepSummaries(db, now);
  } catch (err) {
    console.error('[task-stall] sweep summary retry failed:', err);
  }
  try {
    result.woken = await wakeDueOwners(db, now);
  } catch (err) {
    console.error('[task-stall] escalation failed:', err);
  }
  try {
    // #3934 (V77): after the episode passes above, record the end of every alarm whose escalation has stopped (once).
    const recorded = await recordEndedEscalations(db, now);
    // The first pass after deploy drains the existing unacknowledged history once; say so, so the drain is visible.
    if (recorded > 0) console.log(`[task-stall] recorded ${recorded} escalation end(s)`);
  } catch (err) {
    console.error('[task-stall] recording escalation ends failed:', err);
  }
  try {
    result.cleared = await clearStalledMarks(db, now);
  } catch (err) {
    console.error('[task-stall] clearing stall marks failed:', err);
  }
  // #5915: the optional liveness probe, after the clear above (a worker that answered is no longer marked), once per stall episode.
  try {
    result.stallProbesPosted = await probeStalledWorkers(db, now);
  } catch (err) {
    console.error('[task-stall] stall probe failed:', err);
  }
  try {
    result.undeliverable = await recordUndeliverableTaskWakes(db, now);
  } catch (err) {
    console.error('[task-stall] recording undeliverable task wakes failed:', err);
  }
  try {
    result.sessionEnds = await sweepSessionEndRequests(db, now);
  } catch (err) {
    console.error('[task-stall] resolving session-end requests failed:', err);
  }
  try {
    // #1881 (cor:agt:070:02): nothing stays in flight forever.
    result.hostOperationsSettled = await sweepUnreportedHostOperations(db, now);
  } catch (err) {
    console.error('[task-stall] settling unreported host operations failed:', err);
  }
  try {
    result.contextResetsEnded = await sweepContextResets(db, now);
  } catch (err) {
    console.error('[task-stall] sweeping context resets failed:', err);
  }
  return result;
}

/**
 * #3775 A (cor:agt:050:32): the production pass. Records that a pass starts at `now` (a gap of more than 5 minutes since
 * the previous recorded pass joins its end to the silence floors) and then runs {@link taskStallTick}. A failure to
 * record SKIPS this pass (BLIND P2, #4452): running the tick un-floored after a real gap would raise alarms that count the
 * downtime as silence, and they persist. The recorded pass time does not move, so the next pass records the same gap and
 * floors it; the cost is one deferred minute. `taskStallTick` itself keeps no gap bookkeeping, so tests of the other stall rules tick any clock they like.
 */
export async function taskStallPass(db: PrismaClient, now = new Date()): Promise<TaskStallTickResult> {
  try {
    await recordStallPass(db, now);
  } catch (err) {
    console.error('[task-stall] recording the pass failed; skipping this pass:', err);
    return { raised: 0, woken: 0, cleared: 0, undeliverable: 0, sessionEnds: 0, hostOperationsSettled: 0, contextResetsEnded: 0, darkRaised: 0, cadenceRaised: 0, staleSweepRaised: 0, sweepSummariesPosted: 0, saturationRaised: 0, teamDarkRaised: 0, relaunchStuckRaised: 0, hostDeliveryRaised: 0, stallProbesPosted: 0 };
  }
  return taskStallTick(db, now);
}

/** Start the periodic loop (default 60s). Returns the interval handle. */
export function startTaskStallEvaluatorLoop(db: PrismaClient, opts: { intervalMs?: number } = {}): NodeJS.Timeout {
  const intervalMs = opts.intervalMs ?? 60_000;
  let running = false;
  return setInterval(() => {
    // A pass slower than the interval is skipped rather than stacked.
    if (running) return;
    running = true;
    taskStallPass(db)
      .catch((err) => console.error('[task-stall] tick error:', err))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
}
