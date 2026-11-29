/**
 * #5579 pins (Refs #2363): the ticker-wake needs-person escalation post.
 *
 * When an ambiguous send is FIRST retained in needs-person.json, the script posts one team-chat message to the
 * worker's head — the cor:agt:020:12 reporting line's first live owner (Vera's #2363 ruling: "the worker's head"
 * by default, never a fixed name), walking past retired heads the way the server's own alarm chain does. When the
 * line is empty or unreadable, the config's explicit destination is the ruling's allowance; still nothing → one
 * closed-code log line. The post is authored by the worker session bound in the CONFIG-NAMED posting directory
 * (Bruce's ruling [159821]: explicit config only, no default, no discovery; unset/unbound/refused → one closed-code
 * line, no fallback credential, never --as-me). A failed post blocks nothing and acks nothing. One post per entry,
 * keyed on the retention's own first-write (the existing needsPersonKey dedupe).
 *
 * These are the unit pins; the pass-level pins (the retention hook, dry mode, no-repeat, never-blocks) live at the
 * end of ticker-wake.test.ts, which owns the full delivery harness.
 */
import { describe, expect, it } from 'vitest';
import { buildSchema, parse, validate } from 'graphql';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WORKER_HEAD, resolveEscalationTarget, escalationBody, escalationArgv, postNeedsPersonEscalation, holdOf,
} from './ticker-wake.js';
import { loadConfig, RouterError, type Config, type RunResult, type Runner } from '../orca-attention-router/router.js';
import { typeDefs } from '../../src/api/graphql/schema/typeDefs.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ticker-wake-esc-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const cfg = (over: Partial<Config> = {}): Config => ({
  app: 'hrn:app:test:team', channel: 'chan', hadronCli: 'hadron', orcaCli: 'orca', stateDir: dir,
  roster: [], busyWaitMs: 10, submitWaitS: 1, coordinatorWatchMinutes: 20,
  ...over,
} as Config);
const esc = (postingDir?: string, fallbackDestination?: string): Config =>
  cfg({ tickerEscalation: { ...(postingDir !== undefined ? { postingDir } : {}), ...(fallbackDestination !== undefined ? { fallbackDestination } : {}) } });

/** One head per worker id, or null for no line; `retired` is the head the SUBJECT reports to. */
type Heads = Record<string, { id: string; name: string; retired?: boolean } | null>;
const headRun = (heads: Heads, err?: string): Runner => (argv) => {
  const q = argv[2];
  if (typeof q === 'string' && q.includes('reportsTo')) {
    if (err) return { code: 0, stdout: JSON.stringify({ errors: [{ message: err, extensions: { code: 'INTERNAL_SERVER_ERROR' } }] }), stderr: '' };
    const w = (argv.find((a, i) => argv[i - 1] === '-F' && a.startsWith('w=')) ?? '=x').slice(2);
    const h = heads[w] ?? null;
    return {
      code: 0,
      stdout: JSON.stringify({ data: { worker: { id: w, reportsTo: h ? { id: h.id, name: h.name } : null, reportsToRetired: Boolean(h?.retired) } } }),
      stderr: '',
    };
  }
  throw new Error(`unexpected call ${JSON.stringify(argv)}`);
};
const headSpy = (heads: Heads, err?: string) => {
  const queries: string[] = [];
  const run: Runner = (argv) => { if (argv[0] === 'hadron') queries.push(String(argv[2])); return headRun(heads, err)(argv); };
  return { queries, run };
};
const postSpy = (reply: () => RunResult = () => ({ code: 0, stdout: '{"ok":true}', stderr: '' })) => {
  const calls: Array<{ argv: string[]; cwd: string }> = [];
  return { calls, run: (argv: string[], cwd: string): Promise<RunResult> => { calls.push({ argv, cwd }); return Promise.resolve(reply()); } };
};
const WORKER = { id: 'w-ada', name: 'Ada' };
const ENTRY = { receiver: 'term_a#inc-1', at: Date.UTC(2026, 9, 21), requestId: 'r1' } as const;

describe('#5579 — the reporting-head query', () => {
  const schema = buildSchema(typeDefs);
  it('WORKER_HEAD validates against the real typeDefs and reads reportsTo with the retired flag', () => {
    expect(validate(schema, parse(WORKER_HEAD)).map((e) => e.message)).toEqual([]);
    expect(WORKER_HEAD).toContain('reportsTo{id name}');
    expect(WORKER_HEAD).toContain('reportsToRetired');
  });
});

