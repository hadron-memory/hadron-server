import { assertSecretFree } from './sampler.mjs';

export const UNSUPPORTED_NODE = 'load.mjs needs Node 22.18+ or 24.2+ (this Node has no import.meta.main); refusing to load';
/**
 * Bruce's ruling on #4608 (chat #125985): on a Node without import.meta.main, a launch cannot be told from an import, so
 * BOTH refuse, loudly and the same way. The guard runs once, at module load, and throws: a direct run exits non-zero with
 * this message, and an import rejects with it (run.sh's record check turns that into "could not run the load record
 * check"). On every declared runtime (.nvmrc v22.22.0, the e2e image node:22.22.0, CI node 22) it does nothing.
 */
export function requireImportMetaMain(nodeMain) {
  if (typeof nodeMain !== 'boolean') throw new Error(UNSUPPORTED_NODE);
}
requireImportMetaMain(import.meta.main);   // first, before anything else runs
// Load driver for #2589. One principal (HADRON_DIAG_KEY from the env, never printed).
// Workloads: churn (W1/W2: initialize with no Mcp-Session-Id, never closed), closed (C1: DELETE after),
// idle (C2), held (C3: N sessions held open). Output is counts only.
// #4448: the held workload also probes request latency on a held session (tools/list round trips),
// and the load line carries startAt/endAt epoch ms so the runner can align sample windows per session.
// #5841: the active workload. Each client opens ONE session and calls tools at a fixed rate. The mix is a fixed
// 20-slot cycle (60% hadron_get_node, 25% hadron_find_nodes, 15% hadron_update_node), so any count of calls is
// reproducible with no randomness. Targets are the scale fixture's synthetic memory (scripts/e2e/scale-fixture.mjs:
// memory urn <org>:<seed>-<count>, folder locs g0000..g0999); nothing else is ever addressed.
export const ACTIVE_MIX = [...Array(12).fill('hadron_get_node'), ...Array(5).fill('hadron_find_nodes'), ...Array(3).fill('hadron_update_node')];
export const DEFAULT_ACTIVE_RATE_PER_MIN = 6;
export function activeToolCall(client, n, memory) {
  const name = ACTIVE_MIX[(client + n) % ACTIVE_MIX.length];
  const [root, mem] = memory.split(':');
  // g0000..g0989 exist at every admitted fixture size (>= 1000 rows: the last ten rows are the deep path, not folders)
  const loc = `g${String((client * 7 + n) % 990).padStart(4, '0')}`;
  const urn = `hrn:node:${root}:${mem}:${loc}`;
  if (name === 'hadron_get_node') return { name, arguments: { urn } };
  if (name === 'hadron_find_nodes') return { name, arguments: { query: 'Synthetic', memoryUrn: `hrn:mem:${root}:${mem}`, limit: 10 } };
  return { name, arguments: { urn, description: `active load ${client}:${n}` } };
}

const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'diag', version: '1' } } };

// `cap` is the server's per-principal session cap; held opens cap + 1 so it always probes eviction.
export function parseWorkload(name, cap = 25) {
  const all = { churn: { perMin: 40, close: false }, closed: { perMin: 40, close: true }, idle: { perMin: 0, close: false }, held: { perMin: 0, close: false, hold: cap + 1 }, active: { perMin: 0, close: false, active: true } };
  // #4608 LOCAL F1: own keys only, so an inherited name (constructor, toString, __proto__) is unknown, not a workload.
  const w = Object.hasOwn(all, name) ? all[name] : undefined;
  if (!w) throw new Error(`unknown workload: ${name}`);
  return w;
}

