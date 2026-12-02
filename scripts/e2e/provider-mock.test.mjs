import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createProviderMock } from './provider-mock.mjs';

const server = createProviderMock();
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
after(() => new Promise(resolve => server.close(resolve)));
const base = `http://127.0.0.1:${server.address().port}`;
const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

for (const provider of ['gmail', 'google-cal', 'google-drive', 'ms-exchange']) {
  test(`${provider}: issued codes exchange once for a synthetic identity`, async () => {
    const issued = await (await post('/__test/issue', { provider })).json();
    const res = await post(`/${provider}/connections`, { code: issued.code, redirectUri: 'http://localhost/callback' });
    assert.equal(res.status, 200);
    const identity = await res.json();
    assert.equal(identity.provider, provider);
    assert.match(identity.id, /^mock-/);
    assert.match(identity.mailboxEmail, /@e2e\.test$/);
    assert.deepEqual(Object.keys(identity).sort(), ['displayName', 'id', 'mailboxEmail', 'provider', 'status']);
    assert.equal((await post(`/${provider}/connections`, { code: issued.code, redirectUri: 'http://localhost/callback' })).status, 400);
    assert.equal((await post(`/${provider}/connections`, { code: 'unknown', redirectUri: 'http://localhost/callback' })).status, 400);
    assert.equal((await post(`/${provider}/connections/${identity.id}/subscriptions`, { folder: 'INBOX' })).status, 200);
    assert.equal((await fetch(`${base}/${provider}/connections/${identity.id}`, { method: 'DELETE' })).status, 204);
  });
}

test('wrong provider and deliberately failing codes cannot connect', async () => {
  const issued = await (await post('/__test/issue', { provider: 'gmail' })).json();
  assert.equal((await post('/google-cal/connections', { code: issued.code })).status, 400);
  assert.equal((await post('/gmail/connections', { code: issued.code })).status, 200); // wrong provider did not consume it
  const failing = await (await post('/__test/issue', { provider: 'gmail', fail: true })).json();
  assert.equal((await post('/gmail/connections', { code: failing.code })).status, 400);
  assert.equal((await post('/__test/issue', { provider: 'unsupported' })).status, 400);
});
