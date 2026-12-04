/**
 * #5579 pins (Refs #2363): the ticker-wake needs-person escalation post.
 *
 * When an ambiguous send is FIRST retained in needs-person.json, the script posts one team-chat message — the
 * cor:agt:020:12 reporting line's first live owner (Vera's #2363 ruling: "the worker's head" by default, never a
 * fixed name), walking past retired heads the way the server's own alarm chain does. When the line is empty or
 * unreadable: the config's explicit destination (the ruling's allowance), else whoever manages the App (the CHECKED
 * stamp's binding of cor:agt:050:26's no-line edge case — the same arms the server's own appManagerUserIds folds,
 * read here over the App-participant surface a worker credential holds). The post is authored by the worker session
 * bound in the CONFIG-NAMED, ABSOLUTE posting directory (Bruce's ruling [159821]: explicit config only, no default,
 * no discovery; unset/unbound/refused → one closed-code line, no fallback credential, never --as-me), names the
 * configured --app so a drifted directory binding is a loud refusal, and is sent once, never retried. A failed post
 * blocks nothing and acks nothing. One post per entry, keyed on the retention's own first-write.
 *
 * These are the unit pins; the pass-level pins (the tail-phase ordering, dry mode, no-repeat, the budget) live at the
 * end of ticker-wake.test.ts, which owns the full delivery harness.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildSchema, parse, validate } from 'graphql';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { execPath } from 'node:process';
import { join } from 'node:path';
import {
  APP_MEMBERS, APP_ORG_ADMINS, WORKER_HEAD, resolveEscalationTarget, escalationBody, escalationArgv,
  postNeedsPersonEscalation, runCommandAsync, holdOf,
} from './ticker-wake.js';
import { loadConfig, RouterError, type Config, type RunResult } from '../orca-attention-router/router.js';
import { typeDefs } from '../../src/composition/api/graphql/schema/typeDefs.js';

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
/** A membership row as APP_MEMBERS / APP_ORG_ADMINS return them (role + the user fields the mention path needs). */
type Member = { role: string; user: { id: string; name: string; handle: string } };
type AppShape = { organizationId: string | null; members: Member[] };

/**
 * The async runner behind the destination walk: the reporting-line query is served from `heads`, the App-member query
 * from `app` ('error' fails it), the org-admin query from `org` ('error' fails it). Every query made is recorded, so
 * a pin can assert which legs were NEVER consulted.
 */
const walkRun = (heads: Heads, app?: AppShape | 'error', org?: Member[] | 'error') => {
  const queries: string[] = [];
  const run = (argv: string[]): Promise<RunResult> => Promise.resolve().then((): RunResult => {
    const q = argv[2];
    if (typeof q === 'string') queries.push(q);
    if (q === WORKER_HEAD) {
      const w = (argv.find((a, i) => argv[i - 1] === '-F' && a.startsWith('w=')) ?? '=x').slice(2);
      const h = heads[w] ?? null;
      return {
        code: 0,
        stdout: JSON.stringify({ data: { worker: { id: w, reportsTo: h ? { id: h.id, name: h.name } : null, reportsToRetired: Boolean(h?.retired) } } }),
        stderr: '',
      };
    }
    if (q === APP_MEMBERS) {
      if (app === 'error') return { code: 0, stdout: JSON.stringify({ errors: [{ message: 'app read down', extensions: { code: 'INTERNAL_SERVER_ERROR' } }] }), stderr: '' };
      return { code: 0, stdout: JSON.stringify({ data: { app: { organizationId: app?.organizationId ?? null, members: app?.members ?? [] } } }), stderr: '' };
    }
    if (q === APP_ORG_ADMINS) {
      if (org === 'error') return { code: 0, stdout: JSON.stringify({ errors: [{ message: 'org read down', extensions: { code: 'FORBIDDEN' } }] }), stderr: '' };
      return { code: 0, stdout: JSON.stringify({ data: { app: { organization: { members: org ?? [] } } } }), stderr: '' };
    }
    throw new Error(`unexpected call ${JSON.stringify(argv)}`);
  });
  return { queries, run };
};

