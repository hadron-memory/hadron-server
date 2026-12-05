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
  let active = true;
  const run = (cmd: string, a: string[]) => {
    const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' });
    if (cmd === 'hadron' && a[1] === 'session') return ok({ workerName: 'Maren', workerId: 'worker-id', checked: true, active });
    if (cmd === 'hadron' && a[1] === 'worker') return ok(worker);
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
  const execute = (signature: string) => { const errors: string[] = []; const code = train.main(['record', '--result', path, '--signature', signature], { run, out: () => {}, err: (s: string) => errors.push(s) }); return { code, errors }; };
  return { execute, writes, setActive: (value: boolean) => { active = value; }, setPrevious: (body: string, assoc: string) => { previous = [{ body, assoc }]; }, setWorker: (value: typeof worker) => { worker = value; }, close: () => rmSync(dir, { recursive: true, force: true }) };
}

describe('#6179 new input signature identity', () => {
  it('accepts a signed line carrying the exact bound worker URN', () => {
    const f = fixture(); try { expect(f.execute(sig).code).toBe(0); expect(f.writes).toEqual(['comment', 'chat']); } finally { f.close(); }
  });
  it.each([
    '— No worker identity',
    '— [Maren](https://hadronmemory.com/app/u/hrn:worker:acme.com:team:someone-else) · Model',
    `— [Maren](https://attacker.example/app/u/${urn}) · Model`,
    `— [Maren](https://hadronmemory.com/app/u/${urn}-other) · Model`,
  ])('refuses missing, mismatched or forged identity before any write: %s', (value) => {
    const f = fixture(); try { expect(f.execute(value).code).not.toBe(0); expect(f.writes).toEqual([]); } finally { f.close(); }
  });
  it('refuses a failed or inconsistent worker identity lookup before writes', () => {
    const f = fixture(); try { f.setWorker({ id: 'different-id', urn, portalUrl: `https://hadronmemory.com/app/u/${urn}` }); expect(f.execute(sig).code).not.toBe(0); expect(f.writes).toEqual([]); } finally { f.close(); }
  });
  it('refuses an inactive session before any write', () => {
    const f = fixture(); try { f.setActive(false); expect(f.execute(sig).code).not.toBe(0); expect(f.writes).toEqual([]); } finally { f.close(); }
  });
  it('rejects a worker URL that does not contain its authoritative URN', () => {
    const f = fixture(); try {
      f.setWorker({ id: 'worker-id', urn: 'hrn:worker:acme.com:team:someone-else', portalUrl: `https://hadronmemory.com/app/u/${urn}` });
      expect(f.execute(sig).code).not.toBe(0); expect(f.writes).toEqual([]);
    } finally { f.close(); }
  });
  it('recognises a trusted prior receipt by another operator on retry', () => {
    const f = fixture(); try { f.setPrevious(`Merge train batch ${head}\nSuite: PASS\n\n— Prior Operator`, 'MEMBER'); expect(f.execute(sig).code).toBe(0); expect(f.writes).toEqual(['chat']); } finally { f.close(); }
  });
  it.each([['untrusted', 'NONE', `Merge train batch ${head}\nSuite: PASS\n\n— Prior Operator`], ['unsigned', 'MEMBER', `Merge train batch ${head}\nSuite: PASS`]])('does not trust %s prior comments', (_name, assoc, body) => {
    const f = fixture(); try { f.setPrevious(body, assoc); expect(f.execute(sig).code).toBe(0); expect(f.writes).toEqual(['comment', 'chat']); } finally { f.close(); }
  });
});
