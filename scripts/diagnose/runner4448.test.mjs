// #4448: run.sh bakes DIAG_SESSION_CAP into the staged compose as a literal (stack.sh forwards only
// E2E_* across the Incus boundary, so ${DIAG_SESSION_CAP:-25} would interpolate to the default) and
// runs the load generator inside the app container, never on the shared host. Real run.sh, synthetic
// boundary adapters (fake git/incus/node on PATH) — the runner2619 pattern; no stack or container.
import { test, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
// One run.sh run is capped at this many ms by spawnSync; a test that makes N runs needs N times this, not vitest's 5 s default.
const RUN_CAP_MS = 20_000;
const LOAD_LINE = '{"kind":"load","workload":"held","cap":100,"startAt":0,"endAt":0,"ok":101,"capRefused":0,"other":0,"closeOk":0,"closeFailed":0,"missingSession":0,"probe":{"method":"tools/list","requests":7,"errors":0,"minMs":1,"p50Ms":1,"p95Ms":1,"p99Ms":1,"maxMs":1}}';

function fixture(mode) {
  const dir = mkdtempSync(join(tmpdir(), 'gloria-run4448-'));
  const bin = join(dir, 'bin'); mkdirSync(bin);
  const put = (name, body) => writeFileSync(join(bin, name), '#!/bin/bash\nset -eu\n' + body, { mode: 0o755 });
  // The compose fixture carries exactly what compose.patch would leave in the staged compose;
  // the 'missing' variant omits the MCP line to prove the run refuses rather than measuring 25.
  const compose = '      GRAPHS_PATH: /private\n' + (mode === 'missing' ? '' : '      MCP_MAX_SESSIONS_PER_PRINCIPAL: ${DIAG_SESSION_CAP:-25}\n');
  writeFileSync(join(dir, 'compose.fixture'), compose);
  put('git', `if [ "\${1:-}" = -C ]; then shift 2; fi
case "$1" in
 rev-parse) echo "$FIXTURE";;
 worktree) if [ "$2" = add ]; then mkdir -p "$4/scripts/e2e"; cp "$FIXTURE/stack.sh" "$4/scripts/e2e/stack.sh"; cp "$FIXTURE/compose.fixture" "$4/scripts/e2e/compose.yaml"; fi;;
 apply|add) :;;
 *) exit 8;;
esac\n`);
  // A recording sleep: the settle gate is observable as the number of sleeps of the settle length.
  put('sleep', `printf '%s\\n' "$1" >> "$FIXTURE/sleeps"\n`);
  put('node', `exec '${process.execPath}' "$@"\n`);
  // #4609 BLIND F4: a fixed clock when FIXTURE_NOW_MS is set, so a sample's age is exact, not read-time dependent.
  put('date', `if [ -n "\${FIXTURE_NOW_MS:-}" ] && [ "\${1:-}" = +%s%3N ]; then echo "$FIXTURE_NOW_MS"; else exec /usr/bin/date "$@"; fi\n`);
  put('incus', `case "$1" in
 list) [ ! -e "$FIXTURE/instance" ] || echo hadron-e2e-fixture;;
 config) cat "$FIXTURE/instance";;
 exec)
  case "$*" in
   *snapshot.mjs*) printf '%s\\n' '{"totals":{"nodes":1,"selfSize":1,"rowsOmitted":0},"rows":[]}';;
   *"command -v timeout"*) [ "$MODE" != notimeout ] || exit 1;;
   *load.mjs*) printf '%s\\n' "$*" > "$FIXTURE/load-invocation"
    case "$MODE" in
     timeout) exit 124;;
     empty) exit 0;;
     noop) printf '%s\\n' '{"kind":"other"}'; exit 0;;
     extraline) printf '%s\\n' '${LOAD_LINE}' '{"kind":"other"}'; exit 0;;
     wrongworkload) printf '%s\\n' '${LOAD_LINE.replace('"workload":"held"', '"workload":"idle"')}'; exit 0;;
    esac
    printf '%s\\n' '${LOAD_LINE}'; case "$MODE" in fail|failkept) exit 5;; esac;;
   *memory.max*) echo 6442450944;;
   *diagnose-samples.jsonl*) ms="\${FIXTURE_SAMPLE_MS:-1000}"
    if [ -n "\${FIXTURE_SWITCH_TO_MS:-}" ]; then if [ -e "$FIXTURE/read-once" ]; then ms=$FIXTURE_SWITCH_TO_MS; else : > "$FIXTURE/read-once"; fi; fi
    [ "\${FIXTURE_NO_CONFIG:-}" = 1 ] || printf '{"kind":"config","sampleMs":%s}\\n' "$ms"
    printf '{"kind":"sample","at":%s}\\n' "$(( $(date +%s%3N) - \${FIXTURE_SAMPLE_AGE_MS:-0} ))"; [ "$MODE" != failkept ] || printf '%s\\n' '${LOAD_LINE}';;
   *credentials.json*) echo synthetic-private-key;;
   *pg_stat_activity*) echo 2;;
   *health*) while [ "$1" != app ]; do shift; done; shift; NODE_OPTIONS="--import $FIXTURE/health.mjs" "$@";;
  esac;;
 *) exit 8;;
esac\n`);
  writeFileSync(join(dir, 'stack.sh'), `#!/bin/bash
set -eu
state="$XDG_STATE_HOME/hadron-e2e/hadron-e2e-fixture"
case "$1" in
 up) mkdir "$state"; echo incus > "$state/backend"; cp "$(dirname "$0")/compose.yaml" "$FIXTURE/staged-compose.yaml";
     printf '%s\\n' "$DIAG_RUN_TOKEN" > "$state/diagnose-owner"; printf '%s\\n' "$DIAG_RUN_TOKEN" > "$FIXTURE/instance";;
 down) echo down >> "$FIXTURE/down"; rm -rf "$state"; rm "$FIXTURE/instance";;
 logs) echo private-log;;
esac\n`, { mode: 0o755 });
  writeFileSync(join(dir, 'health.mjs'), "globalThis.fetch=async()=>({ok:true});\n");
  const env = { ...process.env, FIXTURE: dir, MODE: mode, PATH: bin + ':' + process.env.PATH,
    TMPDIR: dir, XDG_STATE_HOME: join(dir, 'state'), DIAG_OUT: join(dir, 'samples'), DIAG_IDLE_S: '0.01', DIAG_SETTLE_S: '0.01', E2E_BACKEND: 'incus',
    DIAG_SESSION_CAP: mode === 'range' ? '1001' : '100', DIAG_PROBE_N: '7' };
  const args = [join(here, 'run.sh'), 'fixture', '41001', '41002', 'held', '1'];
  return { dir, env, args, run: () => spawnSync('bash', args, { env, encoding: 'utf8', timeout: RUN_CAP_MS }), clean: () => rmSync(dir, { recursive: true, force: true }) };
}

test('a requested cap is baked into the staged compose as a literal and reaches the run record', () => {
  const f = fixture('cap');
  try {
    const r = f.run();
    expect(r.status, r.stderr).toBe(0);
    // stack.sh forwards only E2E_* across the Incus boundary: the literal, not ${DIAG_SESSION_CAP:-25}.
    expect(readFileSync(join(f.dir, 'staged-compose.yaml'), 'utf8')).toContain("MCP_MAX_SESSIONS_PER_PRINCIPAL: '100'");
    const out = readFileSync(join(f.dir, 'samples'), 'utf8');
    expect(out).toContain('"kind":"load"');
    expect(out).toContain('"kind":"perSession"');
    expect(out).toContain('pg_activity');
    expect(readFileSync(join(f.dir, 'down'), 'utf8')).toBe('down\n');
  } finally { f.clean(); }
});

test('the load generator runs inside the app container with only non-secret arguments', () => {
  const f = fixture('cap');
  try {
    expect(f.run().status).toBe(0);
    const inv = readFileSync(join(f.dir, 'load-invocation'), 'utf8');
    expect(inv).toContain('/app/scripts/e2e/diagnose/load.mjs');      // the staged overlay copy, in-container
    expect(inv).toContain('http://127.0.0.1:4000');                    // the app container's loopback server
    expect(inv).not.toContain(':41001');                               // never the host-published api port
    expect(inv).toContain('timeout "$6"');                             // the wall guard runs in-container
    expect(inv).toContain(' 100 7 held 1 301');                        // cap, probe, workload, duration, budget as sh args
    expect(inv).toContain('/fixtures/credentials.json');               // the key is read in-container, not exported
  } finally { f.clean(); }
});

test('a staged compose without the cap line refuses loudly instead of silently measuring 25', () => {
  const f = fixture('missing');
  try {
    const r = f.run();
    expect(r.status).toBe(4);
    expect(r.stderr).toContain('substitution failed');
    expect(existsSync(join(f.dir, 'instance'))).toBe(false);   // no stack came up
    expect(existsSync(join(f.dir, 'staged-compose.yaml'))).toBe(false);
    expect(existsSync(join(f.dir, 'down'))).toBe(false);       // nothing to tear down
  } finally { f.clean(); }
});

test.each(['0', '1001', '-5', 'abc'])('a cap of %j is refused before any reservation or staging', (cap) => {
  const f = fixture('range');
  try {
    f.env.DIAG_SESSION_CAP = cap;
    const r = spawnSync('bash', f.args, { env: f.env, encoding: 'utf8', timeout: RUN_CAP_MS });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('DIAG_SESSION_CAP must be an integer 1..1000');
    expect(existsSync(join(f.dir, 'state'))).toBe(false);
    expect(existsSync(join(f.dir, 'load-invocation'))).toBe(false);
  } finally { f.clean(); }
});

// #4453 BLIND P3: 0100 is decimal 100, not an octal-looking literal baked into the compose.
test('a zero-padded cap is normalised to decimal before it is baked', () => {
  const f = fixture('cap');
  try {
    f.env.DIAG_SESSION_CAP = '0100';
    expect(f.run().status).toBe(0);
    expect(readFileSync(join(f.dir, 'staged-compose.yaml'), 'utf8')).toContain("MCP_MAX_SESSIONS_PER_PRINCIPAL: '100'");
    expect(readFileSync(join(f.dir, 'load-invocation'), 'utf8')).toContain(' 100 7 held 1 301');
  } finally { f.clean(); }
});

// #4453 BLIND P2: under set -e the load-line assignment used to abort before anything was echoed or
// persisted — the counts that explain an invalid run (here: acceptance exit 5) were lost.
test('a failed load generator propagates its exit AND keeps the line that explains it', () => {
  const f = fixture('fail');
  try {
    const r = f.run();
    expect(r.status).toBe(5);
    expect(r.stderr).toContain('load generator exited 5');
    expect(r.stderr).toContain('"kind":"load"');          // echoed before the exit
    expect(r.stderr).toContain('failure logs kept privately');   // the trap kept raw logs
    const out = readFileSync(join(f.dir, 'samples'), 'utf8');   // preserved samples + the re-appended line
    expect(out).toContain('"kind":"sample"');
    expect(out).toContain('"kind":"load"');
    expect(readFileSync(join(f.dir, 'down'), 'utf8')).toBe('down\n');   // teardown still ran
  } finally { f.clean(); }
});

// #4453 N6 / #4466 LOCAL P2: the preserved samples here ALREADY hold the load line (the fixture's container
// series carries it), so without the dedupe guard the trap would append a second copy.
test('a failed run does not duplicate a load line already in the preserved samples', () => {
  const f = fixture('failkept');
  try {
    expect(f.run().status).toBe(5);
    const out = readFileSync(join(f.dir, 'samples'), 'utf8');
    expect(out.split('\n').filter((l) => l.includes('"kind":"load"')).length).toBe(1);
  } finally { f.clean(); }
});

// #4453 N3: no line means no counts; the message must not claim the counts above explain it.
test('a wall-budget timeout (124) with no line says there are no counts', () => {
  const f = fixture('timeout');
  try {
    const r = f.run();
    expect(r.status).toBe(124);
    expect(r.stderr).toContain('wall-clock budget (exit 124)');
    expect(r.stderr).not.toContain('counts above');
  } finally { f.clean(); }
});

// #4453 N4: exit 0 with an empty line must not reach report.mjs with nothing to read.
test('exit 0 with no load line is an invalid run, not a pass', () => {
  const f = fixture('empty');
  try {
    const r = f.run();
    expect(r.status).toBe(7);
    expect(r.stderr).toContain('printed no load line');
    expect(readFileSync(join(f.dir, 'down'), 'utf8')).toBe('down\n');
  } finally { f.clean(); }
});

// #2627: exit 0 with output that is not a valid load record for the requested workload is an invalid run, refused
// before any sample capture; only a positive record is accepted.
for (const mode of ['noop', 'wrongworkload', 'extraline']) {
  test(`exit 0 with output that is not this workload's load record is refused (${mode})`, () => {
    const f = fixture(mode);
    try {
      const r = f.run();
      expect(r.status).toBe(7);
      expect(r.stderr).toContain('printed no valid load record for held');
      expect(existsSync(join(f.dir, 'sleeps')) ? readFileSync(join(f.dir, 'sleeps'), 'utf8').split('\n').filter(Boolean).length : 0).toBe(1);
      expect(readFileSync(join(f.dir, 'down'), 'utf8')).toBe('down\n');
    } finally { f.clean(); }
  });
}

// #4608 BLIND F2: a host that cannot run the check is named as such, not reported as a bad record.
test('a failed load record check (no usable host node) is reported as a check failure, not a rejected record', () => {
  const f = fixture('cap');
  try {
    // #4608 BLIND delta: exit 1 too (a crashing node) is a failed check, never a rejected record.
    for (const code of ['9', '1']) {
      writeFileSync(join(f.dir, 'bin', 'node'), `#!/bin/bash\nif [ "\${1:-}" = --input-type=module ]; then exit ${code}; fi\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
      const r = f.run();
      expect(r.status).toBe(7);
      expect(r.stderr).toContain(`could not run the load record check on this host (node exit ${code})`);
      expect(r.stderr).not.toContain('printed no valid load record');
      rmSync(join(f.dir, 'state'), { recursive: true, force: true }); rmSync(join(f.dir, 'down'), { force: true });
    }
  } finally { f.clean(); }
});

// #4650: on a host Node without import.meta.main, load.mjs's guard throws UNSUPPORTED_NODE when the record check imports it.
// run.sh used to discard that error (exit 3, no runtime named); the operator must be told which Node is needed. Real run.sh,
// real load.mjs: the host node is a wrapper that runs the check against a scratch copy of load.mjs (and its sampler import)
// where import.meta.main reads undefined (exactly what an unsupported runtime does), or whose import cannot resolve.
// The scratch path reaches the wrapper through the environment, never interpolated into the script.
function checkAgainst(f, loadSource, extraFiles = {}) {
  const copy = join(f.dir, 'copy'); mkdirSync(copy);
  writeFileSync(join(copy, 'sampler.mjs'), readFileSync(join(here, 'sampler.mjs'), 'utf8'));
  for (const [name, body] of Object.entries(extraFiles)) writeFileSync(join(copy, name), body);
  writeFileSync(join(copy, 'load.mjs'), loadSource);
  writeFileSync(join(f.dir, 'bin', 'node'),
    '#!/bin/bash\nif [ "${1:-}" = --input-type=module ]; then n=$#; args=("$@"); args[$((n-1))]="$COPY/load.mjs"; exec "$REALNODE" "${args[@]}"; fi\nexec "$REALNODE" "$@"\n',
    { mode: 0o755 });
  Object.assign(f.env, { COPY: copy, REALNODE: process.execPath });
  return f.run();
}
const settleSleeps = (f) => {
  expect(existsSync(join(f.dir, 'sleeps'))).toBe(true);
  return readFileSync(join(f.dir, 'sleeps'), 'utf8').split('\n').filter(Boolean).length;
};

test('a host Node without import.meta.main: the refusal names the Node requirement, exits 7 and captures nothing (#4650)', async () => {
  const { UNSUPPORTED_NODE } = await import('./load.mjs');
  const f = fixture('cap');
  try {
    const src = readFileSync(join(here, 'load.mjs'), 'utf8');
    expect(src.split('(import.meta.main)').length - 1).toBe(2);   // the guard call and the entry check, as in entry2627
    const r = checkAgainst(f, src.split('(import.meta.main)').join('(undefined)'));
    expect(r.status).toBe(7);
    // The message, whole and first: it precedes the check-failed line, and only the message is printed (no stack frames).
    const lines = r.stderr.split('\n');
    const at = lines.indexOf(UNSUPPORTED_NODE);
    expect(at).toBeGreaterThanOrEqual(0);
    expect(lines[at + 1]).toContain('could not run the load record check on this host (node exit 3)');
    expect(r.stderr).not.toMatch(/\n\s+at /);
    expect(r.stderr).not.toContain('printed no valid load record');
    expect(settleSleeps(f)).toBe(1);   // only the settle sleep ran: no idle tail, no snapshot after the refusal
  } finally { f.clean(); }
});

test('any import error of the record check is named, message only (a load.mjs that cannot resolve a module) (#4650)', () => {
  const f = fixture('cap');
  try {
    const r = checkAgainst(f, "import './nope-4650.mjs';\nexport const loadRecordOk = () => true;\n");
    expect(r.status).toBe(7);
    expect(r.stderr).toContain('nope-4650.mjs');
    expect(r.stderr).toContain('could not run the load record check on this host (node exit 3)');
    expect(r.stderr).not.toMatch(/\n\s+at /);
    expect(settleSleeps(f)).toBe(1);
  } finally { f.clean(); }
});

// #2624: the freshness slack is two periods of the interval the preload RECORDED, not a fixed 2000 ms. A last sample
// 3 s old passes at a recorded 2500 ms (slack 5 s) and is stale at the 1000 ms default (slack 2 s); 6 s old is stale
// even at 2500 ms (the control); a run whose samples record no supported interval is refused.
test('the freshness slack derives from the recorded sampling interval, with stale controls (fixed clock)', () => {
  const NOW = '2000000000000';
  const runWith = (extra) => { const f = fixture('cap'); try { Object.assign(f.env, { FIXTURE_NOW_MS: NOW }, extra); const r = f.run(); return { ...r, out: existsSync(join(f.dir, 'samples')) ? readFileSync(join(f.dir, 'samples'), 'utf8') : '' }; } finally { f.clean(); } };
  expect(runWith({ FIXTURE_SAMPLE_MS: '2500', FIXTURE_SAMPLE_AGE_MS: '4000' }).status).toBe(0);
  expect(runWith({ FIXTURE_SAMPLE_AGE_MS: '4000' }).status).toBe(5);
  expect(runWith({ FIXTURE_SAMPLE_MS: '2500', FIXTURE_SAMPLE_AGE_MS: '6000' }).status).toBe(5);
  const unrecorded = runWith({ FIXTURE_NO_CONFIG: '1' });
  expect(unrecorded.status).toBe(5);
  expect(unrecorded.stderr).toContain('diagnosis samples carry no supported sampling interval');
  const unsupported = runWith({ FIXTURE_SAMPLE_MS: '50000' });
  expect(unsupported.status).toBe(5);
  expect(unsupported.stderr).toContain('diagnosis samples carry no supported sampling interval');
}, 5 * RUN_CAP_MS);   // #6136: five runs here take ~3 s idle, so the 5 s default timed out under host load; the clock is fixed and was never the cause

// #4609 BLIND F1: the interval that judges freshness is the one in the file that is published. Here the first read of
// the container's samples records 2500 ms and every later one 1000 ms; a sample 4000 ms old is fresh only at 2500 ms.
test('freshness is judged by the interval recorded in the published copy, never by an earlier read', () => {
  const f = fixture('cap');
  try {
    Object.assign(f.env, { FIXTURE_NOW_MS: '2000000000000', FIXTURE_SAMPLE_MS: '2500', FIXTURE_SWITCH_TO_MS: '1000', FIXTURE_SAMPLE_AGE_MS: '4000' });
    const r = f.run();
    const out = existsSync(join(f.dir, 'samples')) ? readFileSync(join(f.dir, 'samples'), 'utf8') : '';
    const published = out.split('\n').filter((l) => l.includes('"kind":"config"')).map((l) => JSON.parse(l).sampleMs);
    // The first copy (2500 ms, sample 4000 ms old) is valid and fresh, so the run succeeds on it and publishes it
    // (#4609 BLIND delta F2: a retry that fell through to the stale 1000 ms copy would fail here).
    expect(r.status, r.stderr).toBe(0);
    expect(published).toEqual([2500]);
  } finally { f.clean(); }
});

// #4453 P3 #15: the in-container prerequisites are checked before the settle window, not after.
test('a missing timeout(1) or staged load.mjs refuses before any settling', () => {
  const f = fixture('notimeout');
  try {
    const r = f.run();
    expect(r.status).toBe(4);
    expect(r.stderr).toContain('lacks timeout(1)');
    expect(existsSync(join(f.dir, 'load-invocation'))).toBe(false);
    expect(existsSync(join(f.dir, 'sleeps'))).toBe(false);
    expect(readFileSync(join(f.dir, 'down'), 'utf8')).toBe('down\n');
  } finally { f.clean(); }
});

// Bronwyn's survivor: the extra pre-settle sleep is gated on DIAG_SNAPSHOTS=1 / DIAG_W2=1.
test('the pre-settle idle runs only when snapshots perturb the stack (the W2 half of the same condition needs the host activity driver and is not exercised here)', () => {
  const settles = (extra) => {
    const f = fixture('cap');
    try {
      Object.assign(f.env, { DIAG_SETTLE_S: '7' }, extra);
      const r = f.run();
      expect(r.status, r.stderr).toBe(0);
      return readFileSync(join(f.dir, 'sleeps'), 'utf8').split('\n').filter((x) => x === '7').length;
    } finally { f.clean(); }
  };
  expect(settles({})).toBe(1);                         // the settle window before the load only
  expect(settles({ DIAG_SNAPSHOTS: '1' })).toBe(2);    // plus the idle past the snapshot
});