const postSpy = (reply: () => RunResult = () => ({ code: 0, stdout: '{"ok":true}', stderr: '' })) => {
  const calls: Array<{ argv: string[]; cwd: string }> = [];
  return { calls, run: (argv: string[], cwd: string): Promise<RunResult> => { calls.push({ argv, cwd }); return Promise.resolve(reply()); } };
};
const capture = (): { lines: string[]; log: (l: string) => void } => {
  const lines: string[] = [];
  return { lines, log: (l: string) => { lines.push(l); } };
};
const WORKER = { id: 'w-ada', name: 'Ada' };
/** A full ambiguous receipt — the retention entry shape, not a partial (the strict pins type what runs). */
const ENTRY = {
  state: 'ambiguous' as const, coverage: ['T:1'], receiver: 'term_a#inc-1', at: Date.UTC(2026, 9, 21),
  detail: 'send intent recorded before submission; outcome unknown', text: 'the typed nudge text', handle: 'term_a',
  requestId: 'r1', tasks: {}, checkedBefore: null,
};

describe('#5626 — deterministic manager ordering', () => {
  it.each(['app', 'org'] as const)('%s manager IDs use code-unit order even under Czech collation', async (arm) => {
    const original = String.prototype.localeCompare;
    expect(original.call('ch', 'ci', 'cs')).toBeGreaterThan(0); // fail loudly if the runtime lacks Czech collation
    String.prototype.localeCompare = function (other: string) { return original.call(String(this), other, 'cs'); };
    try {
      const members = [
        { role: arm === 'app' ? 'owner' : 'ADMIN', user: { id: 'ci', name: 'Irene', handle: 'irene' } },
        { role: arm === 'app' ? 'owner' : 'ADMIN', user: { id: 'ch', name: 'Hana', handle: 'hana' } },
      ];
      const app = { organizationId: arm === 'org' ? 'org' : null, members: arm === 'app' ? members : [] };
      const result = await resolveEscalationTarget(esc(), walkRun({}, app, arm === 'org' ? members : []).run, 'w-ada');
      expect(result).toEqual({ target: { name: 'Hana', mention: 'hana', via: 'app-manager' } });
    } finally { String.prototype.localeCompare = original; }
  });
});

describe('#5579 — the destination queries', () => {
  const schema = buildSchema(typeDefs);
  it('WORKER_HEAD validates against the real typeDefs and reads reportsTo with the retired flag', () => {
    expect(validate(schema, parse(WORKER_HEAD)).map((e) => e.message)).toEqual([]);
    expect(WORKER_HEAD).toContain('reportsTo{id name}');
    expect(WORKER_HEAD).toContain('reportsToRetired');
  });
  it('APP_MEMBERS validates and reads the App-participant manager arm (owner-role members, org id)', () => {
    expect(validate(schema, parse(APP_MEMBERS)).map((e) => e.message)).toEqual([]);
    expect(APP_MEMBERS).toContain('organizationId');
    expect(APP_MEMBERS).toContain('members{role user{id name handle}}');
  });
  it('APP_ORG_ADMINS validates and reads the org arm SEPARATELY (an org read a non-admin credential cannot make)', () => {
    expect(validate(schema, parse(APP_ORG_ADMINS)).map((e) => e.message)).toEqual([]);
    expect(APP_ORG_ADMINS).toContain('organization{members{role user{id name handle}}}');
  });
});

