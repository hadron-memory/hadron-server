import { spawn } from 'node:child_process';

/**
 * Run synchronous work in a child process that the parent kills at a wall-clock budget
 * (hadron-internal#41). A Vitest timeout cannot interrupt synchronous code in the test's own
 * thread, so a slow red run would hold the worker for as long as the work takes; here a red run
 * costs at most the budget.
 *
 * `body` is an ES module body run by `node --import tsx`. It builds its input, then calls
 * `ready()`, which starts the parent's clock, then does the work, then calls `done(result)`.
 * Building the input and loading the modules are outside the budget. The body imports its
 * modules itself, by specifiers resolved against the repository root (`./src/...`), so it must
 * run from that root (Vitest's cwd here).
 */
export interface ChildOutcome {
  outcome: 'done' | 'killed' | 'crashed';
  /** Milliseconds from `ready()` to `done()` (or to the kill). */
  ms: number;
  result?: unknown;
  stderr: string;
}

export function runKilledChild(
  body: string,
  opts: { budgetMs: number; startupMs?: number; maxOldSpaceMb?: number },
): Promise<ChildOutcome> {
  const script = `
    const ready = () => process.stdout.write('READY\\n');
    const done = (r) => process.stdout.write('DONE ' + JSON.stringify(r ?? null) + '\\n');
    ${body}
  `;
  const args = [
    ...(opts.maxOldSpaceMb ? [`--max-old-space-size=${opts.maxOldSpaceMb}`] : []),
    '--import', 'tsx', '--input-type=module', '-e', script,
  ];
  return new Promise(resolve => {
    const child = spawn(process.execPath, args, { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let stderr = '';
    let started = 0;
    let settled = false;
    let budgetTimer: NodeJS.Timeout | undefined;
    let startupTimer: NodeJS.Timeout | undefined;
    const finish = (o: Omit<ChildOutcome, 'stderr' | 'ms'> & { ms?: number }) => {
      if (settled) return;
      settled = true;
      clearTimeout(budgetTimer);
      clearTimeout(startupTimer);
      child.kill('SIGKILL');
      resolve({ ms: o.ms ?? (started ? Date.now() - started : 0), ...o, stderr });
    };
    startupTimer = setTimeout(() => finish({ outcome: 'crashed', result: 'no READY before the startup limit' }), opts.startupMs ?? 60_000);
    child.stderr.on('data', d => { stderr += String(d); });
    child.stdout.on('data', d => {
      out += String(d);
      if (!started && out.includes('READY\n')) {
        started = Date.now();
        clearTimeout(startupTimer);
        budgetTimer = setTimeout(() => finish({ outcome: 'killed' }), opts.budgetMs);
      }
      const m = /DONE (.*)\n/.exec(out);
      if (m && started) finish({ outcome: 'done', result: JSON.parse(m[1]!) });
    });
    // A spawn failure emits 'error' (and may never emit 'close'): report it as a crash, never as an unhandled event.
    child.on('error', e => { stderr += String(e); finish({ outcome: 'crashed' }); });
    child.on('close', () => finish({ outcome: 'crashed' }));
  });
}