async function initialize(base, key, fetchImpl, signal) {
  const res = await fetchImpl(`${base}/mcp`, { method: 'POST', body: JSON.stringify(INIT), signal,
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', authorization: `Bearer ${key}` } });
  await res.text();
  return { status: res.status, sid: res.headers.get('mcp-session-id') };
}

export async function run({ base, key, workload, durationMs, signal, cap = 25, fetchImpl = fetch, probeN = 0, now = Date.now, clients = cap, ratePerMin = DEFAULT_ACTIVE_RATE_PER_MIN, memory, sleep = abortableSleep, callTimeoutMs }) {
  const w = parseWorkload(workload, cap);
  if (w.active) return runActive({ base, key, durationMs, signal, fetchImpl, now, clients, ratePerMin, memory, sleep, callTimeoutMs });
  const counts = { ok: 0, capRefused: 0, other: 0, closeOk: 0, closeFailed: 0, missingSession: 0 };
  // ok = sessions actually opened: a 200 without a session id is missingSession, not ok (#4453 N2)
  const note = ({status, sid}) => { if (status === 200) { if (sid) counts.ok++; else { counts.missingSession++; if (w.close) counts.closeFailed++; } } else if (status === 429) counts.capRefused++; else counts.other++; };
  const startAt = now();
  const end = startAt + durationMs;
  // The probe rides the most recently initialized session. The server's cap rule evicts the principal's
  // least-recently-ACTIVE transport with nothing in flight (server.ts, #2261), so the first-opened,
  // never-used session is the victim — the newest is the safe probe target.
  let probeSid = null;
  if (w.hold) for (let i = 0; i < w.hold; i++) { const r = await initialize(base, key, fetchImpl); note(r); if (r.status === 200 && r.sid) probeSid = r.sid; }
  let probe = 'not exercised';
  if (w.hold && probeN > 0 && probeSid && !signal?.aborted) probe = await probeHeldSession({ base, key, sid: probeSid, n: probeN, fetchImpl, now });
  while (w.perMin && now() < end && !signal?.aborted) {
    const { status, sid } = await initialize(base, key, fetchImpl);
    note({status, sid});
    if (w.close && sid) {
      // A close that did not happen leaves the session open, which would invalidate the closed-vs-churn comparison.
      const r = await fetchImpl(`${base}/mcp`, { method: 'DELETE', headers: { authorization: `Bearer ${key}`, 'mcp-session-id': sid } }).catch(() => null);
      await r?.text();
      if (r && r.status >= 200 && r.status < 300) counts.closeOk++; else counts.closeFailed++;
    }
    await new Promise((r) => setTimeout(r, 60_000 / w.perMin));
  }
  if (!w.perMin) await new Promise((r) => setTimeout(r, Math.max(0, end - now())));
  return { counts, probe, startAt, endAt: now() };
}

// #5841: a setting's default applies only when it is ABSENT (unset or empty); a supplied zero, junk or Infinity is passed on
// and refused by runActive, never silently replaced (BLIND P2).
export const envNumber = (raw, dflt) => (raw === undefined || raw === '' ? dflt : Number(raw));

// #5841: the one JSON-RPC envelope answering request `id`, from a JSON body or SSE data lines. Only the envelope's own
// error.code and the tool result's isError are read: fields inside returned tool data never count (BLIND P2).
export function rpcEnvelope(text, id) {
  const bodies = [];
  try { bodies.push(JSON.parse(text)); } catch { /* SSE or non-JSON */ }
  // Server-sent events: lines end in CRLF, LF or CR; an event is dispatched only at a blank line (an unterminated final event
  // never was), and its consecutive data: lines are JOINED with \n before parsing.
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  lines.pop();   // the last element is an unterminated line, or the artifact after the final line ending: neither dispatches anything
  let data = [];
  const dispatch = () => { if (data.length) { try { bodies.push(JSON.parse(data.join('\n'))); } catch { /* partial or non-JSON event */ } } data = []; };
  for (const l of lines) { if (l === '') dispatch(); else if (l.startsWith('data:')) data.push(l.slice(5).replace(/^ /, '')); }
  return bodies.find((b) => b && typeof b === 'object' && !Array.isArray(b) && b.id === id) ?? null;
}

// The active workload targets only the scale fixture's memory (scripts/e2e/scale-fixture.mjs: <org>:<seed>-<count>).
export const ACTIVE_MEMORY_RE = /^e2e-alpha:perf-2899-[0-9]{4,7}$/;
const MAX_CALL_TIMEOUT_MS = 120_000;
const GRACE_MS = 30_000;            // a call in flight at the end of the window may finish, within this
export const MIN_RATE_PER_MIN = 0.1, MAX_RATE_PER_MIN = 600, MAX_CLIENTS = 1000;   // 1000 = MCP_MAX_SESSIONS_PER_PRINCIPAL's ceiling
// A sleep that ends at once on abort and leaves no timer or listener behind.
export function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    let t;
    const done = () => { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); };
    t = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

// #5841: N clients, one session each, each calling tools on absolute deadlines every 60000/ratePerMin ms, staggered across
// the interval. A client has at most one call in flight; a slot whose deadline passed while its previous call was still
// in flight is MISSED (counted, not queued), so the record states the offered load: total + missed. Outcomes are counted,
// never thrown: ok, evicted (a client whose own session was dropped: 404 or an envelope error -32001; the client stops),
// errors (anything else, including a tool error, a timeout or a transport failure). Output: counts and percentiles only.
// `latency` covers EVERY call made (failed and timed-out ones included, so a slow error is not hidden); `okLatency` covers
// the successful ones alone.
export async function runActive({ base, key, durationMs, signal, fetchImpl, now, clients, ratePerMin, memory, sleep, callTimeoutMs = MAX_CALL_TIMEOUT_MS }) {
  if (!Number.isInteger(clients) || clients < 1 || clients > MAX_CLIENTS) throw new Error(`clients must be an integer from 1 to ${MAX_CLIENTS}`);
  if (!Number.isFinite(ratePerMin) || ratePerMin < MIN_RATE_PER_MIN || ratePerMin > MAX_RATE_PER_MIN) throw new Error(`ratePerMin must be a number from ${MIN_RATE_PER_MIN} to ${MAX_RATE_PER_MIN}`);
  if (!ACTIVE_MEMORY_RE.test(memory ?? '')) throw new Error('memory must be the scale fixture memory (e2e-alpha:perf-2899-<count>)');
  const counts = { ok: 0, capRefused: 0, other: 0, closeOk: 0, closeFailed: 0, missingSession: 0 };
  const calls = { total: 0, ok: 0, errors: 0, evicted: 0, missed: 0, startupFailed: 0, byTool: {}, okByTool: {}, errorCodes: {} };
  const latencies = [];        // successful calls only
  const allLatencies = [];     // EVERY call that was made, failed or timed out included (Ask 4: each call's latency and outcome)
  const startAt = now();
  const end = startAt + durationMs;
  const interval = 60_000 / ratePerMin;
  const hdrs = (sid) => ({ accept: 'application/json, text/event-stream', 'content-type': 'application/json', authorization: `Bearer ${key}`, 'mcp-session-id': sid });
  // A sleep never outlives the window or an abort, and an abort leaves no timer behind (sleep(ms, signal) contract).
  const sleepUntil = (at) => { const ms = Math.min(at, end) - now(); return ms > 0 ? sleep(ms, signal) : Promise.resolve(); };
  // Every request (open, handshake, call, body read) is bounded by the run's abort and by the time left in the window plus a
  // short grace for a call already in flight, never by the full per-call timeout alone.
  const timed = (grace = GRACE_MS) => {
    const t = AbortSignal.timeout(Math.max(1, Math.min(callTimeoutMs, end - now() + grace)));
    return signal ? AbortSignal.any([signal, t]) : t;
  };
  // A failed call's bracketed code ([forbidden]...) or its HTTP status / 'transport': a closed, short label, never message text.
  const codeOf = (text, status) => { const m = /\[([a-z][a-z0-9_]{1,40})\]/.exec(text ?? ''); return m ? m[1] : status ? `http_${status}` : 'transport'; };
  const noteErr = (name, text, status) => { calls.errors++; counts.other++; const k = `${name}:${codeOf(text, status)}`; calls.errorCodes[k] = (calls.errorCodes[k] ?? 0) + 1; };
  async function client(i) {
    const t0 = startAt + (interval * i) / clients;
    const slots = Math.max(0, Math.ceil((end - t0) / interval));   // this client's slots inside the window: t0 + k*interval < end
    // A client that never starts sends nothing: every one of its slots is missed, so calls made + missed is always the offered total.
    const failStartup = () => { calls.startupFailed++; calls.missed += slots; };
    // Startup has no grace: it ends with the window (a client that is not ready by then is not counted open).
    const r = await initialize(base, key, fetchImpl, timed(0)).catch(() => ({ status: 0, sid: null }));
    if (r.status === 429) { counts.capRefused++; calls.missed += slots; return; }
    if (r.status !== 200) return failStartup();
    if (!r.sid) { counts.missingSession++; calls.missed += slots; return; }
    // The handshake must succeed before the client counts as opened: a failed one is a startup failure (its own counter), not a tool error.
    const ready = now() < end && await fetchImpl(`${base}/mcp`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), headers: hdrs(r.sid), signal: timed(0) })
      .then(async (x) => { await x.text(); return x.status >= 200 && x.status < 300; }).catch(() => false);
    if (!ready || now() >= end) return failStartup();
    counts.ok++;
    let slot = 0;
    while (slot < slots) {
      await sleepUntil(t0 + slot * interval);
      if (signal?.aborted) return;
      if (now() >= end) { calls.missed += slots - slot; return; }   // the window closed during an earlier call: every remaining slot was due and unsent
      // slots whose deadline passed while the previous call was in flight are missed, not stacked
      const due = Math.min(slots, Math.floor((now() - t0) / interval) + 1);
      if (due > slot + 1) { calls.missed += due - slot - 1; slot = due - 1; }
      const { name, arguments: args } = activeToolCall(i, slot, memory);
      const t1 = now();
      calls.total++;
      calls.byTool[name] = (calls.byTool[name] ?? 0) + 1;
      const id = 2 + slot;
      slot++;
      try {
        const res = await fetchImpl(`${base}/mcp`, { method: 'POST', headers: hdrs(r.sid), signal: timed(),
          body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) });
        const text = await res.text();
        const env = rpcEnvelope(text, id);
        if (res.status === 404 || env?.error?.code === -32001) { calls.evicted++; return; }
        if (res.status === 200 && env && env.error === undefined && env.result !== undefined && env.result?.isError !== true) {
          calls.ok++; calls.okByTool[name] = (calls.okByTool[name] ?? 0) + 1; latencies.push(now() - t1);
        } else noteErr(name, text, res.status);
      } catch { noteErr(name, '', 0); }
      finally { allLatencies.push(now() - t1); }
    }
  }
  await Promise.all(Array.from({ length: clients }, (_, i) => client(i)));
  return { counts, probe: 'not exercised', active: { clients, ratePerMin, ...calls, latency: latencyPercentiles(allLatencies) ?? { requests: 0 }, okLatency: latencyPercentiles(latencies) ?? { requests: 0 } }, startAt, endAt: now() };
}