describe('#5579 — destination resolution (head first; config only for an empty or unreadable line; else the App managers)', () => {
  it('a live head is the destination, and the App managers are never consulted for a resolvable line', async () => {
    const s = walkRun({ 'w-ada': { id: 'w-bruce', name: 'Bruce' } }, { organizationId: null, members: [{ role: 'owner', user: { id: 'u-1', name: 'Belle', handle: 'belle' } }] });
    const r = await resolveEscalationTarget(esc('/tmp/posting', 'Dara'), s.run, 'w-ada');
    expect(r).toEqual({ target: { name: 'Bruce', mention: 'bruce', via: 'head' } });
    expect(s.queries).toEqual([WORKER_HEAD]);
  });
  it('a retired head is walked past, to the first live owner up the line (the server alarm-chain semantics)', async () => {
    const r = await resolveEscalationTarget(esc(), walkRun({
      'w-ada': { id: 'w-bruce', name: 'Bruce', retired: true },
      'w-bruce': { id: 'w-dara', name: 'Dara' },
    }).run, 'w-ada');
    expect(r).toEqual({ target: { name: 'Dara', mention: 'dara', via: 'head' } });
  });
  it('a line of only retired heads is bounded: 8 reads, then the manager leg, then the closed reason', async () => {
    const heads: Heads = { 'w-ada': { id: 'w-1', name: 'H1', retired: true } };
    for (let i = 1; i < 10; i++) heads[`w-${i}`] = { id: `w-${i + 1}`, name: `H${i + 1}`, retired: true };
    const s = walkRun(heads, { organizationId: null, members: [] });
    const r = await resolveEscalationTarget(esc(), s.run, 'w-ada');
    expect(r).toEqual({ none: 'reporting line too long, no app manager' });
    expect(s.queries.filter((q) => q === WORKER_HEAD)).toHaveLength(8);
  });
  it('no line, no config, an owner-role member: the manager leg answers (the CHECKED stamp\'s binding)', async () => {
    const r = await resolveEscalationTarget(esc(), walkRun({ 'w-ada': null }, {
      organizationId: null, members: [{ role: 'owner', user: { id: 'u-2', name: 'Belle', handle: 'belle' } }],
    }).run, 'w-ada');
    expect(r).toEqual({ target: { name: 'Belle', mention: 'belle', via: 'app-manager' } });
  });
  it('an unreadable line reaches the same manager leg (the gate is empty OR unreadable)', async () => {
    const r = await resolveEscalationTarget(esc(), walkRun({}, {
      organizationId: null, members: [{ role: 'owner', user: { id: 'u-2', name: 'Belle', handle: 'belle' } }],
    }).run, 'w-ada');
    expect(r).toEqual({ target: { name: 'Belle', mention: 'belle', via: 'app-manager' } });
  });
  it('no line falls to the config destination FIRST when one is configured, and never reads the managers', async () => {
    const s = walkRun({ 'w-ada': null }, { organizationId: null, members: [{ role: 'owner', user: { id: 'u-2', name: 'Belle', handle: 'belle' } }] });
    const r = await resolveEscalationTarget(esc('/tmp/posting', 'Dara'), s.run, 'w-ada');
    expect(r).toEqual({ target: { name: 'Dara', mention: 'dara', via: 'config' } });
    expect(s.queries).toEqual([WORKER_HEAD]);
  });
  it('no line and nothing else: the closed reason composes the line\'s reason with the manager leg\'s', async () => {
    expect(await resolveEscalationTarget(esc(), walkRun({ 'w-ada': null }, { organizationId: null, members: [] }).run, 'w-ada'))
      .toEqual({ none: 'no reporting line, no app manager' });
  });
  it('an unreadable manager read (APP_MEMBERS fails) names its own closed reason', async () => {
    expect(await resolveEscalationTarget(esc(), walkRun({ 'w-ada': null }, 'error').run, 'w-ada'))
      .toEqual({ none: 'no reporting line, app managers unreadable' });
  });
  it('the owner-role members are folded by USER ID ascending, like the server\'s own fold', async () => {
    const r = await resolveEscalationTarget(esc(), walkRun({ 'w-ada': null }, {
      organizationId: null,
      members: [
        { role: 'owner', user: { id: 'u-9', name: 'Wren', handle: 'wren' } },
        { role: 'owner', user: { id: 'u-2', name: 'Belle', handle: 'belle' } },
      ],
    }).run, 'w-ada');
    expect(r).toEqual({ target: { name: 'Belle', mention: 'belle', via: 'app-manager' } });
  });
  it('a member whose role is not the owner role is skipped (the fold\'s arm is owner-role AppMembers only)', async () => {
    const r = await resolveEscalationTarget(esc(), walkRun({ 'w-ada': null }, {
      organizationId: null,
      members: [
        { role: 'cook', user: { id: 'u-1', name: 'Cook', handle: 'cook' } },
        { role: 'owner', user: { id: 'u-2', name: 'Belle', handle: 'belle' } },
      ],
    }).run, 'w-ada');
    expect(r).toEqual({ target: { name: 'Belle', mention: 'belle', via: 'app-manager' } });
  });
  it('an org-owned App adds the org\'s ADMIN/OWNER members after the App members', async () => {
    const r = await resolveEscalationTarget(esc(), walkRun({ 'w-ada': null }, {
      organizationId: 'org-1', members: [],
    }, [
      { role: 'CONTRIBUTOR', user: { id: 'u-1', name: 'Connie', handle: 'connie' } },
      { role: 'ADMIN', user: { id: 'u-5', name: 'Eve', handle: 'eve' } },
    ]).run, 'w-ada');
    expect(r).toEqual({ target: { name: 'Eve', mention: 'eve', via: 'app-manager' } });
  });
  it('the same user in both arms is deduplicated nearest-first: the App member wins', async () => {
    const r = await resolveEscalationTarget(esc(), walkRun({ 'w-ada': null }, {
      organizationId: 'org-1', members: [{ role: 'owner', user: { id: 'u-1', name: 'Belle', handle: 'belle' } }],
    }, [
      { role: 'OWNER', user: { id: 'u-1', name: 'Someone Else Entirely', handle: 'belle' } },
    ]).run, 'w-ada');
    expect(r).toEqual({ target: { name: 'Belle', mention: 'belle', via: 'app-manager' } });
  });
  it('an unreadable org arm contributes nothing, silently (a non-admin credential): the App-member arm still answers', async () => {
    const r = await resolveEscalationTarget(esc(), walkRun({ 'w-ada': null }, {
      organizationId: 'org-1', members: [{ role: 'owner', user: { id: 'u-2', name: 'Belle', handle: 'belle' } }],
    }, 'error').run, 'w-ada');
    expect(r).toEqual({ target: { name: 'Belle', mention: 'belle', via: 'app-manager' } });
  });
  it('a user-owned App (no organizationId) never makes the org query at all', async () => {
    const s = walkRun({ 'w-ada': null }, { organizationId: null, members: [{ role: 'owner', user: { id: 'u-2', name: 'Belle', handle: 'belle' } }] });
    await resolveEscalationTarget(esc(), s.run, 'w-ada');
    expect(s.queries).toEqual([WORKER_HEAD, APP_MEMBERS]);
  });
  it('a manager without a handle is skipped for the next (the user mention path slugs the HANDLE, not the name)', async () => {
    const r = await resolveEscalationTarget(esc(), walkRun({ 'w-ada': null }, {
      organizationId: null,
      members: [
        { role: 'owner', user: { id: 'u-1', name: 'No Handle', handle: '' } },
        { role: 'owner', user: { id: 'u-2', name: 'Belle', handle: 'belle' } },
      ],
    }).run, 'w-ada');
    expect(r).toEqual({ target: { name: 'Belle', mention: 'belle', via: 'app-manager' } });
  });
  it('a handle whose token is unmentionable or a broadcast word is skipped for the next, never widened to a group', async () => {
    const r = await resolveEscalationTarget(esc(), walkRun({ 'w-ada': null }, {
      organizationId: null,
      members: [
        { role: 'owner', user: { id: 'u-1', name: 'Group', handle: 'all' } },
        { role: 'owner', user: { id: 'u-2', name: 'Odd', handle: '###' } },
        { role: 'owner', user: { id: 'u-3', name: 'Belle', handle: 'belle' } },
      ],
    }).run, 'w-ada');
    expect(r).toEqual({ target: { name: 'Belle', mention: 'belle', via: 'app-manager' } });
  });
  it('a manager with no display name is shown by handle (never an empty name)', async () => {
    const r = await resolveEscalationTarget(esc(), walkRun({ 'w-ada': null }, {
      organizationId: null, members: [{ role: 'owner', user: { id: 'u-2', name: '', handle: 'belle' } }],
    }).run, 'w-ada');
    expect(r).toEqual({ target: { name: 'belle', mention: 'belle', via: 'app-manager' } });
  });
  it('an unreadable line falls to the config destination (the gate: empty OR unreadable)', async () => {
    expect(await resolveEscalationTarget(esc('/tmp/posting', 'Dara'), walkRun({}, 'error').run, 'w-ada'))
      .toEqual({ target: { name: 'Dara', mention: 'dara', via: 'config' } });
  });
  it('a head whose name has no mention token cannot be mentioned: the config leg answers', async () => {
    const r = await resolveEscalationTarget(esc('/tmp/posting', 'Dara'), walkRun({ 'w-ada': { id: 'w-x', name: '###' } }).run, 'w-ada');
    expect(r).toEqual({ target: { name: 'Dara', mention: 'dara', via: 'config' } });
  });
  it('a head whose token is a broadcast word is refused (never a group mention); the config leg answers', async () => {
    const r = await resolveEscalationTarget(esc('/tmp/posting', 'Dara'), walkRun({ 'w-ada': { id: 'w-x', name: 'All' } }).run, 'w-ada');
    expect(r).toEqual({ target: { name: 'Dara', mention: 'dara', via: 'config' } });
  });
  it('a config destination that is itself reserved (team) names none: never a group mention', async () => {
    expect(await resolveEscalationTarget(esc('/tmp/posting', 'Team'), walkRun({ 'w-ada': null }).run, 'w-ada')).toEqual({ none: 'destination reserved' });
  });
  it('a config destination with no mention token names none', async () => {
    expect(await resolveEscalationTarget(esc('/tmp/posting', '###'), walkRun({ 'w-ada': null }).run, 'w-ada')).toEqual({ none: 'destination unmentionable' });
  });
});

