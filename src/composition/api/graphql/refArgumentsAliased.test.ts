/**
 * Aliased root fields that share one ref variable: each field answers with the typed ref refusal, at its
 * own path, and the request as a whole answers within a fixed time budget.
 *
 * Boots the REAL server (createServerOnCleanDb, #3066) and POSTs signed out. Asserting the typed refusal
 * at every alias path shows each field executed and reached the ref check, so an early rejection of the
 * request cannot satisfy this test.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServerOnCleanDb } from '../../../shared/test/startServerFixture.js';

let server: Server | undefined;
let base = '';

beforeEach(async () => {
  const created = httpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve, reject) => {
    created.once('error', reject);
    created.listen(0, '127.0.0.1', () => { created.off('error', reject); resolve(); });
  });
  server = created;
  base = `http://127.0.0.1:${(created.address() as AddressInfo).port}`;
});
afterEach(async () => {
  if (server?.listening) await new Promise<void>((resolve, reject) => server!.close((e) => e ? reject(e) : resolve()));
  server = undefined;
});

const ALIASES = 100;
const SUFFIX_REPEATS = 10_000;
const TIME_BUDGET_MS = 5000;
const ABORT_MS = 20_000;
const REF = 'hrn:memory:acme.example:notes' + '@a.example'.repeat(SUFFIX_REPEATS);

describe('aliased ref arguments', () => {
  it('each aliased field reaches the ref check and answers typed, within the time budget, with the body read in full', async () => {
    const fields = Array.from({ length: ALIASES }, (_, i) => `m${i}: memory(ref: $r) { name }`).join(' ');
    const started = performance.now();
    const res = await fetch(`${base}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'apollo-require-preflight': 'true' },
      body: JSON.stringify({ query: `query Q($r: ID!) { ${fields} }`, variables: { r: REF } }),
      signal: AbortSignal.timeout(ABORT_MS),
    });
    const json = await res.json() as {
      data?: Record<string, unknown> | null;
      errors?: Array<{ path?: unknown[]; extensions?: { code?: string } }>;
    };
    const totalMs = performance.now() - started;

    expect(res.status).toBe(200);
    expect(json.errors).toHaveLength(ALIASES);
    for (let i = 0; i < ALIASES; i += 1) {
      expect(json.data?.[`m${i}`]).toBeNull();
      const err = json.errors!.find((e) => (e.path ?? [])[0] === `m${i}`);
      expect(err?.extensions?.code, `alias m${i}`).toBe('URN_NOT_QUALIFIED');
    }
    expect(json.errors!.map((e) => e.extensions?.code)).not.toContain('INTERNAL_SERVER_ERROR');
    expect(totalMs).toBeLessThan(TIME_BUDGET_MS);
  }, 60_000);
});
