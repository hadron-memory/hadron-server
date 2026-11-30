import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// #5499: scripts/objectstore/seaweedfs-init.sh, run against a fake `curl` that answers by the request's shape (the real
// store is proven by the gated real-store suite and by `docker compose up`). The fake prints the HTTP code that
// `-w '%{http_code}'` would, and appends one line per call to a log, so a test can also say what was NOT sent.
const script = fileURLToPath(new URL('./seaweedfs-init.sh', import.meta.url));

function run(answers = {}, origin = 'http://localhost:5173') {
  const dir = mkdtempSync(join(tmpdir(), 'seaweedfs-init-'));
  try {
    const log = join(dir, 'calls.log');
    writeFileSync(join(dir, 'curl'), `#!/bin/sh
all="$*"
case "$all" in
  *'?cors'*) kind=cors; code="\${FAKE_CORS:-200}" ;;
  *--head*) kind=head; code="\${FAKE_HEAD:-200}" ;;
  *'-X PUT'*) kind=create; code="\${FAKE_CREATE:-200}" ;;
  *) kind=anon; code="\${FAKE_ANON:-403}" ;;
esac
echo "$kind" >> "$FAKE_LOG"
printf '%s' "$code"
`);
    chmodSync(join(dir, 'curl'), 0o755);
    const r = spawnSync('sh', [script], {
      encoding: 'utf8',
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        FAKE_LOG: log,
        S3_URL: 'http://s3:8333', S3_ACCESS_KEY: 'k', S3_SECRET_KEY: 's', S3_BUCKET: 'b', S3_CORS_ORIGIN: origin,
        FAKE_CREATE: answers.create, FAKE_HEAD: answers.head, FAKE_ANON: answers.anon, FAKE_CORS: answers.cors,
      },
    });
    let calls = [];
    try { calls = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean); } catch { /* no call was made */ }
    return { status: r.status, out: r.stdout + r.stderr, calls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a fresh bucket (create 200) and an existing one (create 409) both pass, in the order create, head, anon, cors', () => {
  for (const create of ['200', '409']) {
    const r = run({ create });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.calls, ['create', 'head', 'anon', 'cors']);
  }
});

test('a create that answers anything else stops before any later request', () => {
  const r = run({ create: '500' });
  assert.equal(r.status, 1);
  assert.deepEqual(r.calls, ['create']);
});

test('a signed HEAD that is not 200 fails the init, whatever the create returned (F8)', () => {
  for (const create of ['200', '409']) {
    for (const head of ['403', '404', '500']) {
      const r = run({ create, head });
      assert.equal(r.status, 1, `${create}/${head}`);
      assert.match(r.out, new RegExp(`signed HEAD answered HTTP ${head}`));
      assert.deepEqual(r.calls, ['create', 'head'], 'neither the anonymous GET nor the CORS rule is sent after it');
    }
  }
});

test('an anonymous GET that is not 403 fails the init: a readable bucket is never accepted (F8)', () => {
  for (const anon of ['200', '404', '500']) {
    const r = run({ anon });
    assert.equal(r.status, 1, anon);
    assert.match(r.out, new RegExp(`anonymous GET answered HTTP ${anon}`));
    assert.deepEqual(r.calls, ['create', 'head', 'anon']);
  }
});

test('a CORS rule that does not apply still fails the init', () => {
  const r = run({ cors: '501' });
  assert.equal(r.status, 1);
  assert.match(r.out, /CORS failed \(HTTP 501\)/);
});

test('S3_CORS_ORIGIN must be http(s)://host[:port]: a bad value is named and nothing is sent (F6)', () => {
  const bad = ['', 'localhost:5173', 'ftp://localhost', 'http://localhost:5173/', 'http://localhost:5173/app', '*',
    'http://*.example.com', 'http://localhost:abc', 'http://local host', 'http://', '<x/>http://a', 'http://a</AllowedOrigin><x/>'];
  for (const origin of bad) {
    const r = run({}, origin);
    assert.equal(r.status, 1, JSON.stringify(origin));
    assert.match(r.out, /S3_CORS_ORIGIN is not http\(s\):\/\/host\[:port\]/);
    assert.deepEqual(r.calls, [], `${JSON.stringify(origin)} sends no request`);
  }
});

test('the origins the dev and QA stacks use are accepted (F6)', () => {
  for (const origin of ['http://localhost:5173', 'https://portal.example.com', 'http://127.0.0.1:5173', 'http://[::1]:5173', 'https://a']) {
    const r = run({}, origin);
    assert.equal(r.status, 0, `${origin}: ${r.out}`);
  }
});