describe('#5579 — destination resolution (the head first, config only for an empty or unreadable line)', () => {
  it('a live head is the destination (cor:agt:020:12; Vera: "the worker\'s head", never a fixed name)', () => {
    const r = resolveEscalationTarget(esc('/tmp/posting', 'Dara'), headRun({ 'w-ada': { id: 'w-bruce', name: 'Bruce' } }), 'w-ada');
    expect(r).toEqual({ target: { name: 'Bruce', mention: 'bruce', via: 'head' } });
  });
  it('a retired head is walked past, to the first live owner up the line (the server alarm-chain semantics)', () => {
    const r = resolveEscalationTarget(esc(), headRun({
      'w-ada': { id: 'w-bruce', name: 'Bruce', retired: true },
      'w-bruce': { id: 'w-dara', name: 'Dara' },
    }), 'w-ada');
    expect(r).toEqual({ target: { name: 'Dara', mention: 'dara', via: 'head' } });
  });
  it('a line of only retired heads is bounded: the walk stops after 8 reads and names no destination', () => {
    const heads: Heads = { 'w-ada': { id: 'w-1', name: 'H1', retired: true } };
    for (let i = 1; i < 10; i++) heads[`w-${i}`] = { id: `w-${i + 1}`, name: `H${i + 1}`, retired: true };
    const spy = headSpy(heads);
    const r = resolveEscalationTarget(esc(), spy.run, 'w-ada');
    expect(r).toEqual({ none: 'reporting line too long' });
    expect(spy.queries).toHaveLength(8);
  });
  it('no line and no config destination names none, with the closed reason', () => {
    expect(resolveEscalationTarget(esc(), headRun({ 'w-ada': null }), 'w-ada')).toEqual({ none: 'no reporting line' });
  });
  it('no line falls to the config destination, named as the explicit choice it is', () => {
    expect(resolveEscalationTarget(esc('/tmp/posting', 'Dara'), headRun({ 'w-ada': null }), 'w-ada'))
      .toEqual({ target: { name: 'Dara', mention: 'dara', via: 'config' } });
  });
  it('a readable head is never replaced by the config destination (never a silent fallback)', () => {
    const r = resolveEscalationTarget(esc('/tmp/posting', 'Dara'), headRun({ 'w-ada': { id: 'w-bruce', name: 'Bruce' } }), 'w-ada');
    expect(r).toEqual({ target: { name: 'Bruce', mention: 'bruce', via: 'head' } });
  });
  it('an unreadable line names none (closed reason) rather than throwing', () => {
    expect(resolveEscalationTarget(esc(), headRun({}, 'head read down'), 'w-ada')).toEqual({ none: 'reporting line unreadable' });
  });
  it('an unreadable line falls to the config destination (the gate: empty OR unreadable)', () => {
    expect(resolveEscalationTarget(esc('/tmp/posting', 'Dara'), headRun({}, 'head read down'), 'w-ada'))
      .toEqual({ target: { name: 'Dara', mention: 'dara', via: 'config' } });
  });
  it('a head whose name has no mention token cannot be mentioned: the config leg answers', () => {
    const r = resolveEscalationTarget(esc('/tmp/posting', 'Dara'), headRun({ 'w-ada': { id: 'w-x', name: '###' } }), 'w-ada');
    expect(r).toEqual({ target: { name: 'Dara', mention: 'dara', via: 'config' } });
  });
  it('a head whose token is a broadcast word is refused (never a group mention); the config leg answers', () => {
    const r = resolveEscalationTarget(esc('/tmp/posting', 'Dara'), headRun({ 'w-ada': { id: 'w-x', name: 'All' } }), 'w-ada');
    expect(r).toEqual({ target: { name: 'Dara', mention: 'dara', via: 'config' } });
  });
  it('a config destination that is itself reserved (team) names none: never a group mention', () => {
    expect(resolveEscalationTarget(esc('/tmp/posting', 'Team'), headRun({ 'w-ada': null }), 'w-ada')).toEqual({ none: 'destination reserved' });
  });
  it('a config destination with no mention token names none', () => {
    expect(resolveEscalationTarget(esc('/tmp/posting', '###'), headRun({ 'w-ada': null }), 'w-ada')).toEqual({ none: 'destination unmentionable' });
  });
});

