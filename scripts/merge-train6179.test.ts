import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
// @ts-expect-error plain .mjs module
import * as train from './merge-train.mjs';

const urn = 'hrn:worker:acme.com:team:maren';
const sig = `— [Maren, Operator](https://hadronmemory.com/app/u/${urn}) · Model`;
const head = 'a'.repeat(40), prHead = 'c'.repeat(40), task = '1'.repeat(32);

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'record6179-'));
  const path = join(dir, 'result.json');
  const result = { version: 1, repo: 'hadron-memory/hadron-server', batchHead: head, baseMain: 'd'.repeat(40), suite: 'PASS', wallSeconds: 1, historical: false, diagnostic: false, prs: [{ number: 42, head: prHead }], dropped: [] };
  writeFileSync(path, JSON.stringify(result));
  writeFileSync(join(dir, 'merge-train-push.json'), JSON.stringify({ version: 1, verified: true, repo: result.repo, batchHead: head, baseMain: result.baseMain, pushedAt: '2026-01-01T00:00:00Z', prs: result.prs }));
  const writes: string[] = [];
  let previous: { body: string; assoc: string }[] = [];
  let worker = { id: 'worker-id', urn, portalUrl: `https://hadronmemory.com/app/u/${urn}` };
  let session: { workerName: string; workerId?: string; checked: boolean; active: boolean } = { workerName: 'Maren', workerId: 'worker-id', checked: true, active: true };
  let workerResponse: { code: number; stdout: string; stderr: string } | null = null;
  const calls: string[][] = [];
  const run = (cmd: string, a: string[]) => {
    const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' });
    calls.push([cmd, ...a]);
    if (cmd === 'hadron' && a[1] === 'session') return ok(session);
    if (cmd === 'hadron' && a[1] === 'worker') return workerResponse ?? ok(worker);
    if (cmd === 'hadron' && a[1] === 'events') return ok({ events: [{ payload: { head: prHead, pullRequest: 'https://github.com/hadron-memory/hadron-server/pull/42' } }] });
    if (cmd === 'hadron' && a[1] === 'task') {
      const build = { id: 'build', handle: 'AT0.42', parentTaskId: 'external', status: 'STARTED' };
      const completion = { id: 'completion', handle: 'AT0.42.1', parentTaskId: 'build', status: 'STARTED', assignee: { id: 'manager' }, properties: {} };
      const merge = { id: task, handle: 'AT0.42.1.1', parentTaskId: 'completion', status: 'STARTED', assignee: { name: 'Maren' }, createdBy: { id: 'manager' }, properties: {} };
      return ok({ tasks: a.includes('--parent') ? [completion] : [build, completion, merge], hasMore: false });
    }
    if (cmd === 'gh' && a[1].includes('/compare/')) return ok({ behind_by: 0, status: 'ahead' });
    if (cmd === 'gh' && a[1].includes('/pulls/')) return ok({ merged: true, merge_commit_sha: 'b'.repeat(40), head: { sha: prHead } });
    if (cmd === 'gh' && a[1].includes('/issues/')) {
      if (a.includes('POST')) { writes.push('comment'); return ok({}); }
      return ok(previous);
    }
    if (cmd === 'hadron' && a[1] === 'chat' && a[2] === 'read') return ok({ messages: [], prevBefore: null, readState: { suspectedStale: false } });
    if (cmd === 'hadron' && a[1] === 'chat' && a[2] === 'post') { writes.push('chat'); return ok({}); }
    throw new Error(`unexpected ${cmd} ${a.join(' ')}`);
  };
  const execute = (signature: string, extra: string[] = []) => { const errors: string[] = []; const code = train.main(['record', '--result', path, '--signature', signature, ...extra], { run, out: () => {}, err: (s: string) => errors.push(s) }); return { code, errors }; };
  return { execute, writes, calls, setSession: (value: Partial<typeof session>) => { session = { ...session, ...value }; }, setWorkerResponse: (value: typeof workerResponse) => { workerResponse = value; }, setPrevious: (body: string, assoc: string) => { previous = [{ body, assoc }]; }, setWorker: (value: typeof worker) => { worker = value; }, close: () => rmSync(dir, { recursive: true, force: true }) };
}

