/** #5907: a pushed batch gets one PR receipt and one batch announcement. */
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
// @ts-expect-error — plain .mjs module without declarations
import * as train from './merge-train.mjs';
// @ts-expect-error — plain .mjs module without declarations
import { testTrain } from './merge-train-test.mjs';

const HEAD = 'a'.repeat(40);
const TASK1 = '1'.repeat(32);
const TASK2 = '2'.repeat(32);
const batch = { head: HEAD, prs: [5812, 5832], suite: 'PASS', wallSeconds: 240, dropped: [5879], pushedAt: '2026-12-02T15:00:00Z', signature: '— Test Operator', prHeads: { 5812: 'c'.repeat(40), 5832: 'e'.repeat(40) }, mergeTasks: { 5812: 'AT0.1.1', 5832: 'AT0.2.1' } };

describe('#5907 record', () => {
  function world(pushed = true, prInBatch = true) {
    const comments = new Map<number, string[]>([[5812, []], [5832, []]]);
    const messages: string[] = [];
    const calls: string[] = [];
    const run = (cmd: string, args: string[]) => {
      calls.push([cmd, ...args].join(' '));
      if (cmd === 'hadron' && args[0] === 'team' && args[1] === 'session' && args[2] === 'whoami')
        return { code: 0, stdout: JSON.stringify({ workerName: 'Maren', workerId: 'worker-id', checked: true, active: true }), stderr: '' };
      if (cmd === 'hadron' && args[0] === 'team' && args[1] === 'worker')
        return { code: 0, stdout: JSON.stringify({ id: 'worker-id', urn: 'hrn:worker:acme.com:team:maren', portalUrl: 'https://hadronmemory.com/app/u/hrn:worker:acme.com:team:maren' }), stderr: '' };
      if (cmd === 'hadron' && args[0] === 'team' && args[1] === 'events') {
        const id = args[args.indexOf('--task') + 1];
        const number = id === 'build5812' ? 5812 : 5832;
        return { code: 0, stdout: JSON.stringify({ events: [{ payload: { head: batch.prHeads[number as 5812 | 5832], pullRequest: `https://github.com/hadron-memory/hadron-server/pull/${number}` } }] }), stderr: '' };
      }
      if (cmd === 'hadron' && args[0] === 'team' && args[1] === 'task' && args[2] === 'list') {
        const parent = args.includes('--parent') ? args[args.indexOf('--parent') + 1] : '';
        const url = args.includes('--ref') ? args[args.indexOf('--ref') + 1] : args[args.indexOf('--source') + 1];
        const number = parent ? Number(parent.slice(5)) : Number(url.split('/').at(-1));
        const build = { id: `build${number}`, handle: `AT0.${number}`, parentTaskId: 'external', status: 'STARTED' };
        const completion = { id: `completion${number}`, handle: `AT0.${number}.1`, parentTaskId: build.id, status: 'STARTED', assignee: { id: 'manager' }, properties: {} };
        const merge = { id: number === 5812 ? TASK1 : TASK2, handle: batch.mergeTasks[number as 5812 | 5832], parentTaskId: completion.id, status: 'STARTED', assignee: { name: 'Maren' }, createdBy: { id: 'manager' }, properties: {} };
        return { code: 0, stdout: JSON.stringify({ tasks: parent ? [completion] : [build, completion, merge], hasMore: false }), stderr: '' };
      }
      if (cmd === 'gh' && args[0] === 'api' && args[1].includes('/compare/'))
        { const ok = args[1].includes('/compare/b') ? prInBatch : pushed; return { code: 0, stdout: JSON.stringify({ behind_by: ok ? 0 : 1, status: ok ? 'ahead' : 'diverged' }), stderr: '' }; }
      if (cmd === 'gh' && args[0] === 'api' && /\/pulls\/\d+$/.test(args[1]))
        return { code: 0, stdout: JSON.stringify({ merged: true, merge_commit_sha: 'b'.repeat(40), head: { sha: args[1].endsWith('/5812') ? 'c'.repeat(40) : 'e'.repeat(40) } }), stderr: '' };
      const m = args[1]?.match(/\/issues\/(\d+)\/comments/);
      if (cmd === 'gh' && args[0] === 'api' && m) {
        const n = Number(m[1]);
        if (args.includes('POST')) { comments.get(n)!.push(args[args.indexOf('-f') + 1].slice(5)); return { code: 0, stdout: '{}', stderr: '' }; }
        return { code: 0, stdout: JSON.stringify(comments.get(n)!.map(body => ({ body, assoc: 'MEMBER' }))), stderr: '' };
      }
      if (cmd === 'hadron' && args[0] === 'team' && args[1] === 'chat' && args[2] === 'read')
        return { code: 0, stdout: JSON.stringify({ messages: messages.map(body => ({ body, at: '2026-12-02T15:01:00Z' })), prevBefore: null, readState: { suspectedStale: false } }), stderr: '' };
      if (cmd === 'hadron' && args[0] === 'team' && args[1] === 'chat' && args[2] === 'post') {
        messages.push(args[3]); return { code: 0, stdout: '{}', stderr: '' };
      }
      throw new Error(`unexpected command ${cmd} ${args.join(' ')}`);
    };
    return { run, comments, messages, calls };
  }
  it('records each merged PR and announces the batch once, including on retry', () => {
    const w = world();
    const result = train.recordTrain(w.run, batch);
    train.recordTrain(w.run, batch);
    expect(result.finishCommands).toHaveLength(2);
    expect(result.finishCommands[0]).toContain('AT0.1.1');
    expect(result.finishCommands[0]).toContain(HEAD);
    for (const n of batch.prs) {
      expect(w.comments.get(n)).toHaveLength(1);
      expect(w.comments.get(n)![0]).toContain(HEAD);
      expect(w.comments.get(n)![0]).toContain('240');
      expect(w.comments.get(n)![0]).toContain('5879');
    }
    expect(w.messages).toHaveLength(1);
    expect(w.messages[0]).toContain(HEAD);
  });
  it('record command reads matching result files and prints task-finish commands', () => {
    const w = world();
    const dir = mkdtempSync(join(tmpdir(), 'record5907-'));
    const path = join(dir, 'result.json');
    const result = { version: 1, repo: 'hadron-memory/hadron-server', batchHead: HEAD, baseMain: 'd'.repeat(40), suite: 'PASS', wallSeconds: 240,
      historical: false, diagnostic: false, prs: batch.prs.map((number, i) => ({ number, head: (i ? 'e' : 'c').repeat(40) })), dropped: [{ number: 5879 }] };
    const receipt = { version: 1, verified: true, repo: result.repo, batchHead: HEAD, baseMain: 'd'.repeat(40), pushedAt: batch.pushedAt,
      prs: result.prs.map(({ number, head }) => ({ number, head })) };
    try {
      writeFileSync(path, JSON.stringify(result));
      writeFileSync(join(dir, 'merge-train-push.json'), JSON.stringify(receipt));
      const output: string[] = [], errors: string[] = [];
      expect(train.main(['record', '--result', path, '--signature', '— [Maren, Operator](https://hadronmemory.com/app/u/hrn:worker:acme.com:team:maren) · Model'], { run: w.run, out: (s: string) => output.push(s), err: (s: string) => errors.push(s) })).toBe(0);
      expect(errors).toEqual([]);
      expect(output.join('\n')).toContain(`hadron team task finish ${TASK1}`);
      expect(w.messages).toHaveLength(1);
    } finally { unlinkSync(path); unlinkSync(join(dir, 'merge-train-push.json')); rmdirSync(dir); }
  });
  it('requires the receipt marker and signature, not just a member mention of the head', () => {
    const w = world();
    w.comments.get(5812)!.push(`Train batch landed on main: ${HEAD}; suite passed.`);
    w.comments.get(5832)!.push(`Merge train batch ${HEAD}\nSuite: PASS; wall time: 240 seconds; dropped: #5879.\n\n${batch.signature}`);
    train.recordTrain(w.run, batch);
    expect(w.comments.get(5812)).toHaveLength(2);
    expect(w.comments.get(5812)![1]).toContain(batch.signature);
    expect(w.comments.get(5832)).toHaveLength(1);
  });
  it('recognises a receipt signed by a prior operator on takeover', () => {
    const w = world();
    w.comments.get(5812)!.push(`Merge train batch ${HEAD}\nSuite: PASS; wall time: 240 seconds; dropped: #5879.\n\n— Previous Operator`);
    train.recordTrain(w.run, batch);
    expect(w.comments.get(5812)).toHaveLength(1);
  });
  it('does not accept an unsigned or quoted marker as a receipt', () => {
    const w = world();
    w.comments.get(5812)!.push(`Merge train batch ${HEAD}\nAn unsigned note`);
    w.comments.get(5832)!.push(`Discussion of Merge train batch ${HEAD}\n\n${batch.signature}`);
    train.recordTrain(w.run, batch);
    expect(w.comments.get(5812)).toHaveLength(2);
    expect(w.comments.get(5832)).toHaveLength(2);
  });
  it('does not let an outsider comment suppress a signed batch receipt', () => {
    const w = world();
    const run = (cmd: string, args: string[]) => {
      if (cmd === 'gh' && args[1].includes('/issues/5812/comments') && !args.includes('POST'))
        return { code: 0, stdout: JSON.stringify({ body: `batch ${HEAD}`, assoc: 'NONE' }), stderr: '' };
      return w.run(cmd, args);
    };
    train.recordTrain(run, batch);
    expect(w.comments.get(5812)).toHaveLength(1);
    expect(w.comments.get(5812)![0]).toContain(batch.signature);
  });
  it('resumes after a partial comment failure without duplicating the first PR', () => {
    const w = world();
    let fail = true;
    const run = (cmd: string, args: string[]) => {
      if (fail && cmd === 'gh' && args[1].includes('/issues/5832/comments') && args.includes('POST')) {
        fail = false;
        return { code: 1, stdout: '', stderr: 'unavailable' };
      }
      return w.run(cmd, args);
    };
    expect(() => train.recordTrain(run, batch)).toThrow(/comment/);
    expect(w.comments.get(5812)).toHaveLength(1);
    expect(w.messages).toEqual([]);
    train.recordTrain(run, batch);
    expect(w.comments.get(5812)).toHaveLength(1);
    expect(w.comments.get(5832)).toHaveLength(1);
    expect(w.messages).toHaveLength(1);
  });
  it('finds an earlier batch announcement across chat pages without posting again', () => {
    const w = world();
    const run = (cmd: string, args: string[]) => {
      if (cmd === 'hadron' && args[2] === 'read') {
        const page = args.includes('--before')
          ? { messages: [{ body: `Merge train batch ${HEAD}: prior announcement`, at: '2026-12-02T15:01:00Z' }], prevBefore: null, readState: { suspectedStale: false } }
          : { messages: [{ body: 'other work', at: '2026-12-02T15:02:00Z' }], prevBefore: 12, readState: { suspectedStale: false } };
        return { code: 0, stdout: JSON.stringify(page), stderr: '' };
      }
      return w.run(cmd, args);
    };
    train.recordTrain(run, batch);
    expect(w.messages).toEqual([]);
    expect(w.comments.get(5812)).toHaveLength(1);
  });
  it('refuses ambiguous or incomplete merge-task lookup before writing', () => {
    const w = world();
    const run = (cmd: string, args: string[]) => {
      const r = w.run(cmd, args);
      if (cmd === 'hadron' && args[2] === 'list' && args.includes('--ref')) {
        const page = JSON.parse(r.stdout);
        const merge = page.tasks.find((t: { id: string }) => t.id === TASK1);
        page.tasks.push({ ...merge, id: 'another-merge', handle: 'AT0.3.1' });
        return { ...r, stdout: JSON.stringify(page) };
      }
      return r;
    };
    expect(() => train.resolveRecordTask(run, 'hadron-memory/hadron-server', 5812, batch.prHeads[5812], 'Maren')).toThrow(/merge task/i);
    expect(w.comments.get(5812)).toEqual([]);
    expect(w.messages).toEqual([]);
  });
  it('refuses a PR whose current head does not match the recorded batch', () => {
    const w = world();
    const run = (cmd: string, args: string[]) => {
      if (cmd === 'gh' && args[1].endsWith('/pulls/5812'))
        return { code: 0, stdout: JSON.stringify({ merged: true, merge_commit_sha: 'b'.repeat(40), head: { sha: 'f'.repeat(40) } }), stderr: '' };
      return w.run(cmd, args);
    };
    expect(() => train.recordTrain(run, batch)).toThrow(/head/i);
    expect(w.comments.get(5812)).toEqual([]);
  });
  it('refuses a PR whose merge commit is not in the pushed batch', () => {
    const w = world(true, false);
    expect(() => train.recordTrain(w.run, batch)).toThrow(/batch/i);
    expect(w.comments.get(5812)).toEqual([]);
  });
  it('fails closed on an unreadable comment page, without writing any receipt', () => {
    const w = world();
    const run = (cmd: string, args: string[]) => {
      if (cmd === 'gh' && args[1].includes('/issues/5832/comments')) return { code: 1, stdout: '', stderr: 'unavailable' };
      return w.run(cmd, args);
    };
    expect(() => train.recordTrain(run, batch)).toThrow();
    expect(w.comments.get(5812)).toEqual([]);
    expect(w.messages).toEqual([]);
  });
  it('fails closed on malformed comment or chat history', () => {
    for (const kind of ['comments', 'chat']) {
      const w = world();
      const run = (cmd: string, args: string[]) => {
        if (kind === 'comments' && cmd === 'gh' && args[1].includes('/issues/5812/comments'))
          return { code: 0, stdout: JSON.stringify({ wrong: 'shape' }), stderr: '' };
        if (kind === 'chat' && cmd === 'hadron' && args[2] === 'read')
          return { code: 0, stdout: JSON.stringify({ messages: [] }), stderr: '' };
        return w.run(cmd, args);
      };
      expect(() => train.recordTrain(run, batch)).toThrow();
      expect(w.comments.get(5812)).toEqual([]);
      expect(w.messages).toEqual([]);
    }
  });
  it('refuses a result missing its task or push time before calling external tools', () => {
    const w = world();
    expect(() => train.recordTrain(w.run, { ...batch, pushedAt: null })).toThrow(/invalid/);
    expect(() => train.recordTrain(w.run, { ...batch, signature: 'unsigned' })).toThrow(/invalid/);
    expect(() => train.recordTrain(w.run, { ...batch, mergeTasks: {} })).toThrow(/invalid/);
    expect(w.calls).toEqual([]);
  });
  it('refuses an unpushed batch before any comment or chat post', () => {
    const w = world(false);
    expect(() => train.recordTrain(w.run, batch)).toThrow(/push|ancestor/i);
    expect(w.comments.get(5812)).toEqual([]);
    expect(w.messages).toEqual([]);
  });
});

