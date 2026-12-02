// #5841: the active workload. Injected clock, sleep and fetchImpl; no server, stack or private anything is touched.
import { test, expect } from 'vitest';
import { ACTIVE_MIX, activeToolCall, loadRecordOk, parseWorkload, run, workloadValid } from './load.mjs';
import { assertSecretFree } from './sampler.mjs';

const memory = 'e2e-alpha:perf-2899-1000';
const ok = '{"jsonrpc":"2.0","result":{"content":[]}}';
const reply = (status, body = '{}', sid = null) => ({ status, headers: { get: (h) => (h === 'mcp-session-id' ? sid : null) }, text: async () => body });

// A fake server: initialize hands out sessions, tools/call goes to `onCall`.
function fakeServer(onCall = () => reply(200, ok)) {
  const calls = [];
  let sessions = 0;
  const fetchImpl = async (_u, init) => {
    const b = JSON.parse(init.body);
    if (b.method === 'initialize') return reply(200, '{}', `s${++sessions}`);
    if (b.method === 'tools/call') { calls.push({ sid: init.headers['mcp-session-id'], name: b.params.name, args: b.params.arguments }); return onCall(b, calls.length); }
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
    else expect(a.urn).toMatch(/^hrn:node:e2e-alpha:perf-2899-1000:g\d{4}$/);
  }
});

test('rate and mix over a window: 100 clients at 6/min for 5 min, one call per 10 s each', async () => {
  const c = clock(); const srv = fakeServer();
  const r = await c.drive(run({ base: 'http://x', key: 'synthetic-key', workload: 'active', durationMs: 300_000, cap: 100, clients: 100, ratePerMin: 6, memory, fetchImpl: srv.fetchImpl, now: c.now, sleep: c.sleep }));
  expect(r.active.clients).toBe(100);
  // Each client's call times are offset + k*10s inside the window: 30 calls per client, give or take the stagger edge.
  expect(r.active.total).toBeGreaterThanOrEqual(100 * 29);
  expect(r.active.total).toBeLessThanOrEqual(100 * 30);
  expect(r.active.ok).toBe(r.active.total);
  const share = (t) => (r.active.byTool[t] ?? 0) / r.active.total;
  expect(share('hadron_get_node')).toBeCloseTo(0.6, 1);
  expect(share('hadron_find_nodes')).toBeCloseTo(0.25, 1);
  expect(share('hadron_update_node')).toBeCloseTo(0.15, 1);
  expect(new Set(srv.calls.map((x) => x.sid)).size).toBe(100);   // one session per client
  expect(workloadValid('active', r.counts, r.active)).toBe(true);
});

test('latency is measured per call and reported as percentiles', async () => {
  const c = clock();
  const srv = fakeServer(() => { c.t += 12; return reply(200, ok); });
  const r = await c.drive(run({ base: 'http://x', key: 'k', workload: 'active', durationMs: 60_000, cap: 2, clients: 2, ratePerMin: 6, memory, fetchImpl: srv.fetchImpl, now: c.now, sleep: c.sleep }));
  expect(r.active.latency).toMatchObject({ minMs: 12, p50Ms: 12, p99Ms: 12, maxMs: 12 });
});

test('an error is counted, never thrown, and is reported rather than refused', async () => {
  const c = clock();
  const srv = fakeServer((_b, i) => (i === 2 ? reply(500) : i === 3 ? (() => { throw new Error('synthetic'); })() : i === 4 ? reply(200, '{"jsonrpc":"2.0","result":{"isError":true}}') : reply(200, ok)));
  const r = await c.drive(run({ base: 'http://x', key: 'k', workload: 'active', durationMs: 60_000, cap: 1, clients: 1, ratePerMin: 6, memory, fetchImpl: srv.fetchImpl, now: c.now, sleep: c.sleep }));
  expect(r.active.errors).toBe(3);
  expect(r.active.ok).toBe(r.active.total - 3);
  // errors are the measurement past saturation: reported with their counts, not a reason to refuse the point
  expect(workloadValid('active', r.counts, r.active)).toBe(true);
  // but a run where no call succeeded is not a measurement
  expect(workloadValid('active', r.counts, { ...r.active, ok: 0 })).toBe(false);
});

