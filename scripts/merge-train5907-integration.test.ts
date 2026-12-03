/** Exercise the landed guarded-push writer and the recorder together; all Git/GitHub calls are simulated. */
import { it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error plain .mjs module
import { pushTrain, PUSH_STATE_FILE } from './merge-train-push.mjs';
// @ts-expect-error plain .mjs module
import { recordInputs } from './merge-train.mjs';

it('consumes both pushed and recovered receipts from the guarded push producer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'record-integration-'));
  try {
    const base = 'a'.repeat(40), head = 'b'.repeat(40), prHead = 'c'.repeat(40);
    const state = { repo: 'hadron-memory/hadron-server', base, head, worktree: dir, historical: false, diagnostic: false, merged: [{ number: 42, head: prHead, ref: 'worker/feature', commit: head }], dropped: [] };
    const result = { version: 1, repo: state.repo, baseMain: base, batchHead: head, historical: false, diagnostic: false, suite: 'PASS', wallSeconds: 10, failures: [], flaky: [], reason: null, maxWorkers: 12, testSlot: false, prs: [{ number: 42, head: prHead }], dropped: [] };
    writeFileSync(join(dir, 'merge-train-build.json'), JSON.stringify(state));
    writeFileSync(join(dir, 'merge-train-test.json'), JSON.stringify(result));
    let main = base, pushes = 0;
    const run = (cmd: string, args: string[]) => {
      const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
      if (cmd === 'git') {
        const a = args.slice(2);
        if (a[0] === 'rev-parse' && a[1] === '--absolute-git-dir') return ok(dir);
        if (a[0] === 'rev-parse' && a[1] === 'HEAD') return ok(head);
        if (a[0] === 'rev-parse') return ok(main);
        if (a[0] === 'status' || a[0] === 'fetch') return ok();
        if (a[0] === 'merge-base') return a[2] === head && a[3] === base ? { code: 1, stdout: '', stderr: '' } : ok();
        if (a[0] === 'push') { pushes++; main = head; return ok(); }
      }
      if (cmd === 'gh') {
        if (args[1] === 'graphql') return ok(JSON.stringify({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [{ url: 'https://github.com/hadron-memory/hadron-server/issues/7' }], pageInfo: { hasNextPage: false } } } } } }));
        if (args[1]?.includes('/pulls/')) return ok(JSON.stringify({ number: 42, merged: true, head: { sha: prHead }, merge_commit_sha: head, merged_at: '2026-12-03T08:28:00Z' }));
        if (args[1]?.includes('/issues/')) return ok(JSON.stringify({ state: 'closed' }));
      }
      throw new Error(`unexpected simulated command ${cmd} ${args.join(' ')}`);
    };
    const options = { worktree: dir, operator: 'Operator', run, checkReady: () => ({ number: 42, status: 'ELIGIBLE', head: prHead, migration: false, receipt: null, reasons: [] }), now: () => new Date('2026-12-03T08:28:00Z'), wait: async () => {} };
    const path = join(dir, PUSH_STATE_FILE);
    await pushTrain({ ...options, push: true });
    const receipt = JSON.parse(readFileSync(path, 'utf8'));
    expect(recordInputs(result, receipt, 'Operator')).toMatchObject({ head, prs: [42] });
    await expect(pushTrain(options)).rejects.toThrow(/main.*moved|already|verify/i);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(receipt);
    rmSync(path);
    await pushTrain({ ...options, verifyOnly: true });
    expect(existsSync(path)).toBe(true);
    const recovered = JSON.parse(readFileSync(path, 'utf8'));
    expect(recovered).toMatchObject({ recovered: true, pushedAt: '2026-12-03T08:28:00.000Z' });
    expect(recordInputs(result, recovered, 'Operator')).toMatchObject({ head, prs: [42] });
    expect(() => recordInputs(result, { ...recovered, verified: false }, 'Operator')).toThrow();
    expect(() => recordInputs(result, { ...recovered, batchHead: 'd'.repeat(40) }, 'Operator')).toThrow();
    expect(pushes).toBe(1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