// #4448: a simple request on a held session, timed. tools/list needs the initialized notification first
// (the same open() sequence the server's own MCP tests use); latencies are wall-clock round trips.
// #4453 BLIND review: a 200 can still carry a JSON-RPC error object — in a JSON body or an SSE data
// line. That is a failed request, not a slow one, so it counts under errors, never as a latency.
// #4453 N7: a 200 with neither a result nor an error is not a sample either.
function jsonRpcResult(text) {
  const bodies = [];
  try { bodies.push(JSON.parse(text)); } catch { /* SSE or non-JSON */ }
  for (const m of String(text).matchAll(/data:\s*(\{.*\})/g)) { try { bodies.push(JSON.parse(m[1])); } catch { /* partial line */ } }
  return bodies.some((b) => b && typeof b === 'object' && b.error === undefined && b.result !== undefined);
}

export async function probeHeldSession({ base, key, sid, n = 50, fetchImpl = fetch, now = Date.now }) {
  const post = (body) => fetchImpl(`${base}/mcp`, { method: 'POST', body: JSON.stringify(body),
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', authorization: `Bearer ${key}`, 'mcp-session-id': sid } });
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }).then((r) => r.text()).catch(() => {});
  const latencies = [];
  let errors = 0;
  for (let i = 0; i < n; i++) {
    const t0 = now();
    try {
      const res = await post({ jsonrpc: '2.0', id: 2 + i, method: 'tools/list', params: {} });
      const body = await res.text();
      if (res.status === 200 && jsonRpcResult(body)) latencies.push(now() - t0); else errors++;
    } catch { errors++; }
  }
  const p = latencyPercentiles(latencies);
  return { method: 'tools/list', ...(p ?? { requests: 0 }), errors };
}

