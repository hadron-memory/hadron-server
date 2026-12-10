import type { SessionType } from '../../generated/prisma/index.js';

/**
 * Fleet-wide default window for "is anyone driving this": a session with no
 * heartbeat for a day is not being driven, by any reading.
 *
 * #1114 changed what this number COSTS, and the change is the reason the
 * default can stay generous. It used to decide when a session was ENDED — an
 * inference from silence, written into the record as a fact, destroying the
 * handoff that session had not written yet. It now decides only how a session
 * is DESCRIBED. Getting it wrong is a rendering mistake a reader can see past,
 * not a destroyed stint, so it is cheap to tune and cheap to be wrong about.
 */
export const DEFAULT_SESSION_IDLE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Env var carrying the per-type window override for `type`. */
function idleWindowEnvName(type: SessionType): string {
  return `SESSION_IDLE_WINDOW_${type}_MS`;
}

/**
 * Env vars already warned about, so a permanently-malformed value does not
 * reprint on every read. Keyed by name AND value, so fixing one typo into
 * another is still reported.
 */
const warnedWindowValues = new Set<string>();

/**
 * Parse a positive-integer millisecond env value; null for anything else
 * (warning once per distinct bad value), so a typo degrades to the default.
 */
function parseWindowMs(name: string, raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
    const seen = `${name}=${raw}`;
    if (!warnedWindowValues.has(seen)) {
      warnedWindowValues.add(seen);
      // eslint-disable-next-line no-console
      console.warn(`[session-activity] ignoring ${name}="${raw}" — expected a positive integer of milliseconds`);
    }
    return null;
  }
  return n;
}

/**
 * The window for one session type: per-type override, then the fleet-wide
 * `SESSION_IDLE_WINDOW_MS`, then the 24h default. Read per call (not memoized)
 * so an operator's change lands immediately and tests can set it without
 * re-importing the module.
 *
 * The env names are unchanged from when this window governed reaping (#930).
 * They still describe the same quantity — how long without a heartbeat before
 * a session counts as idle — so a deployment that tuned one keeps its intent;
 * only the CONSEQUENCE moved, from ending the session to describing it.
 */
export function idleWindowMsFor(type: SessionType): number {
  const perType = parseWindowMs(idleWindowEnvName(type), process.env[idleWindowEnvName(type)]);
  if (perType !== null) return perType;
  const fleet = parseWindowMs('SESSION_IDLE_WINDOW_MS', process.env.SESSION_IDLE_WINDOW_MS);
  if (fleet !== null) return fleet;
  return DEFAULT_SESSION_IDLE_WINDOW_MS;
}