describe('#5907 result and push receipt', () => {
  const result = {
    version: 1, repo: 'hadron-memory/hadron-server', batchHead: HEAD, baseMain: 'd'.repeat(40), suite: 'PASS', wallSeconds: 240,
    historical: false, diagnostic: false,
    prs: [{ number: 5812, head: 'c'.repeat(40) }], dropped: [{ number: 5879, reason: 'conflict' }],
  };
  const receipt = {
    version: 1, verified: true, repo: result.repo, batchHead: HEAD, baseMain: 'd'.repeat(40), pushedAt: '2026-12-02T15:00:00Z',
    prs: [{ number: 5812, head: 'c'.repeat(40) }],
  };
  it('accepts the real test slice result shape', async () => {
    const built = { repo: result.repo, base: result.baseMain, head: HEAD, historical: false, diagnostic: false,
      merged: [{ number: 5812, head: 'c'.repeat(40) }], dropped: [{ number: 5879, reason: 'conflict' }] };
    const tested = await testTrain(built, { runSuite: async () => ({ status: 'PASS', failures: [] }), rebuild: async () => { throw new Error('unexpected rebuild'); } });
    expect(train.recordInputs(tested, receipt, '— Test Operator')).toMatchObject({ head: HEAD, prs: [5812], dropped: [5879] });
  });
  it('accepts a matching tested result and push receipt', () => {
    const b = train.recordInputs(result, receipt, '— Test Operator');
    expect(b.head).toBe(HEAD);
    expect(b.prs).toEqual([5812]);
    expect(b.dropped).toEqual([5879]);
  });
  it('refuses mismatched heads, PR sets and historical test results', () => {
    expect(() => train.recordInputs(result, { ...receipt, verified: false }, 'sig')).toThrow();
    expect(() => train.recordInputs(result, { ...receipt, verified: undefined }, 'sig')).toThrow();
    expect(() => train.recordInputs(result, { ...receipt, batchHead: 'e'.repeat(40) }, 'sig')).toThrow();
    expect(() => train.recordInputs(result, { ...receipt, baseMain: 'f'.repeat(40) }, 'sig')).toThrow();
    expect(() => train.recordInputs(result, { ...receipt, prs: [{ number: 5812, head: 'f'.repeat(40) }] }, 'sig')).toThrow();
    expect(() => train.recordInputs({ ...result, historical: true }, receipt, 'sig')).toThrow();
    expect(() => train.recordInputs({ ...result, diagnostic: true }, receipt, 'sig')).toThrow();
    expect(() => train.recordInputs({ ...result, diagnostic: undefined }, receipt, 'sig')).toThrow();
  });
});
