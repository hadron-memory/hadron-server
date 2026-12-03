/** Test-only rendezvous: remember escapes so late arrivals cannot masquerade as simultaneous probes. */
export function makeProbeBarrier(parties: number, timeoutMs: number) {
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