describe('#5579 — the post body', () => {
  it('mentions exactly ONE worker — the destination — and carries the entry\'s safe identity fields', () => {
    const b = escalationBody({ name: 'Bruce', mention: 'bruce', via: 'head' }, WORKER, ENTRY);
    expect(b.startsWith('@bruce ')).toBe(true);
    expect(b.slice(1).includes('@')).toBe(false); // no second mention, ever (never a group)
    expect(b).toContain('Ada');
    expect(b).toContain('w-ada');
    expect(b).toContain('term_a#inc-1');
    expect(b).toContain(new Date(ENTRY.at).toISOString());
    expect(b).toContain('r1');
  });
  it('names the addressee\'s capacity per via: the head', () => {
    const b = escalationBody({ name: 'Bruce', mention: 'bruce', via: 'head' }, WORKER, ENTRY);
    expect(b).toContain("as the worker's head");
    expect(b).not.toContain('cor:agt:050:26'); // a chat line carries no citation — and the rule is what BINDS this post
  });
  it('names the addressee\'s capacity per via: a manager of the App', () => {
    const b = escalationBody({ name: 'Belle', mention: 'belle', via: 'app-manager' }, WORKER, ENTRY);
    expect(b.startsWith('@belle ')).toBe(true);
    expect(b).toContain('a manager of this App');
  });
  it('names the addressee\'s capacity per via: the configured destination', () => {
    const b = escalationBody({ name: 'Dara', mention: 'dara', via: 'config' }, WORKER, ENTRY);
    expect(b).toContain('the escalation destination this ticker-wake was configured with');
  });
  it('a hostile worker name cannot inject a mention or a line break', () => {
    const b = escalationBody({ name: 'Bruce', mention: 'bruce', via: 'head' }, { id: 'w-ada', name: 'A@all \nBruce' }, ENTRY);
    expect(b.slice(1).includes('@')).toBe(false);
    expect(b.includes('\n')).toBe(false);
  });
  it('(#5619) a hostile worker name or request id carrying control characters the whitespace collapse does not handle is stripped of them', () => {
    // ESC and CSI open a terminal escape sequence; NUL and DEL are invisible. None is whitespace to `\s+`, so only escField's control-character
    // ranges remove them: deleting the ranges leaves every one of them in the body.
    const hostile = 'Ad\u001b[31ma\u009b2J\u0000\u007fX';
    const b = escalationBody({ name: 'Bruce', mention: 'bruce', via: 'head' }, { id: 'w\u001b-ada', name: hostile }, { ...ENTRY, receiver: 'r\u009bx', requestId: 'req\u001b1' });
    expect(/[\u0000-\u001f\u007f-\u009f]/.test(b)).toBe(false);
    // The printable remainder is kept, so the strip is a strip and not a refusal.
    expect(b).toContain('[31ma2JX');
  });
  it('carries no wake text, detail or coverage — only the archive line\'s identity fields', () => {
    const b = escalationBody({ name: 'Bruce', mention: 'bruce', via: 'head' }, WORKER, { ...ENTRY, detail: 'secret-flow detail', text: 'another typed nudge text', coverage: ['T:2'] });
    expect(b).not.toContain('secret-flow');
    expect(b).not.toContain('nudge text');
    expect(b).not.toContain('T:2');
  });
  it('says what to do, and what it is not: a notice, not the alarm, not an acknowledgement', () => {
    const b = escalationBody({ name: 'Bruce', mention: 'bruce', via: 'head' }, WORKER, ENTRY);
    expect(b).toContain('needs a person');
    expect(b).toMatch(/not .*acknowledgement/);
    expect(b).toMatch(/not .*alarm/);
    expect(b).toContain('needs-person');
  });
});