describe('#5579 — the post body', () => {
  const HEAD = { name: 'Bruce', mention: 'bruce', via: 'head' } as const;
  it('mentions exactly ONE worker — the destination — and carries the entry\'s safe identity fields', () => {
    const b = escalationBody(HEAD, WORKER, ENTRY);
    expect(b.startsWith('@bruce ')).toBe(true);
    expect(b.slice(1).includes('@')).toBe(false); // no second mention, ever (never a group)
    expect(b).toContain('Ada');
    expect(b).toContain('w-ada');
    expect(b).toContain('term_a#inc-1');
    expect(b).toContain(new Date(ENTRY.at).toISOString());
    expect(b).toContain('r1');
  });
  it('a hostile worker name cannot inject a mention or a line break', () => {
    const b = escalationBody(HEAD, { id: 'w-ada', name: 'A@all \nBruce' }, ENTRY);
    expect(b.slice(1).includes('@')).toBe(false);
    expect(b.includes('\n')).toBe(false);
  });
  it('carries no wake text, detail or coverage — only the archive line\'s identity fields', () => {
    const b = escalationBody(HEAD, WORKER, { ...ENTRY, detail: 'secret-flow detail', text: 'the typed nudge text', coverage: ['T:1'] } as typeof ENTRY);
    expect(b).not.toContain('secret-flow');
    expect(b).not.toContain('typed nudge');
    expect(b).not.toContain('T:1');
  });
  it('says what to do, and what it is not: a notice to the head, not the alarm, not an acknowledgement', () => {
    const b = escalationBody(HEAD, WORKER, ENTRY);
    expect(b).toContain('needs a person');
    expect(b).toMatch(/not .*acknowledgement/);
    expect(b).toMatch(/not .*alarm/);
    expect(b).toContain('needs-person');
  });
});

describe('#5579 — the post command', () => {
  it('is one `team chat post` under --json with the body as --body, and never a fallback credential', () => {
    const argv = escalationArgv('hadron', 'the body');
    expect(argv).toEqual(['hadron', 'team', 'chat', 'post', '--json', '--body', 'the body']);
    expect(argv).not.toContain('--as-me');
    expect(argv.filter((a) => a.startsWith('--')).sort()).toEqual(['--body', '--json']);
  });
});

describe('#5579 — posting (one closed-code line per outcome; never throws; never blocks)', () => {
  const capture = (): string[] => { const lines: string[] = []; return { lines, log: (l: string) => lines.push(l) }; };
  it('posts once in the posting directory and logs the one success line', async () => {
    const p = postSpy();
    const c = capture();
    await postNeedsPersonEscalation(esc('/tmp/posting'), headRun({ 'w-ada': { id: 'w-bruce', name: 'Bruce' } }), p.run, WORKER, ENTRY, c.log);
    expect(p.calls).toHaveLength(1);
    expect(p.calls[0].cwd).toBe('/tmp/posting');
    expect(c.lines).toEqual(['needs-person escalation posted to Bruce']);
  });
  it('posting directory unset: no spawn, one closed-code line', async () => {
    const p = postSpy();
    const c = capture();
    await postNeedsPersonEscalation(cfg(), headRun({ 'w-ada': { id: 'w-bruce', name: 'Bruce' } }), p.run, WORKER, ENTRY, c.log);
    expect(p.calls).toHaveLength(0);
    expect(c.lines).toEqual(['needs-person escalation not posted (posting directory unset)']);
  });
  it('unbound directory (CLI exit 4): one attempt, one closed-code line, no fallback credential', async () => {
    const p = postSpy(() => ({ code: 4, stdout: '', stderr: '' }));
    const c = capture();
    await postNeedsPersonEscalation(esc('/tmp/posting'), headRun({ 'w-ada': { id: 'w-bruce', name: 'Bruce' } }), p.run, WORKER, ENTRY, c.log);
    expect(p.calls).toHaveLength(1); // sent once, never retried
    expect(c.lines).toEqual(['needs-person escalation not posted (posting directory unbound)']);
  });
  it('refused (exit 5): the server\'s public code is logged and nothing else of the refusal', async () => {
    const p = postSpy(() => ({ code: 5, stdout: JSON.stringify({ error: { serverCode: 'TEAM_CHAT_DUPLICATE' } }), stderr: '' }));
    const c = capture();
    await postNeedsPersonEscalation(esc('/tmp/posting'), headRun({ 'w-ada': { id: 'w-bruce', name: 'Bruce' } }), p.run, WORKER, ENTRY, c.log);
    expect(c.lines).toEqual(['needs-person escalation not posted (refused: TEAM_CHAT_DUPLICATE)']);
  });
  it('a private or unknown refusal code collapses to the class, and its text never reaches the log', async () => {
    const p = postSpy(() => ({ code: 5, stdout: JSON.stringify({ error: { serverCode: 'your private text' } }), stderr: '' }));
    const c = capture();
    await postNeedsPersonEscalation(esc('/tmp/posting'), headRun({ 'w-ada': { id: 'w-bruce', name: 'Bruce' } }), p.run, WORKER, ENTRY, c.log);
    expect(c.lines).toEqual(['needs-person escalation not posted (refused: other)']);
    expect(c.lines.join(' ')).not.toContain('private');
  });
  it('any other failure is one closed-code line and the promise still resolves (blocks nothing)', async () => {
    const p = { calls: [] as Array<{ argv: string[]; cwd: string }>, run: (argv: string[], cwd: string): Promise<RunResult> => { p.calls.push({ argv, cwd }); return Promise.reject(new Error('spawn went away')); } };
    const c = capture();
    await expect(postNeedsPersonEscalation(esc('/tmp/posting'), headRun({ 'w-ada': { id: 'w-bruce', name: 'Bruce' } }), p.run as any, WORKER, ENTRY, c.log)).resolves.toBeUndefined();
    expect(c.lines).toEqual(['needs-person escalation not posted (post failed: spawn)']);
  });
  it('a nonzero exit without a refusal shape is one closed-code line', async () => {
    const p = postSpy(() => ({ code: 1, stdout: '', stderr: '' }));
    const c = capture();
    await postNeedsPersonEscalation(esc('/tmp/posting'), headRun({ 'w-ada': { id: 'w-bruce', name: 'Bruce' } }), p.run, WORKER, ENTRY, c.log);
    expect(c.lines).toEqual(['needs-person escalation not posted (post failed: exit 1)']);
  });
  it('no destination: no spawn, one closed-code line naming the reason', async () => {
    const p = postSpy();
    const c = capture();
    await postNeedsPersonEscalation(esc('/tmp/posting'), headRun({ 'w-ada': null }), p.run, WORKER, ENTRY, c.log);
    expect(p.calls).toHaveLength(0);
    expect(c.lines).toEqual(['needs-person escalation not posted (no destination: no reporting line)']);
  });
  it('every escalation line is an info line, never a hold', () => {
    expect(holdOf('needs-person escalation posted to Bruce')).toBe('info');
    expect(holdOf('needs-person escalation not posted (posting directory unset)')).toBe('info');
    expect(holdOf('needs-person escalation not posted (refused: TEAM_CHAT_DUPLICATE)')).toBe('info');
  });
});