describe('#6179 new input signature identity', () => {
  it('documents the required current-worker link in help', () => {
    expect(train.HELP).toContain('linking to the current bound worker’s server-provided URL');
  });
  it('accepts a signed line carrying the exact bound worker URN', () => {
    const f = fixture(); try { expect(f.execute(sig).code).toBe(0); expect(f.writes).toEqual(['comment', 'chat']); expect(f.calls).toContainEqual(['hadron', 'team', 'session', 'whoami', '--check', '--json']); expect(f.calls).toContainEqual(['hadron', 'team', 'worker', 'get', 'worker-id', '--json']); } finally { f.close(); }
  });
  it.each([
    '— No worker identity',
    '— [Maren](https://hadronmemory.com/app/u/hrn:worker:acme.com:team:someone-else) · Model',
    `— [Maren](https://attacker.example/app/u/${urn}) · Model`,
    `— [Maren](https://hadronmemory.com/app/u/${urn}-other) · Model`,
  ])('refuses missing, mismatched or forged identity before any write: %s', (value) => {
    const f = fixture(); try { const r = f.execute(value); expect(r.code).not.toBe(0); expect(r.errors.join(' ')).toContain('signature does not identify the bound worker'); expect(f.writes).toEqual([]); } finally { f.close(); }
  });
  it('refuses a failed or inconsistent worker identity lookup before writes', () => {
    const f = fixture(); try { f.setWorker({ id: 'different-id', urn, portalUrl: `https://hadronmemory.com/app/u/${urn}` }); const r = f.execute(sig); expect(r.code).not.toBe(0); expect(r.errors.join(' ')).toContain('signature does not identify the bound worker'); expect(f.writes).toEqual([]); } finally { f.close(); }
  });
  it('refuses an inactive session before any write', () => {
    const f = fixture(); try { f.setSession({ active: false }); const r = f.execute(sig); expect(r.code).not.toBe(0); expect(r.errors.join(' ')).toContain('bound operator session unavailable or mismatched'); expect(f.writes).toEqual([]); } finally { f.close(); }
  });
  it.each([
    ['unchecked session', { checked: false }, []],
    ['missing worker ID', { workerId: undefined }, []],
    ['operator mismatch', {}, ['--operator', 'Someone Else']],
  ])('refuses %s with the session error before any write', (_label, session, args) => {
    const f = fixture(); try {
      f.setSession(session); const r = f.execute(sig, args);
      expect(r.code).not.toBe(0); expect(r.errors.join(' ')).toContain('bound operator session unavailable or mismatched'); expect(f.writes).toEqual([]);
    } finally { f.close(); }
  });
  it.each([
    ['failed lookup', { code: 1, stdout: '', stderr: 'unavailable' }, 'exited 1'],
    ['invalid JSON', { code: 0, stdout: 'not-json', stderr: '' }, 'printed no JSON'],
  ])('refuses %s before any write', (_label, response, message) => {
    const f = fixture(); try {
      f.setWorkerResponse(response); const r = f.execute(sig);
      expect(r.code).not.toBe(0); expect(r.errors.join(' ')).toContain(message); expect(f.writes).toEqual([]);
    } finally { f.close(); }
  });
  it.each([
    ['credentials', `https://user:pass@hadronmemory.com/app/u/${urn}`],
    ['query', `https://hadronmemory.com/app/u/${urn}?x=1`],
    ['fragment', `https://hadronmemory.com/app/u/${urn}#x`],
    ['non-http URL', `ftp://hadronmemory.com/app/u/${urn}`],
    ['malformed percent encoding', 'https://hadronmemory.com/app/u/%zz'],
  ])('rejects worker URL with %s before writes', (_label, portalUrl) => {
    const f = fixture(); try {
      f.setWorker({ id: 'worker-id', urn, portalUrl });
      const r = f.execute(`— [Maren](${portalUrl}) · Model`);
      expect(r.code).not.toBe(0); expect(r.errors.join(' ')).toContain('bound worker URL'); expect(f.writes).toEqual([]);
    } finally { f.close(); }
  });
  it('rejects a non-worker URN and an unparseable worker URL before writes', () => {
    for (const [workerUrn, portalUrl, message] of [
      ['hrn:app:acme.com:team', 'https://hadronmemory.com/app/u/hrn:app:acme.com:team', 'signature does not identify'],
      [urn, 'not-a-url', 'bound worker URL unavailable'],
    ]) {
      const f = fixture(); try {
        f.setWorker({ id: 'worker-id', urn: workerUrn, portalUrl }); const r = f.execute(`— [Maren](${portalUrl}) · Model`);
        expect(r.code).not.toBe(0); expect(r.errors.join(' ')).toContain(message); expect(f.writes).toEqual([]);
      } finally { f.close(); }
    }
  });
  it.each([`http://localhost:5173/app/u/${urn}`, `https://hadronmemory.com/app/u/${encodeURIComponent(urn)}`])('accepts authoritative HTTP and encoded worker paths: %s', (portalUrl) => {
    const f = fixture(); try {
      f.setWorker({ id: 'worker-id', urn, portalUrl });
      expect(f.execute(`— [Maren](${portalUrl}) · Model`).code).toBe(0); expect(f.writes).toEqual(['comment', 'chat']);
    } finally { f.close(); }
  });
  it('rejects a worker URL that does not contain its authoritative URN', () => {
    const f = fixture(); try {
      f.setWorker({ id: 'worker-id', urn: 'hrn:worker:acme.com:team:someone-else', portalUrl: `https://hadronmemory.com/app/u/${urn}` });
      const r = f.execute(sig); expect(r.code).not.toBe(0); expect(r.errors.join(' ')).toContain('bound worker URL does not match worker URN'); expect(f.writes).toEqual([]);
    } finally { f.close(); }
  });
  it('recognises a trusted prior receipt by another operator on retry', () => {
    const f = fixture(); try { f.setPrevious(`Merge train batch ${head}\nSuite: PASS\n\n— Prior Operator`, 'MEMBER'); expect(f.execute(sig).code).toBe(0); expect(f.writes).toEqual(['chat']); } finally { f.close(); }
  });
  it.each([['untrusted', 'NONE', `Merge train batch ${head}\nSuite: PASS\n\n— Prior Operator`], ['unsigned', 'MEMBER', `Merge train batch ${head}\nSuite: PASS`]])('does not trust %s prior comments', (_name, assoc, body) => {
    const f = fixture(); try { f.setPrevious(body, assoc); expect(f.execute(sig).code).toBe(0); expect(f.writes).toEqual(['comment', 'chat']); } finally { f.close(); }
  });
});
