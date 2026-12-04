/**
 * #5794 — an alarm kind as a ticker reason (cor:agt:080:01, :10; the 2026-11-22 lead-cadence outcome, point 2).
 *
 * The grammar is `alarm:<event-type>`, over every type in `ALARM_EVENT_TYPES` except `team.dark` (cor:agt:050:34: it wakes
 * nobody). The legacy `alarm.coordinator-cadence` spelling is history and never writable. The kind IS the event type
 * (cor:agt:110:01), not a second vocabulary. Alarm reasons are stored in the same `reasons` text array as the three
 * closed reasons, and read back through a separate `alarmReasons` field so the closed `TickerReason` enum never receives
 * one. A stored kind that is later retired still reads back, and never matches.
 */

import { ALARM_EVENT_TYPES } from '../../../proj/lib/agentTasks/events.js';

export const ALARM_REASON_PREFIX = 'alarm:';

/** The event types a ticker may subscribe to, in `ALARM_EVENT_TYPES` order. */
export const SUBSCRIBABLE_ALARM_TYPES: readonly string[] = ALARM_EVENT_TYPES.filter((t) => t !== 'team.dark');

/** Every writable alarm reason, canonical order. */
export const ALARM_REASONS: readonly string[] = SUBSCRIBABLE_ALARM_TYPES.map((t) => `${ALARM_REASON_PREFIX}${t}`);

export const isAlarmReason = (r: string): boolean => r.startsWith(ALARM_REASON_PREFIX);

/** The event type an alarm reason names (without checking it is writable). */
export const alarmTypeOf = (r: string): string => r.slice(ALARM_REASON_PREFIX.length);

/** A stored reasons array split into the closed three and the alarm strings. */
export function partitionReasons(stored: readonly string[]): { base: string[]; alarm: string[] } {
  return { base: stored.filter((r) => !isAlarmReason(r)), alarm: stored.filter(isAlarmReason) };
}

/** The event types a stored reasons array subscribes to that are still writable (a retired kind never matches). */
export const liveAlarmTypes = (stored: readonly string[]): string[] =>
  stored.filter(isAlarmReason).map(alarmTypeOf).filter((t) => SUBSCRIBABLE_ALARM_TYPES.includes(t));
