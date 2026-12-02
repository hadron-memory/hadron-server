/** #5907: a pushed batch gets one PR receipt and one batch announcement. */
// @ts-expect-error — plain .mjs module without declarations
import * as train from './merge-train.mjs';

const HEAD = 'a'.repeat(40);
const batch = { head: HEAD, prs: [5812, 5832], suite: 'PASS', wallSeconds: 240, dropped: [5879], pushedAt: '2026-12-02T15:00:00Z', signature: '— Test Operator', mergeTasks: { 5812: 'AT0.1.1', 5832: 'AT0.2.1' } };

describe('#5907 record', () => {
  function world(pushed = true, prInBatch = true) {
    const comments = new Map<number, string[]>([[5812, []], [5832, []]]);
    const messages: string[] = [];
    const calls: string[] = [];
    const run = (cmd: string, args: string[]) => {
      calls.push([cmd, ...args].join(' '));
      if (cmd === 'gh' && args[0] === 'api' && args[1].includes('/compare/'))
        { const ok = args[1].includes('/compare/b') ? prInBatch : pushed; return { code: 0, stdout: JSON.stringify({ behind_by: ok ? 0 : 1, status: ok ? 'ahead' : 'diverged' }), stderr: '' }; }
      if (cmd === 'gh' && args[0] === 'api' && /\/pulls\/\d+$/.test(args[1]))
        return { code: 0, stdout: JSON.stringify({ merged: true, merge_commit_sha: 'b'.repeat(40) }), stderr: '' };
      const m = args[1]?.match(/\/issues\/(\d+)\/comments/);
      if (cmd === 'gh' && args[0] === 'api' && m) {
        const n = Number(m[1]);
        if (args.includes('POST')) { comments.get(n)!.push(args[args.indexOf('-f') + 1].slice(5)); return { code: 0, stdout: '{}', stderr: '' }; }
        return { code: 0, stdout: JSON.stringify(comments.get(n)!.map(body => ({ body }))), stderr: '' };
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
  it('refuses a result missing its task or push time before calling external tools', () => {
    const w = world();
    expect(() => train.recordTrain(w.run, { ...batch, pushedAt: null })).toThrow(/invalid/);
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