describe('#5579 — the post command', () => {
  it('is one `team chat post` for the CONFIGURED App under --json with the body as --body, and never a fallback credential', () => {
    const argv = escalationArgv('hadron', 'hrn:app:test:team', 'the body');
    expect(argv).toEqual(['hadron', '--app', 'hrn:app:test:team', 'team', 'chat', 'post', '--json', '--body', 'the body']);
    expect(argv).not.toContain('--as-me');
    expect(argv.filter((a) => a.startsWith('--')).sort()).toEqual(['--app', '--body', '--json']);
  });
});

describe('#5579 — posting (one closed-code line per outcome; never throws; never blocks)', () => {
  it('posts once in the posting directory and logs the one success line', async () => {
    const p = postSpy();
    const c = capture();
    await postNeedsPersonEscalation(esc('/tmp/posting'), walkRun({ 'w-ada': { id: 'w-bruce', name: 'Bruce' } }).run, p.run, WORKER, ENTRY, c.log);
    expect(p.calls).toHaveLength(1);
    expect(p.calls[0].cwd).toBe('/tmp/posting');
    expect(c.lines).toEqual(['needs-person escalation posted to Bruce']);
  });
  it('posting directory unset: no spawn, one closed-code line', async () => {
    const p = postSpy();
    const c = capture();
    await postNeedsPersonEscalation(cfg(), walkRun({ 'w-ada': { id: 'w-bruce', name: 'Bruce' } }).run, p.run, WORKER, ENTRY, c.log);
    expect(p.calls).toHaveLength(0);
    expect(c.lines).toEqual(['needs-person escalation not posted (posting directory unset)']);
  });
  it.each(['', JSON.stringify({ error: { code: 4, message: 'no worker session is bound' } })])('unbound directory (CLI exit 4): one attempt and one closed-code line', async (stdout) => {
    const p = postSpy(() => ({ code: 4, stdout, stderr: '' }));
    const c = capture();
    await postNeedsPersonEscalation(esc('/tmp/posting'), walkRun({ 'w-ada': { id: 'w-bruce', name: 'Bruce' } }).run, p.run, WORKER, ENTRY, c.log);
    expect(p.calls).toHaveLength(1); // sent once, never retried
    expect(c.lines).toEqual(['needs-person escalation not posted (posting directory unbound)']);
  });
  it('#5626 logs an exit-4 App refusal by server code, not as an unbound directory', async () => {
    const p = postSpy(() => ({ code: 4, stdout: JSON.stringify({ error: { code: 4, serverCode: 'APP_NOT_FOUND' } }), stderr: '' }));
    const c = capture();
    await postNeedsPersonEscalation(esc('/tmp/posting'), walkRun({ 'w-ada': { id: 'w-bruce', name: 'Bruce' } }).run, p.run, WORKER, ENTRY, c.log);
    expect(c.lines).toEqual(['needs-person escalation not posted (refused: APP_NOT_FOUND)']);
  });
  // #5771: characterization pins. Without a STRING serverCode there is no typed refusal: exit 4 takes the unbound
  // fallback, any other nonzero exit logs its number. Nothing from the envelope reaches the line.
  it.each([
    ['missing', {}],
    ['a number', { serverCode: 7 }],
    ['null', { serverCode: null }],
    ['a boolean', { serverCode: true }],
    ['an object', { serverCode: { text: 'private code text' } }],
    ['an array', { serverCode: ['APP_NOT_FOUND'] }],
  ] as const)('#5771 serverCode %s: exit 4 falls back to unbound, another exit logs its number', async (_name, fields) => {
    const stdout = JSON.stringify({ error: { code: 4, message: 'private message', ...fields } });
    for (const [code, line] of [
      [4, 'needs-person escalation not posted (posting directory unbound)'],
      [5, 'needs-person escalation not posted (post failed: exit 5)'],
    ] as const) {
      const p = postSpy(() => ({ code, stdout, stderr: 'private stderr' }));
      const c = capture();
      await postNeedsPersonEscalation(esc('/tmp/posting'), walkRun({ 'w-ada': { id: 'w-bruce', name: 'Bruce' } }).run, p.run, WORKER, ENTRY, c.log);
      expect(c.lines).toEqual([line]);
    }
  });
  it('a usage refusal (exit 2) logs the envelope\'s public serverCode like any other refusal', async () => {
    const p = postSpy(() => ({ code: 2, stdout: JSON.stringify({ error: { code: 'BODY_TOO_LARGE', serverCode: 'TEAM_CHAT_BODY_TOO_LARGE' } }), stderr: '' }));
    const c = capture();
    await postNeedsPersonEscalation(esc('/tmp/posting'), walkRun({ 'w-ada': { id: 'w-bruce', name: 'Bruce' } }).run, p.run, WORKER, ENTRY, c.log);
    expect(c.lines).toEqual(['needs-person escalation not posted (refused: TEAM_CHAT_BODY_TOO_LARGE)']);
  });
  it('a server refusal (exit 5): the public code is logged and nothing else of the refusal', async () => {
    const p = postSpy(() => ({ code: 5, stdout: JSON.stringify({ error: { serverCode: 'TEAM_CHAT_DUPLICATE' } }), stderr: '' }));
    const c = capture();
    await postNeedsPersonEscalation(esc('/tmp/posting'), walkRun({ 'w-ada': { id: 'w-bruce', name: 'Bruce' } }).run, p.run, WORKER, ENTRY, c.log);
    expect(c.lines).toEqual(['needs-person escalation not posted (refused: TEAM_CHAT_DUPLICATE)']);
  });
  it('a private or unknown refusal code collapses to the class, and its text never reaches the log', async () => {
    const p = postSpy(() => ({ code: 5, stdout: JSON.stringify({ error: { serverCode: 'your private text' } }), stderr: '' }));
    const c = capture();
    await postNeedsPersonEscalation(esc('/tmp/posting'), walkRun({ 'w-ada': { id: 'w-bruce', name: 'Bruce' } }).run, p.run, WORKER, ENTRY, c.log);
    expect(c.lines).toEqual(['needs-person escalation not posted (refused: other)']);
    expect(c.lines.join(' ')).not.toContain('private');
  });
  it('any other failure is one closed-code line and the promise still resolves (blocks nothing)', async () => {
    const calls: Array<{ argv: string[]; cwd: string }> = [];
    const run = (argv: string[], cwd: string): Promise<RunResult> => { calls.push({ argv, cwd }); return Promise.reject(new Error('spawn went away')); };
    const c = capture();
    await expect(postNeedsPersonEscalation(esc('/tmp/posting'), walkRun({ 'w-ada': { id: 'w-bruce', name: 'Bruce' } }).run, run, WORKER, ENTRY, c.log)).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(c.lines).toEqual(['needs-person escalation not posted (post failed: spawn)']);
  });
  it('a nonzero exit without a refusal shape is one closed-code line', async () => {
    const p = postSpy(() => ({ code: 1, stdout: '', stderr: '' }));
    const c = capture();
    await postNeedsPersonEscalation(esc('/tmp/posting'), walkRun({ 'w-ada': { id: 'w-bruce', name: 'Bruce' } }).run, p.run, WORKER, ENTRY, c.log);
    expect(c.lines).toEqual(['needs-person escalation not posted (post failed: exit 1)']);
  });
  it('no destination anywhere: no spawn, one closed-code line naming the composed reason', async () => {
    const p = postSpy();
    const c = capture();
    await postNeedsPersonEscalation(esc('/tmp/posting'), walkRun({ 'w-ada': null }, { organizationId: null, members: [] }).run, p.run, WORKER, ENTRY, c.log);
    expect(p.calls).toHaveLength(0);
    expect(c.lines).toEqual(['needs-person escalation not posted (no destination: no reporting line, no app manager)']);
  });
  it('every escalation line is an info line, never a hold', () => {
    expect(holdOf('needs-person escalation posted to Bruce')).toBe('info');
    expect(holdOf('needs-person escalation not posted (posting directory unset)')).toBe('info');
    expect(holdOf('needs-person escalation not posted (refused: TEAM_CHAT_DUPLICATE)')).toBe('info');
  });
});

