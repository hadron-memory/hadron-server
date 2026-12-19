// #6221 (F12 of #5985): every HTTP step of the synthetic provider walk has a deadline, and a step that times out fails the walk
// with a step-specific diagnostic that names no URL, credential, code or OAuth state. A responsive stub is the control: the walk
// still passes all four providers, success and failure.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SECRET = 'hdr_user_SECRET-6221';
const dir = mkdtempSync(join(tmpdir(), 'walk6221-'));
const creds = join(dir, 'credentials.json');
writeFileSync(creds, JSON.stringify({ 'alpha-admin': SECRET }));
const servers = [];
after(() => { for (const s of servers) { s.closeAllConnections?.(); s.close(); } rmSync(dir, { recursive: true, force: true }); });

const listen = async (handler) => {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
};
const readBody = (req) => new Promise((resolve) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => resolve(b)); });

/** Run the walk as a child process; resolves with its exit code, output and elapsed milliseconds. */
function walk(env) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [new URL('./provider-walk.mjs', import.meta.url).pathname], {
      env: { PATH: process.env.PATH, PROVIDER_WALK_CREDENTIALS: creds, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    const guard = setTimeout(() => child.kill('SIGKILL'), 20_000);
    child.on('close', (code, signal) => { clearTimeout(guard); resolve({ code, signal, out, err, ms: Date.now() - started }); });
  });
}

test('a stub that accepts a request and never answers fails the walk within the deadline, naming the step and nothing secret', async () => {
  const sockets = new Set();
  const { server, base } = await listen(() => { /* accept and never respond */ });
  server.on('connection', (s) => sockets.add(s));
  const r = await walk({ PROVIDER_WALK_BASE: base, PROVIDER_WALK_MOCK: base, PROVIDER_WALK_TIMEOUT_MS: '400' });
  assert.notEqual(r.code, 0, 'the walk exits unsuccessfully');
  assert.equal(r.signal, null, 'it exits by itself, not by the test guard');
  assert.ok(r.ms < 8000, `it exits within a short deadline (took ${r.ms} ms)`);
  const text = r.out + r.err;
  assert.match(text, /provider walk step "[a-z-]+" timed out after 400 ms/);
  assert.doesNotMatch(text, new RegExp(SECRET), 'the bearer token is never printed');
  assert.doesNotMatch(text, new RegExp(base.replace(/[.]/g, '\\.')), 'no URL (it can carry state and code) is printed');
  assert.doesNotMatch(text, /127\.0\.0\.1/);
});

test('a stub that answers the GraphQL step but never answers the consent page times out at the consent step', async () => {
  const { base } = await listen(async (req, res) => {
    if (req.url === '/graphql') {
      const q = JSON.parse(await readBody(req)).query;
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ data: q.includes('startConnection') ? { startConnection: { flowId: 'f', authorizeUrl: `${baseOf(req)}/auth/gmail?s=1` } } : { exchangeConnections: [] } }));
    }
    /* the consent page never answers */
  });
  const baseOf = (req) => `http://${req.headers.host}`;
  const r = await walk({ PROVIDER_WALK_BASE: base, PROVIDER_WALK_MOCK: base, PROVIDER_WALK_TIMEOUT_MS: '400' });
  assert.notEqual(r.code, 0);
  assert.match(r.out + r.err, /provider walk step "consent-page" timed out after 400 ms/);
});

test('control: a responsive stub passes all four providers, success and failure', async () => {
  let lastFail = false;
  let currentTool = '';
  const rows = [];
  const { base } = await listen(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const host = `http://${req.headers.host}`;
    const json = (o) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };
    if (url.pathname === '/graphql') {
      const q = JSON.parse(await readBody(req)).query;
      if (q.includes('startConnection')) return json({ data: { startConnection: { flowId: 'flow', authorizeUrl: `${host}/auth/x?s=1` } } });
      if (q.includes('connectionFlow')) {
        return json({ data: { connectionFlow: lastFail ? { status: 'FAILED', connectionId: null, failureCode: 'DENIED' } : { status: 'CONNECTED', connectionId: rows.at(-1).id, failureCode: null } } });
      }
      return json({ data: { exchangeConnections: rows } });
    }
    if (url.pathname === '/__test/issue') { const b = JSON.parse(await readBody(req)); lastFail = b.fail; currentTool = b.provider; return json({ code: 'code' }); }
    if (req.method === 'GET' && url.pathname.endsWith('/callback')) {
      if (!lastFail) rows.push({ id: `c${rows.length + 1}`, provider: 'X', mailboxEmail: `${currentTool}@e2e.test` });
      return res.end('ok');
    }
    if (req.method === 'GET') { res.setHeader('set-cookie', 'sid=1; Path=/'); return res.end('<input name="nonce" value="n"><input name="token" value="t">'); }
    if (req.method === 'POST') { await readBody(req); res.statusCode = 302; res.setHeader('location', `${host}/cb?state=st`); return res.end(); }
    res.statusCode = 404; res.end();
  });
  const r = await walk({ PROVIDER_WALK_BASE: base, PROVIDER_WALK_MOCK: base, PROVIDER_WALK_TIMEOUT_MS: '5000' });
  assert.equal(r.code, 0, r.out + r.err);
  for (const p of ['GMAIL', 'GOOGLE_CAL', 'GOOGLE_DRIVE', 'MS_EXCHANGE']) {
    assert.match(r.out, new RegExp(`${p}: failure PASS`));
    assert.match(r.out, new RegExp(`${p}: connection PASS`));
  }
});