// Nearest-rank percentiles over round-trip latencies; requests is the successful count.
export function latencyPercentiles(samples) {
  if (!samples.length) return null;
  const s = [...samples].sort((a, b) => a - b);
  const at = (p) => s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
  return { requests: s.length, minMs: s[0], p50Ms: at(50), p95Ms: at(95), p99Ms: at(99), maxMs: s[s.length - 1] };
}

// A refused request is data, not evidence that a workload ran successfully.
// #5841: an active point is valid only with zero cap refusals and zero evictions (issue #5841 Ask 5): otherwise it measured
// eviction, not load. Call errors do NOT invalidate it: past saturation they ARE the measurement (P2028 pool timeouts at 1,000
// clients), and the report states them with their codes; a point is also refused unless every tool of the mix had at least one successful call (a principal that cannot write must not pass on reads). `active` is the run's calls block.
export function workloadValid(workload, c, active) {
  if (workload === 'active') return !!active && c.missingSession === 0 && c.capRefused === 0 && active.evicted === 0 && c.ok === active.clients && active.ok > 0 && Object.keys(ACTIVE_MIX.reduce((m, t) => ({ ...m, [t]: 1 }), {})).every((t) => (active.okByTool?.[t] ?? 0) > 0);
  return c.other === 0 && c.missingSession === 0 && c.closeFailed === 0
    && (workload === 'idle' || c.ok > 0)
    && (workload !== 'closed' || (c.capRefused === 0 && c.closeOk === c.ok));
}