describe('#5579 — the shared router config carries the escalation keys', () => {
  const write = (o: unknown): string => {
    const p = join(dir, 'config.json');
    writeFileSync(p, JSON.stringify(o));
    return p;
  };
  // A function, not a const: `dir` exists only once beforeEach has run, and a const would freeze stateDir: undefined
  // into every fixture (the key vanishes in JSON.stringify), failing these pins for a reason that is not the pin.
  const base = (): Record<string, unknown> => ({ app: 'a', channel: 'c', stateDir: dir, roster: [] });
  it('absent by default (no posting directory, no destination: the post cannot run until configured)', () => {
    expect(loadConfig(write(base())).tickerEscalation).toBeUndefined();
  });
  it('postingDir and fallbackDestination are accepted, and ~ in postingDir expands', () => {
    const c = loadConfig(write({ ...base(), tickerEscalation: { postingDir: '~/posting', fallbackDestination: 'Dara' } }));
    expect(c.tickerEscalation?.postingDir).toBe(join(process.env.HOME ?? '/root', 'posting'));
    expect(c.tickerEscalation?.fallbackDestination).toBe('Dara');
  });
  it('each key alone is accepted', () => {
    expect(loadConfig(write({ ...base(), tickerEscalation: { fallbackDestination: 'Dara' } })).tickerEscalation).toEqual({ fallbackDestination: 'Dara' });
    expect(loadConfig(write({ ...base(), tickerEscalation: { postingDir: '/tmp/p' } })).tickerEscalation?.postingDir).toBe('/tmp/p');
  });
  it('anything but a non-empty string or absent refuses the config (no default, no discovery)', () => {
    for (const bad of [7, '', '  ', null, true]) {
      expect(() => loadConfig(write({ ...base(), tickerEscalation: { postingDir: bad } }))).toThrow(RouterError);
      expect(() => loadConfig(write({ ...base(), tickerEscalation: { fallbackDestination: bad } }))).toThrow(RouterError);
    }
    for (const bad of [7, 'x', [], true]) expect(() => loadConfig(write({ ...base(), tickerEscalation: bad }))).toThrow(RouterError);
  });
});
