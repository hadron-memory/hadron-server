// Run inside the disposable app container; never logs fixture credentials or OAuth state.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The defaults are the disposable stack's; the overrides exist so a test can point the walk at a local stub (#6221).
const base = process.env.PROVIDER_WALK_BASE ?? 'http://127.0.0.1:4100';
const mockBase = process.env.PROVIDER_WALK_MOCK ?? 'http://provider-mock:8080';
const token = JSON.parse(readFileSync(process.env.PROVIDER_WALK_CREDENTIALS ?? '/fixtures/credentials.json', 'utf8'))['alpha-admin'];
// #6221: every HTTP step has a deadline, so an unresponsive app or mock fails the walk instead of hanging it. A positive integer
// of milliseconds; anything else is the default.
const timeoutMs = /^[1-9][0-9]{0,8}$/.test(process.env.PROVIDER_WALK_TIMEOUT_MS ?? '') ? Number(process.env.PROVIDER_WALK_TIMEOUT_MS) : 30_000;
/**
 * One bounded HTTP step. A timeout fails with the STEP's name and the deadline only: the URL (it can carry an OAuth state or a
 * code), the headers and the body are never part of the message. Any other transport failure is reported the same way.
 */
async function step(name, url, init = {}) {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    throw new Error(timedOut ? `provider walk step "${name}" timed out after ${timeoutMs} ms` : `provider walk step "${name}" failed: ${err?.cause?.code ?? err?.name ?? 'error'}`);
  }
}
const orgRef = 'hrn:org:e2e-alpha';
async function graphql(query, variables = {}) {
  const res = await step('graphql', `${base}/graphql`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ query, variables }) });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.errors, undefined, JSON.stringify(body.errors));
  return body.data;
}
for (const [provider, route, tool] of [['GMAIL','gmail','gmail'], ['GOOGLE_CAL','google-cal','google-cal'], ['GOOGLE_DRIVE','google-drive','google-drive'], ['MS_EXCHANGE','microsoft','ms-exchange']]) {
 for (const fail of [true, false]) {
  const { exchangeConnections: before } = await graphql('query($org: ID!) { exchangeConnections(orgRef: $org) { id provider mailboxEmail } }', { org: orgRef });
  const { startConnection: start } = await graphql('mutation($provider: ConnectionProvider!, $org: ID!) { startConnection(provider: $provider, orgRef: $org) { flowId authorizeUrl } }', { provider, org: orgRef });
  const link = new URL(start.authorizeUrl);
  const page = await step('consent-page', base + link.pathname + link.search, { redirect: 'manual' });
  assert.equal(page.status, 200);
  const cookie = page.headers.get('set-cookie')?.split(';')[0];
  const html = await page.text();
  const nonce = html.match(/name="nonce" value="([^"]+)"/)?.[1];
  const formToken = html.match(/name="token" value="([^"]+)"/)?.[1];
  assert(cookie && nonce && formToken);
  const consent = await step('consent-post', `${base}/auth/${route}`, { method: 'POST', redirect: 'manual', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ nonce, token: formToken }) });
  assert.equal(consent.status, 302);
  const state = new URL(consent.headers.get('location')).searchParams.get('state');
  assert(state);
  const issued = await step('mock-issue', `${mockBase}/__test/issue`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: tool, fail }) });
  assert.equal(issued.status, 200);
  const { code } = await issued.json();
  const callback = await step('callback', `${base}/auth/${route}/callback?${new URLSearchParams({ state, code })}`);
  assert.equal(callback.status, 200);
  const { connectionFlow: flow } = await graphql('query($id: ID!) { connectionFlow(flowId: $id) { status connectionId failureCode } }', { id: start.flowId });
  const { exchangeConnections } = await graphql('query($org: ID!) { exchangeConnections(orgRef: $org) { id provider mailboxEmail } }', { org: orgRef });
  if (fail) {
    assert.equal(flow.status, 'FAILED');
    assert(flow.failureCode);
    assert.equal(flow.connectionId, null);
    assert.deepEqual(exchangeConnections.map(row => row.id).sort(), before.map(row => row.id).sort());
  } else {
    assert.equal(flow.status, 'CONNECTED');
    assert(flow.connectionId);
    assert(exchangeConnections.some(row => row.id === flow.connectionId && row.mailboxEmail === `${tool}@e2e.test`));
  }
  console.log(`${provider}: ${fail ? 'failure' : 'connection'} PASS`);
 }
}