test('an eviction (404 or -32001) is counted as evicted and invalidates the point', async () => {
  const c = clock();
  const srv = fakeServer((_b, i) => (i === 1 ? reply(404) : i === 2 ? reply(200, '{"jsonrpc":"2.0","error":{"code":-32001}}') : reply(200, ok)));
  const r = await c.drive(run({ base: 'http://x', key: 'k', workload: 'active', durationMs: 60_000, cap: 1, clients: 1, ratePerMin: 6, memory, fetchImpl: srv.fetchImpl, now: c.now, sleep: c.sleep }));
  expect(r.active.evicted).toBe(2);
  expect(workloadValid('active', r.counts, r.active)).toBe(false);
});

test('a cap refusal on open (429) is counted and invalidates the point', async () => {
  const c = clock();
  let n = 0;
  const fetchImpl = async (_u, init) => {
    const b = JSON.parse(init.body);
    if (b.method === 'initialize') return ++n === 2 ? reply(429) : reply(200, '{}', `s${n}`);
    return reply(200, ok);
  };
  const r = await c.drive(run({ base: 'http://x', key: 'k', workload: 'active', durationMs: 30_000, cap: 2, clients: 2, ratePerMin: 6, memory, fetchImpl, now: c.now, sleep: c.sleep }));
  expect(r.counts.capRefused).toBe(1);
  expect(workloadValid('active', r.counts, r.active)).toBe(false);
});

test('bad arguments are refused loudly', async () => {
  const base = { base: 'http://x', key: 'k', workload: 'active', durationMs: 1, fetchImpl: fakeServer().fetchImpl };
  await expect(run({ ...base, clients: 0, memory })).rejects.toThrow(/clients/);
  await expect(run({ ...base, clients: 1, ratePerMin: 0, memory })).rejects.toThrow(/ratePerMin/);
  await expect(run({ ...base, clients: 1, memory: 'no-colon' })).rejects.toThrow(/memory/);
});

test('output is counts and percentiles only: no key, no session id, secret-free', async () => {
  const c = clock(); const srv = fakeServer();
  const r = await c.drive(run({ base: 'http://x', key: 'synthetic-key', workload: 'active', durationMs: 30_000, cap: 2, clients: 2, ratePerMin: 6, memory, fetchImpl: srv.fetchImpl, now: c.now, sleep: c.sleep }));
  const line = JSON.stringify({ kind: 'load', workload: 'active', cap: 2, startAt: r.startAt, endAt: r.endAt, probe: r.probe, active: r.active, ...r.counts });
  expect(line).not.toContain('synthetic-key');
  expect(line).not.toMatch(/"s\d+"/);
  expect(() => assertSecretFree(line)).not.toThrow();
  expect(loadRecordOk(line, 'active')).toBe(true);
  // a record with an eviction is not a valid active load
  expect(loadRecordOk(line.replace('"evicted":0', '"evicted":1'), 'active')).toBe(false);
  expect(loadRecordOk(line.replace(/"active":\{[^}]*\{[^}]*\}[^}]*\}/, ''), 'active')).toBe(false);
});

test('a failed call is labelled by its bracketed code, never by message text', async () => {
  const c = clock();
  const srv = fakeServer(() => reply(200, '{"jsonrpc":"2.0","result":{"isError":true,"content":[{"type":"text","text":"[forbidden] secret words"}]}}'));
  const r = await c.drive(run({ base: 'http://x', key: 'k', workload: 'active', durationMs: 20_000, cap: 1, clients: 1, ratePerMin: 6, memory, fetchImpl: srv.fetchImpl, now: c.now, sleep: c.sleep }));
  expect(Object.keys(r.active.errorCodes).every((k) => /^hadron_\w+:forbidden$/.test(k))).toBe(true);
  expect(JSON.stringify(r.active)).not.toContain('secret words');
});

import { readFileSync } from 'node:fs';
test('run.sh drives the active workload as the org-owner fixture user, not the READER shared key', () => {
  const sh = readFileSync(new URL('./run.sh', import.meta.url), 'utf8');
  expect(sh).toMatch(/if \[ "\$workload" = active \]; then credjs=.*c\['alpha-admin'\]/);
});