describe('#5579 — the async spawner runs the post in the posting directory', () => {
  it('runs the command with cwd set (the binding there is the author)', async () => {
    const out = await runCommandAsync([execPath, '-e', 'console.log(process.cwd())'], dir);
    expect(out.code).toBe(0);
    expect(out.stdout.trim()).toBe(dir);
  }, 30_000);
  it('a nonexistent working directory is a failed call, not a throw: code 1, EMPTY stdout, the errno', async () => {
    const out = await runCommandAsync([execPath, '-e', 'console.log(1)'], join(dir, 'not-there'));
    expect(out.code).toBe(1);
    expect(out.stdout).toBe('');
    expect(out.stderr).toMatch(/^call failed: ENOENT/);
  }, 30_000);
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
    expect(c.tickerEscalation?.postingDir).toBe(join(homedir(), 'posting'));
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
  it('a RELATIVE postingDir refuses the config (ruling #159821: it would silently resolve against the spawner\'s cwd)', () => {
    for (const bad of ['relative/posting', './posting', 'posting']) {
      expect(() => loadConfig(write({ ...base(), tickerEscalation: { postingDir: bad } }))).toThrow(/must be an absolute path/);
    }
  });
  it('an unknown tickerEscalation key refuses the config (a typo must not silently disable every post)', () => {
    expect(() => loadConfig(write({ ...base(), tickerEscalation: { postingDir: '/tmp/p', zzz: 1 } }))).toThrow(/has no "zzz" key/);
  });
});

