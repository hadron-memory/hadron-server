/**
 * #5663 (hrn:node:hadronmemory.com:specs:cor:agt:050:20, :13, :12) — keep the instant of a team-chat delivery that may be
 * a task holder's FIRST activity after a stall alarm.
 *
 * The recorded end of a no-progress or owner-unreactive episode is the holder's first activity after it. A delivery
 * records no usage event (hrn:node:hadronmemory.com:specs:cor:dmo:080:02), only the session heartbeat, which a later
 * call overwrites and an auto-expired session's reader ignores. So the delivery keeps its instant when, and only when,
 * an alarm needs it: the session's worker holds an open task with such an alarm raised at or before the instant, and no
 * mark of that worker is as late as that raise. One mark answers every alarm raised before it, so an alarm costs about
 * one row, and a delivery with nothing to answer writes none. Only alarms already raised are asked about: an episode's
 * end is worked out for an alarm, from its raise on.
 *
 * The CALLER has established that this delivery counts as driving the session. Bookkeeping, never a failure.
 */
import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { toNaiveUtc } from '../../../platform/lib/sessionActivity.js';
import type { AlarmEventType } from './events.js';

/**
 * #5757: the alarm types whose episode ends on the holder's FIRST activity (cor:agt:050:13, :20). ONE list: the mark
 * writer below keeps a delivery's instant for these alarms, and the episode reader (`endedAlarmEpisodeInstants`,
 * stall.ts) counts the first activity for exactly these types. A type added to one side only would silently get no
 * marks, so neither names the types itself.
 */
export const ACTIVITY_ENDED_ALARM_TYPES = ['stall.no-progress', 'stall.owner-unreactive'] as const satisfies readonly AlarmEventType[];

export async function markFirstActivityAfterAlarm(
  db: PrismaClient | Prisma.TransactionClient,
  sessionId: string,
  at: Date,
): Promise<void> {
  try {
    const instant = toNaiveUtc(at);
    await db.$executeRaw`
      INSERT INTO session_activity_marks (session_id, delivered_at)
      SELECT s.id, ${instant}::timestamp
      FROM sessions s
      WHERE s.id = ${sessionId}
        AND EXISTS (
          SELECT 1 FROM agent_tasks t
          JOIN agent_team_events e ON e.task_id = t.id AND e.app_id = t.app_id
            AND e.type IN (${Prisma.join([...ACTIVITY_ENDED_ALARM_TYPES])}) AND e.created_at <= ${instant}::timestamp
          WHERE t.assignee_worker_id = s.worker_id AND t.status IN ('pending', 'started')
            AND NOT EXISTS (
              SELECT 1 FROM sessions ws
              JOIN session_activity_marks m ON m.session_id = ws.id AND m.delivered_at >= e.created_at
              WHERE ws.worker_id = s.worker_id AND ws.deleted_at IS NULL
            )
        )
      ON CONFLICT DO NOTHING`;
  } catch (err) {
    console.warn('[markFirstActivityAfterAlarm] mark failed:', err);
  }
}
