import { poolDatasourceUrl } from '../integrations/db/poolUrl.js';

/** Test-only rendezvous: remember escapes so late arrivals cannot masquerade as simultaneous probes. */
export function makeProbeBarrier(parties: number, timeoutMs: number) {
  if (!Number.isInteger(parties) || parties < 2) throw new Error('probe barrier needs at least two parties');
  let release!: () => void;
  const done = new Promise<void>((resolve) => { release = resolve; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const barrier = {
    arrived: 0,
    timedOut: false,
    async wait() {
      if (barrier.arrived >= parties) return;
      barrier.arrived++;
      if (barrier.arrived === 1) {
        timer = setTimeout(() => { barrier.timedOut = true; release(); }, timeoutMs);
      }
      if (barrier.arrived === parties) {
        clearTimeout(timer);
        release();
      }
      await done;
    },
  };
  return barrier;
}

/** Keep the original four-party race, and reserve one connection outside held transactions. */
export function racePoolParties(databaseUrl: string | undefined, env: { DB_POOL_CONNECTION_LIMIT?: string; DB_POOL_TIMEOUT_SECONDS?: string }, fanOut: number): number {
  const effective = poolDatasourceUrl(databaseUrl, env);
  let raw: string | null;
  try { raw = new URL(effective!).searchParams.get('connection_limit'); }
  catch { throw new Error('race test requires a valid DATABASE_URL with an explicit connection_limit'); }
  if (!raw || !/^\d+$/.test(raw)) throw new Error('race test requires an explicit connection_limit (or DB_POOL_CONNECTION_LIMIT)');
  const limit = Number(raw);
  if (!Number.isSafeInteger(limit) || limit < 5) throw new Error('createAppMemory race requires a connection_limit of at least 5');
  return Math.min(fanOut, limit - 1);
}