describe('#5579 — CI tsc never covers scripts/, so this file pins its own typecheck', () => {
  // The targeted compiler invocation is the one CI never makes: strict, nodenext, over the three files this change
  // touches. Main's #5624/#5649 fixed the two errors the pin previously allowed, so the baseline is now EMPTY:
  // the allowed error multiset is [], and ANY error is a regression this pin exists to catch, including in THIS file.
  // `process.cwd()`, not import.meta.url: vitest rewrites the module's import.meta.url to a path that omits the
  // worktree segment, while the worker's cwd is the repo root the tsc paths are relative to. An unspawnable tsc can
  // never read as a clean baseline: only tsc's own diagnostics exits (1 or 2 — with --noEmit an errors-found run
  // exits 2) return output to judge; a missing binary, a signal or any other exit rethrows and FAILS the pin —
  // it can never silently pass.
  const root = process.cwd();
  const runTsc = (): string => {
    try {
      return execFileSync(
        join(root, 'node_modules', '.bin', 'tsc'),
        ['--noEmit', '--strict', '--target', 'es2022', '--module', 'nodenext', '--moduleResolution', 'nodenext',
          '--skipLibCheck', '--types', 'node',
          'scripts/ticker-wake/ticker-wake.ts', 'scripts/orca-attention-router/router.ts', 'scripts/ticker-wake/escalation5579.test.ts'],
        { cwd: root, encoding: 'utf8' },
      );
    } catch (e) {
      const err = e as { status?: unknown; stdout?: unknown };
      if (err.status === 1 || err.status === 2) return String(err.stdout ?? '');
      throw e;
    }
  };
  const diagnostics = (output: string): string[] => output
    .split('\n')
    .filter((l) => /error TS\d+:/.test(l))
    .map((l) => l.replace(/\(\d+,\d+\)/, ''))
    .sort();
  it('#5626 catches global and file-anchored compiler diagnostics', () => {
    const out = "error TS6053: File 'missing.ts' not found.\nerror TS5023: Unknown compiler option.\nfile.ts(1,2): error TS1234: broken";
    expect(diagnostics(out)).toEqual([
      "error TS5023: Unknown compiler option.",
      "error TS6053: File 'missing.ts' not found.",
      'file.ts: error TS1234: broken',
    ]);
  });
  it('the strict error multiset is empty (the #5624 baseline is clean; any error is a regression)', () => {
    expect(diagnostics(runTsc())).toEqual([]);
  }, 120_000);
});