/**
 * #2627: whether this module is the process's main script: exactly Node's own import.meta.main (Node 22.18+ and 24.2+;
 * the e2e image is 22.22). It is true for a direct, symlinked, spaced or --preserve-symlinks-main launch, and false for
 * any import, whatever argv[1] holds (#4608 BLIND F1). There is no argv[1] fallback: argv[1] cannot tell
 * `node load.mjs` from `node -e 'import("load.mjs")' load.mjs` (#4608 BLIND delta). On a Node without import.meta.main
 * this module refuses to load at all, for a launch and an import alike (the guard at the top), so it never passes.
 */
export function isMainModule(nodeMain) {
  return nodeMain === true;
}


const COUNT_KEYS = ['ok', 'capRefused', 'other', 'closeOk', 'closeFailed', 'missingSession'];
/**
 * #2627: positive evidence that the driver ran the requested workload. `text` is the generator's whole stdout and
 * must be exactly one load record: kind 'load', this workload, every count a non-negative integer, numeric startAt
 * and endAt, and counts that pass workloadValid. Anything else, including empty or no-op output, is not a load.
 */
export function loadRecordOk(text, workload) {
  const lines = String(text).trim().split('\n');
  if (lines.length !== 1) return false;
  let r;
  try { r = JSON.parse(lines[0]); } catch { return false; }
  if (!r || typeof r !== 'object' || Array.isArray(r) || r.kind !== 'load' || r.workload !== workload) return false;
  try { parseWorkload(workload); } catch { return false; }
  if (!COUNT_KEYS.every((k) => Number.isInteger(r[k]) && r[k] >= 0)) return false;
  if (!Number.isFinite(r.startAt) || !Number.isFinite(r.endAt)) return false;
  if (workload === 'active') {
    const a = r.active;
    if (!a || typeof a !== 'object') return false;
    if (!['clients', 'total', 'ok', 'errors', 'evicted', 'missed', 'startupFailed'].every((k) => Number.isInteger(a[k]) && a[k] >= 0)) return false;
    return workloadValid(workload, r, a);
  }
  return workloadValid(workload, r);
}

if (isMainModule(import.meta.main)) {
  const [base, workload, durS] = process.argv.slice(2);
  const key = process.env.HADRON_DIAG_KEY;
  if (!key) { console.error('HADRON_DIAG_KEY is required'); process.exit(2); }
  // 25 mirrors the server default (src/mcp/transportBounds.ts DEFAULT_MAX_SESSIONS_PER_PRINCIPAL)
  // and compose.patch's ${DIAG_SESSION_CAP:-25}; scripts/ is standalone, so the constant cannot be
  // imported — computed once for run() and the line (#4453 BLIND review).
  const cap = Number(process.env.DIAG_SESSION_CAP) || 25;
  // #5841: the active workload runs DIAG_ACTIVE_CLIENTS clients (default: the cap) at DIAG_ACTIVE_RATE calls/min each
  // against DIAG_ACTIVE_MEMORY (the scale fixture memory urn, <org>:<memory>).
  const { counts, probe, startAt, endAt, active } = await run({ base, key, workload, durationMs: Number(durS) * 1000,
    cap, probeN: Number(process.env.DIAG_PROBE_N) || 0,
    clients: envNumber(process.env.DIAG_ACTIVE_CLIENTS, cap), ratePerMin: envNumber(process.env.DIAG_ACTIVE_RATE, DEFAULT_ACTIVE_RATE_PER_MIN),
    memory: process.env.DIAG_ACTIVE_MEMORY });
  // The session id never reaches the output; the line is counts, latencies and epoch ms only.
  const line = { kind: 'load', workload, cap, startAt, endAt, probe, ...(active ? { active } : {}), ...counts };
  const text = JSON.stringify(line);
  assertSecretFree(text);
  console.log(text);
  if (!workloadValid(workload, counts, active)) { console.error('workload failed acceptance; diagnosis is invalid'); process.exit(5); }
}
