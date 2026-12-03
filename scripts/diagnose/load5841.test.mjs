// #5841: the active workload. Injected clock, sleep and fetchImpl; no server, stack or private anything is touched.
import { test, expect, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { abortableSleep, ACTIVE_MIX, activeToolCall, envNumber, loadRecordOk, parseWorkload, rpcEnvelope, run, workloadValid } from './load.mjs';
import { assertSecretFree } from './sampler.mjs';

const memory = 'e2e-alpha:perf-2899-1000';
const ok = '{"jsonrpc":"2.0","result":{"content":[]}}';
const reply = (status, body = '{}', sid = null) => ({ status, headers: { get: (h) => (h === 'mcp-session-id' ? sid : null) }, text: async () => body });

// A fake server: initialize hands out sessions, tools/call goes to `onCall`.
function fakeServer(onCall = () => reply(200, ok), onNotify = () => reply(200)) {
  const calls = [];
  let sessions = 0;
  const fetchImpl = async (_u, init) => {
    const b = JSON.parse(init.body);
    if (b.method === 'initialize') return reply(200, '{}', `s${++sessions}`);
    if (b.method === 'tools/call') {
      calls.push({ sid: init.headers['mcp-session-id'], name: b.params.name, args: b.params.arguments });
      const r = await onCall(b, calls.length);
      // answer the way the server does: the envelope carries the request's id (a JSON body unless the fake already sent SSE)
      const text = await r.text();
      if (text.startsWith('{"jsonrpc"')) return { ...r, text: async () => JSON.stringify({ ...JSON.parse(text), id: b.id }) };
      return { ...r, text: async () => text.replaceAll('"id":"ID"', `"id":${b.id}`) };
    }
    if (b.method === 'notifications/initialized') return onNotify(init.headers['mcp-session-id']);
    return reply(200, '{}');
  };
  return { fetchImpl, calls };
}
// Virtual time with a real scheduler: sleep(ms) parks the caller until the clock reaches t+ms; `drive` advances the clock
// to the earliest parked wake whenever every client is parked (so concurrent clients keep their own timelines).
function clock() {
  const c = { t: 0, q: [], now: () => c.t, sleep: (ms) => new Promise((res) => { c.q.push({ at: c.t + ms, res }); }) };
  c.drive = async (p) => {
    let done = false; p.then(() => { done = true; }, () => { done = true; });
    while (!done) {
      for (let i = 0; i < 50; i++) await Promise.resolve();
      if (done) break;
      if (!c.q.length) { await new Promise((r) => setTimeout(r, 0)); continue; }
      c.q.sort((a, b) => a.at - b.at);
      const w = c.q.shift(); c.t = Math.max(c.t, w.at); w.res();
    }
    return p;
  };
  return c;
}

const go = (c, srv, over = {}) => c.drive(run({ base: 'http://x', key: 'synthetic-key', workload: 'active', durationMs: 300_000, cap: 100, clients: 2, ratePerMin: 6, memory, fetchImpl: srv.fetchImpl, now: c.now, sleep: c.sleep, ...over }));

test('active parses, and the mix is exactly 60/25/15', () => {
  expect(parseWorkload('active', 100).active).toBe(true);
  const n = (t) => ACTIVE_MIX.filter((x) => x === t).length;
  expect([n('hadron_get_node'), n('hadron_find_nodes'), n('hadron_update_node')]).toEqual([12, 5, 3]);
  expect(ACTIVE_MIX).toHaveLength(20);
});

test('tool calls address only the scale fixture memory', () => {
  for (let c = 0; c < 30; c++) for (let n = 0; n < 40; n++) {
    const { name, arguments: a } = activeToolCall(c, n, memory);
    if (name === 'hadron_find_nodes') expect(a.memoryUrn).toBe('hrn:mem:e2e-alpha:perf-2899-1000');
    else expect(a.urn).toMatch(/^hrn:node:e2e-alpha:perf-2899-1000:g0[0-9]{3}$/);
  }
});

test('rate and mix over a window: 100 clients at 6/min for 5 min, one call per 10 s each', async () => {
  const c = clock(); const srv = fakeServer();
  const r = await go(c, srv, { clients: 100 });
  expect(r.active.clients).toBe(100);
  expect(r.active.total).toBeGreaterThanOrEqual(100 * 29);
  expect(r.active.total).toBeLessThanOrEqual(100 * 30);
  expect(r.active.ok).toBe(r.active.total);
  expect(r.active.missed).toBe(0);
  const share = (t) => (r.active.byTool[t] ?? 0) / r.active.total;
  expect(share('hadron_get_node')).toBeCloseTo(0.6, 1);
  expect(share('hadron_find_nodes')).toBeCloseTo(0.25, 1);
  expect(share('hadron_update_node')).toBeCloseTo(0.15, 1);
  expect(new Set(srv.calls.map((x) => x.sid)).size).toBe(100);
  expect(workloadValid('active', r.counts, r.active)).toBe(true);
});

// LOCAL F1: a slow error must show in the latency, labelled apart from the successes.
test('latency covers every call, failed ones included; okLatency covers successes alone', async () => {
  const c = clock();
  const srv = fakeServer((_b, i) => { if (i === 1) { c.t += 9_000; return reply(200, '{"jsonrpc":"2.0","result":{"isError":true,"content":[{"type":"text","text":"[x] e"}]}}'); } c.t += 1; return reply(200, ok); });
  const r = await go(c, srv);
  expect(r.active.errors).toBe(1);
  expect(r.active.latency.maxMs).toBe(9_000);
  expect(r.active.latency.requests).toBe(r.active.total);
  expect(r.active.okLatency.maxMs).toBe(1);
  expect(r.active.okLatency.requests).toBe(r.active.ok);
});

// LOCAL F2: every target exists at the smallest admitted fixture (1000 rows: g0000..g0989 are folders, the last ten are the deep path).
test('no target is past g0989, so the minimum fixture has every node', () => {
  for (let c = 0; c < 1000; c++) for (let n = 0; n < 60; n++) {
    const { arguments: a } = activeToolCall(c, n, memory);
    if (a.urn) expect(Number(a.urn.slice(-4))).toBeLessThanOrEqual(989);
  }
});

test('latency is measured per call and reported as percentiles', async () => {
  const c = clock();
  const r = await go(c, fakeServer(() => { c.t += 12; return reply(200, ok); }));
  expect(r.active.latency).toMatchObject({ minMs: 12, p50Ms: 12, p99Ms: 12, maxMs: 12 });
});

// BLIND P2: the schedule is absolute, so a slow answer does not lower the offered rate.
test('a 4 s answer does not stretch the 10 s period: request START times stay on the deadlines', async () => {
  const c = clock(); const starts = [];
  const srv = fakeServer(() => { starts.push(c.t); c.t += 4_000; return reply(200, ok); });
  const r = await go(c, srv, { clients: 1 });
  expect(r.active.missed).toBe(0);
  expect(r.active.total).toBeGreaterThanOrEqual(29);
  for (let i = 1; i < starts.length; i++) expect(starts[i] - starts[i - 1]).toBe(10_000);
});

test('slots that fall due while a call is in flight are counted as missed, never stacked', async () => {
  const c = clock();
  const r = await go(c, fakeServer(() => { c.t += 25_000; return reply(200, ok); }), { clients: 1 });
  expect(r.active.missed).toBeGreaterThan(0);
  expect(r.active.total + r.active.missed).toBeGreaterThanOrEqual(28);   // offered = made + missed
  expect(r.active.total).toBeLessThan(15);
});

test('an error is counted, never thrown, and is reported rather than refused', async () => {
  const c = clock();
  const srv = fakeServer((_b, i) => (i === 2 ? reply(500) : i === 3 ? (() => { throw new Error('synthetic'); })() : i === 4 ? reply(200, '{"jsonrpc":"2.0","result":{"isError":true}}') : reply(200, ok)));
  const r = await go(c, srv);
  expect(r.active.errors).toBe(3);
  expect(r.active.ok).toBe(r.active.total - 3);
  expect(workloadValid('active', r.counts, r.active)).toBe(true);
});

test('a principal that cannot write does not pass on reads: every tool of the mix needs a success', async () => {
  const c = clock();
  const srv = fakeServer((b) => (b.params.name === 'hadron_update_node'
    ? reply(200, '{"jsonrpc":"2.0","result":{"isError":true,"content":[{"type":"text","text":"[forbidden] no"}]}}') : reply(200, ok)));
  const r = await go(c, srv, { clients: 4 });
  expect(r.active.okByTool.hadron_update_node ?? 0).toBe(0);
  expect(r.active.ok).toBeGreaterThan(0);
  expect(workloadValid('active', r.counts, r.active)).toBe(false);
});

test('an eviction (404 or an envelope error -32001) is one eviction per client, the client stops, the point is refused', async () => {
  const c = clock();
  const srv = fakeServer((_b, i) => (i === 1 ? reply(404) : i === 2 ? reply(200, '{"jsonrpc":"2.0","error":{"code":-32001}}') : reply(200, ok)));
  const r = await go(c, srv);
  expect(r.active.evicted).toBe(2);
  expect(workloadValid('active', r.counts, r.active)).toBe(false);
});

test('fields inside returned tool data are not protocol errors (nested isError / -32001), in JSON and in SSE', async () => {
  const c = clock();
  const nested = '{"jsonrpc":"2.0","result":{"content":[{"type":"text","text":"{\\"isError\\":true,\\"error\\":{\\"code\\":-32001}}"}],"structuredContent":{"isError":true,"code":-32001}}}';
  const sse = 'event: message\ndata: {"result":{"content":[{"type":"text","text":"\\"code\\": -32001 \\"isError\\": true"}]},"jsonrpc":"2.0","id":"ID"}\n\n';
  const r = await go(c, fakeServer((_b, i) => (i % 2 ? reply(200, nested) : reply(200, sse))), { durationMs: 100_000 });
  expect(r.active.errors).toBe(0);
  expect(r.active.evicted).toBe(0);
  expect(r.active.ok).toBe(r.active.total);
  expect(rpcEnvelope('data: {"id":2,"result":{}}\n\n', 2)).toEqual({ id: 2, result: {} });
  expect(rpcEnvelope('{"id":3,"result":{}}', 2)).toBeNull();
});

test('a cap refusal on open (429) is counted and refuses the point', async () => {
  const c = clock();
  let n = 0;
  const fetchImpl = async (_u, init) => {
    const b = JSON.parse(init.body);
    if (b.method === 'initialize') return ++n === 2 ? reply(429) : reply(200, '{}', `s${n}`);
    return reply(200, ok);
  };
  const r = await go(c, { fetchImpl });
  expect(r.counts.capRefused).toBe(1);
  expect(workloadValid('active', r.counts, r.active)).toBe(false);
});

test('a failed handshake is a startup failure: that client is not counted open and makes no calls', async () => {
  const c = clock();
  const srv = fakeServer(() => reply(200, ok), (sid) => (sid === 's2' ? reply(500) : reply(200)));
  const r = await go(c, srv);
  expect(r.counts.ok).toBe(1);
  expect(r.active.startupFailed).toBe(1);
  expect(r.counts.other).toBe(0);          // a startup failure is not a tool error
  expect(r.active.errors).toBe(0);
  expect(r.active.okByTool.hadron_get_node).toBeGreaterThan(0);   // the healthy client succeeded on every tool
  expect(r.active.okByTool.hadron_find_nodes).toBeGreaterThan(0);
  expect(r.active.okByTool.hadron_update_node).toBeGreaterThan(0);
  expect(new Set(srv.calls.map((x) => x.sid))).toEqual(new Set(['s1']));
  expect(workloadValid('active', r.counts, r.active)).toBe(false);
  // and a transport failure of the notification is the same
  const t = clock();
  const srv2 = fakeServer(() => reply(200, ok), (sid) => { if (sid === 's1') throw new Error('synthetic'); return reply(200); });
  const r2 = await go(t, srv2);
  expect(r2.counts.ok).toBe(1);
  expect(r2.active.startupFailed).toBe(1);
});

test('a stalled call times out and is counted; an abort ends the run, sleeps included', async () => {
  const c = clock();
  const stalled = { fetchImpl: async (_u, init) => {
    const b = JSON.parse(init.body);
    if (b.method === 'initialize') return reply(200, '{}', 's1');
    if (b.method !== 'tools/call') return reply(200);
    return new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted'))));
  } };
  const r = await go(c, stalled, { clients: 1, durationMs: 100_000, callTimeoutMs: 20 });
  expect(r.active.errors).toBeGreaterThan(0);
  expect(r.active.errorCodes['hadron_get_node:transport']).toBeGreaterThan(0);
  // abort during a sleep: the run ends without the virtual clock ever reaching the deadline
  const ac = new AbortController();
  const p = run({ base: 'http://x', key: 'k', workload: 'active', durationMs: 3_600_000, cap: 1, clients: 1, ratePerMin: 1, memory, fetchImpl: fakeServer().fetchImpl, now: Date.now, sleep: abortableSleep, signal: ac.signal });
  setTimeout(() => ac.abort(), 50);
  await expect(p).resolves.toMatchObject({ active: { clients: 1 } });
});

// BLIND delta P2: slot accounting is exact, including the slots that fall due during a call that overruns the window.
test('offered load is exact: calls made + slots missed = every slot inside the window, also when a call overruns it', async () => {
  const c = clock();
  const r = await go(c, fakeServer(() => { c.t += 25_000; return reply(200, ok); }), { clients: 1 });   // 300 s window, 10 s period: 30 slots
  expect(r.active.total + r.active.missed).toBe(30);
  const c2 = clock();
  const r2 = await go(c2, fakeServer(() => { c2.t += 4_000; return reply(200, ok); }), { clients: 1 });
  expect(r2.active.total).toBe(30);
  expect(r2.active.missed).toBe(0);
  // a call that starts inside the window and runs far past it: nothing is sent after the window closes
  const c3 = clock(); let started = 0;
  const r3 = await go(c3, fakeServer(() => { started++; c3.t += 400_000; return reply(200, ok); }), { clients: 1 });
  expect(started).toBe(1);
  expect(r3.active.total + r3.active.missed).toBe(30);
});

// BLIND delta P2: SSE is parsed by event: consecutive data: lines are joined, and an unrelated event may come first.
test('SSE: a response split over data lines, and an unrelated event before it, are found by id', () => {
  const split = 'event: message\ndata: {"jsonrpc":"2.0","id":5,\ndata: "result":{"content":[]}}\n\n';
  expect(rpcEnvelope(split, 5)).toEqual({ jsonrpc: '2.0', id: 5, result: { content: [] } });
  const two = 'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/message","params":{}}\n\nevent: message\ndata: {"jsonrpc":"2.0","id":6,"result":{}}\r\n\r\n';
  expect(rpcEnvelope(two, 6)).toEqual({ jsonrpc: '2.0', id: 6, result: {} });
  expect(rpcEnvelope(two, 7)).toBeNull();
  // CR-only and CRLF framing are valid SSE; an event with no terminating blank line was never dispatched
  expect(rpcEnvelope('event: message\rdata: {"jsonrpc":"2.0","id":8,"result":{}}\r\r', 8)).toEqual({ jsonrpc: '2.0', id: 8, result: {} });
  expect(rpcEnvelope('event: message\r\ndata: {"id":9,\r\ndata: "result":{}}\r\n\r\n', 9)).toEqual({ id: 9, result: {} });
  expect(rpcEnvelope('data: {"id":10,"result":{}}', 10)).toBeNull();
  expect(rpcEnvelope('data: {"id":11,"result":{}}\n\ndata: {"id":12,"result":{}}\n', 12)).toBeNull();
});

// BLIND delta P2: initialization and body reads are bounded too; the run never hangs past its window.
test('a stalled initialization, handshake and body read end at the timeout, each counted, the run still returns', async () => {
  const c = clock();
  const hang = (init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted'))));
  const r = await go(c, { fetchImpl: async (_u, init) => { const b = JSON.parse(init.body); if (b.method === 'initialize') return hang(init); return reply(200); } }, { clients: 2, durationMs: 50_000, callTimeoutMs: 20 });
  expect(r.active.startupFailed).toBe(2);
  expect(r.counts.ok).toBe(0);
  expect(workloadValid('active', r.counts, r.active)).toBe(false);
  const c2 = clock();
  const body = { fetchImpl: async (_u, init) => {
    const b = JSON.parse(init.body);
    if (b.method === 'initialize') return reply(200, '{}', 's1');
    if (b.method !== 'tools/call') return reply(200);
    return { status: 200, headers: { get: () => null }, text: () => hang(init) };
  } };
  const r2 = await go(c2, body, { clients: 1, durationMs: 100_000, callTimeoutMs: 20 });
  expect(r2.active.errors).toBeGreaterThan(0);
});

// BLIND delta-2 P2: a client that never starts still has offered slots, so total + missed is the offered total of ALL clients.
test('a client that fails to start counts all its slots as missed: the offered total stays exact', async () => {
  const c = clock();
  const srv = fakeServer(() => reply(200, ok), (sid) => (sid === 's2' ? reply(500) : reply(200)));
  const r = await go(c, srv);   // 2 clients, 300 s window, 10 s period: 30 slots each
  expect(r.active.startupFailed).toBe(1);
  expect(r.active.total + r.active.missed).toBe(60);
  const c2 = clock(); let n = 0;
  const r2 = await go(c2, { fetchImpl: async (_u, init) => { const b = JSON.parse(init.body); if (b.method === 'initialize') return ++n === 1 ? reply(200, '{}', null) : reply(200, '{}', `s${n}`); return reply(200, ok); } });
  expect(r2.counts.missingSession).toBe(1);
  expect(r2.active.total + r2.active.missed).toBe(60);
  const c3 = clock(); let m = 0;
  const r3 = await go(c3, { fetchImpl: async (_u, init) => { const b = JSON.parse(init.body); if (b.method === 'initialize') return ++m === 1 ? reply(429) : reply(200, '{}', `s${m}`); return reply(200, ok); } });
  expect(r3.counts.capRefused).toBe(1);
  expect(r3.active.total + r3.active.missed).toBe(60);
});

// BLIND delta-2 P2: the run deadline, not the call timeout, ends a stalled startup; nothing is counted open after the window.
test('a stalled initialization or handshake is cut at the window end, not after the call timeout', async () => {
  const hang = (init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted'))));
  for (const stallAt of ['initialize', 'notifications/initialized']) {
    const c = clock(); const t0 = Date.now();
    const r = await go(c, { fetchImpl: async (_u, init) => {
      const b = JSON.parse(init.body);
      if (b.method === 'initialize') return stallAt === 'initialize' ? hang(init) : reply(200, '{}', 's1');
      if (b.method === stallAt) return hang(init);
      return reply(200, ok);
    } }, { clients: 1, durationMs: 40, ratePerMin: 600 });   // the 120 s call timeout would be 3,000x the window
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(r.counts.ok).toBe(0);
    expect(r.active.startupFailed).toBe(1);
    expect(r.active.total + r.active.missed).toBe(1);
  }
});

test('abortableSleep: abort or completion leaves no timer and no abort listener behind', async () => {
  vi.useFakeTimers();
  try {
    const track = () => { let n = 0; const sig = new AbortController().signal; const add = sig.addEventListener.bind(sig), rm = sig.removeEventListener.bind(sig);
      sig.addEventListener = (...a) => { n++; return add(...a); }; sig.removeEventListener = (...a) => { n--; return rm(...a); }; return { sig, live: () => n }; };
    // normal completion
    const a = track(); const pa = abortableSleep(1000, a.sig);
    expect(vi.getTimerCount()).toBe(1); expect(a.live()).toBe(1);
    vi.advanceTimersByTime(1000); await pa;
    expect(vi.getTimerCount()).toBe(0); expect(a.live()).toBe(0);
    // abort
    const ac = new AbortController(); const b = (() => { const sig = ac.signal; let n = 0; const add = sig.addEventListener.bind(sig), rm = sig.removeEventListener.bind(sig);
      sig.addEventListener = (...x) => { n++; return add(...x); }; sig.removeEventListener = (...x) => { n--; return rm(...x); }; return { live: () => n }; })();
    const pb = abortableSleep(3_600_000, ac.signal);
    expect(vi.getTimerCount()).toBe(1);
    ac.abort(); await pb;
    expect(vi.getTimerCount()).toBe(0); expect(b.live()).toBe(0);
    // already aborted: no timer is ever created
    await abortableSleep(1000, AbortSignal.abort());
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

// BLIND delta P2: the CLI path applies the same bounds; a supplied bad value never becomes a default.
test('the CLI refuses a supplied bad rate or client count, and a non-fixture memory', () => {
  const here = new URL('./load.mjs', import.meta.url).pathname;
  const run1 = (env) => spawnSync(process.execPath, [here, 'http://127.0.0.1:1', 'active', '1'], { env: { ...process.env, HADRON_DIAG_KEY: 'synthetic-key', DIAG_ACTIVE_MEMORY: memory, ...env }, encoding: 'utf8' });
  for (const [env, re] of [[{ DIAG_ACTIVE_RATE: '0' }, /ratePerMin/], [{ DIAG_ACTIVE_RATE: 'junk' }, /ratePerMin/], [{ DIAG_ACTIVE_RATE: '0.01' }, /ratePerMin/], [{ DIAG_ACTIVE_CLIENTS: '1000000000' }, /clients/], [{ DIAG_ACTIVE_CLIENTS: '0' }, /clients/], [{ DIAG_ACTIVE_MEMORY: 'acme:perf-2899-1000' }, /memory/]]) {
    const r = run1(env);
    expect(r.status, JSON.stringify(env)).not.toBe(0);
    expect(r.stderr).toMatch(re);
    expect(r.stderr).not.toContain('synthetic-key');
  }
});

test('bad arguments are refused loudly, and a supplied setting never falls back to a default', async () => {
  const base = { base: 'http://x', key: 'k', workload: 'active', durationMs: 1, fetchImpl: fakeServer().fetchImpl };
  for (const bad of [0, 1.5, 1001, 1e9, Infinity]) await expect(run({ ...base, clients: bad, memory })).rejects.toThrow(/clients/);
  for (const bad of [0, -1, Infinity, NaN, 601, 0.05]) await expect(run({ ...base, clients: 1, ratePerMin: bad, memory })).rejects.toThrow(/ratePerMin/);
  for (const bad of ['no-colon', 'e2e-alpha:other-memory', 'acme:perf-2899-1000', 'e2e-alpha:perf-2899-1000:extra', undefined]) await expect(run({ ...base, clients: 1, memory: bad })).rejects.toThrow(/memory/);
  expect(envNumber(undefined, 6)).toBe(6);
  expect(envNumber('', 6)).toBe(6);
  expect(envNumber('0', 6)).toBe(0);
  expect(Number.isNaN(envNumber('junk', 6))).toBe(true);
  expect(envNumber('Infinity', 6)).toBe(Infinity);
});

test('output is counts and percentiles only: no key, no session id, secret-free', async () => {
  const c = clock(); const srv = fakeServer();
  const r = await go(c, srv, { durationMs: 300_000 });
  const line = JSON.stringify({ kind: 'load', workload: 'active', cap: 2, startAt: r.startAt, endAt: r.endAt, probe: r.probe, active: r.active, ...r.counts });
  expect(line).not.toContain('synthetic-key');
  expect(line).not.toMatch(/"s\d+"/);
  expect(() => assertSecretFree(line)).not.toThrow();
  expect(loadRecordOk(line, 'active')).toBe(true);
  expect(loadRecordOk(line.replace('"evicted":0', '"evicted":1'), 'active')).toBe(false);
  expect(loadRecordOk(line.replace(/"active":\{.*"okLatency":\{[^}]*\}\}/, ''), 'active')).toBe(false);
});

test('a failed call is labelled by its bracketed code, never by message text', async () => {
  const c = clock();
  const srv = fakeServer(() => reply(200, '{"jsonrpc":"2.0","result":{"isError":true,"content":[{"type":"text","text":"[forbidden] secret words"}]}}'));
  const r = await go(c, srv, { clients: 1, durationMs: 20_000 });
  expect(r.active.errorCodes).toEqual({ 'hadron_get_node:forbidden': r.active.errors });
  expect(r.active.errors).toBeGreaterThan(0);
  expect(JSON.stringify(r.active)).not.toContain('secret words');
});

import { readFileSync } from 'node:fs';
test('run.sh drives the active workload as the org-owner fixture user, not the READER shared key', () => {
  const sh = readFileSync(new URL('./run.sh', import.meta.url), 'utf8');
  expect(sh).toMatch(/if \[ "\$workload" = active \]; then credjs=.*c\['alpha-admin'\]/);
});
