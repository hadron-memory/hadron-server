// Run inside the disposable app container; never logs fixture credentials or OAuth state.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const base = 'http://127.0.0.1:4100';
const token = JSON.parse(readFileSync('/fixtures/credentials.json', 'utf8'))['alpha-admin'];
const orgRef = 'hrn:org:e2e-alpha';
async function graphql(query, variables = {}) {
  const res = await fetch(`${base}/graphql`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ query, variables }) });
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
  const page = await fetch(base + link.pathname + link.search, { redirect: 'manual' });
  assert.equal(page.status, 200);
  const cookie = page.headers.get('set-cookie')?.split(';')[0];
  const html = await page.text();
  const nonce = html.match(/name="nonce" value="([^"]+)"/)?.[1];
  const formToken = html.match(/name="token" value="([^"]+)"/)?.[1];
  assert(cookie && nonce && formToken);
  const consent = await fetch(`${base}/auth/${route}`, { method: 'POST', redirect: 'manual', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ nonce, token: formToken }) });
  assert.equal(consent.status, 302);
  const state = new URL(consent.headers.get('location')).searchParams.get('state');
  assert(state);
  const issued = await fetch('http://provider-mock:8080/__test/issue', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: tool, fail }) });
  assert.equal(issued.status, 200);
  const { code } = await issued.json();
  const callback = await fetch(`${base}/auth/${route}/callback?${new URLSearchParams({ state, code })}`);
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
