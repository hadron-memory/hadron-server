/** #5068: the in-lock re-read on the retry path keeps the sweep's processing order, whatever order the database returns. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { disableMirrorWriteCapture } from '../../../../shared/test/disableMirrorWriteCapture.js';

const env = vi.hoisted(() => ({ root: '', bare: '' }));
vi.mock('../../../../shared/config.js', () => ({ get GRAPHS_PATH() { return env.root; } }));
vi.mock('./execGit.js', () => ({
  execGit: vi.fn(async (args: string[], options: { cwd?: string } = {}) => {
    const stdout = execFileSync('git', ['-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always', '-c', `url.${env.bare}.insteadOf=${SOURCE}`, ...args],
      { ...options, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { stdout, stderr: '' };
  }),
}));
import { withMirrorCheckout } from './gitMirrorCheckout.js';
import { compareMirrorObligations } from './mirrorDueTime.js';
disableMirrorWriteCapture();

const SOURCE = 'https://github.com/synthetic/reread5068.git';
const IDENT = { GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...IDENT }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
let memoryId: string;
const NOW = new Date('2026-12-03T12:00:00Z');
const at = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * 60_000);

beforeEach(async () => {
  env.root = mkdtempSync(join(tmpdir(), 'betty-reread5068-'));
  env.bare = join(env.root, 'remote.git');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  await cleanDb(db);
  git(env.root, 'init', '--bare', '-b', 'main', env.bare);
  const seed = join(env.root, 'seed'); mkdirSync(seed);
  git(seed, 'init', '-b', 'main'); writeFileSync(join(seed, 'seed.txt'), 'seed');
  git(seed, 'add', '-A'); git(seed, 'commit', '-m', 'seed'); git(seed, 'push', env.bare, 'main');
  const org = await db.organization.create({ data: { name: 'Reread fixture', urn: 'reread5068.test' } });
  const memory = await db.memory.create({ data: { organizationId: org.id, name: 'Reread', urn: 'reread5068.test:memory', class: 'knowledge', source: SOURCE } });
  memoryId = memory.id;
  mkdirSync(join(env.root, org.urn));
  execFileSync('git', ['-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always', '-c', `url.${env.bare}.insteadOf=${SOURCE}`, 'clone', SOURCE, join(env.root, org.urn, 'memory')], { stdio: 'ignore' });
});
afterEach(() => { vi.restoreAllMocks(); rmSync(env.root, { recursive: true, force: true }); });

type Seed = { nodeId: string; kind?: 'WRITE' | 'REMOVE'; removeLoc?: string; state: 'PENDING' | 'FAILED'; attempts: number; ago: number };
const seed = (s: Seed) => db.gitMirrorObligation.create({ data: { memoryId, nodeId: s.nodeId, kind: s.kind ?? 'WRITE', removeLoc: s.removeLoc ?? '', branch: 'main', state: s.state, errorClass: s.state === 'PENDING' ? 'PENDING' : 'PUSH_FAILED', attempts: s.attempts, attemptSeq: 0n, lastAttemptAt: at(s.ago) } });
// What the checkout hands to beforeGit, with the database returning its rows in `physical` order.
async function handed(physical: 'asc' | 'desc') {
  const original = db.gitMirrorObligation.findMany.bind(db.gitMirrorObligation);
  const spy = vi.spyOn(db.gitMirrorObligation, 'findMany').mockImplementation(((args: Parameters<typeof original>[0]) =>
    original(args).then(rows => physical === 'desc' ? [...rows].reverse() : rows)) as never);
  let seen: { nodeId: string; kind: string; removeLoc: string; branch: string }[] = [];
  const batch = (await original({ where: { memoryId } })).map(r => ({ nodeId: r.nodeId, kind: r.kind, removeLoc: r.removeLoc, branch: r.branch }));
  await withMirrorCheckout({
    memoryId, clientId: 'reread5068', commitSubject: 't', logPrefix: '[t]', db,
    retry: { now: NOW, maxAttempts: 10, branch: 'main' }, obligations: batch,
    beforeGit: async refs => { seen = refs.map(r => ({ nodeId: r.nodeId, kind: r.kind, removeLoc: r.removeLoc ?? '', branch: r.branch ?? '' })); return false; },
  }, () => {});
  spy.mockRestore();
  return seen.map(r => `${r.nodeId}/${r.kind}/${r.removeLoc}`);
}
async function seedMixed() {
  // due times (ms before NOW): n-pending-old is PENDING 90 min ago (due then); n-failed is 1 attempt, 60 min ago -> due 55 min ago;
  // two rows tie exactly on due time (same state, attempts, time) and differ only by node, kind, removeLoc.
  await seed({ nodeId: 'n-pending-old', state: 'PENDING', attempts: 1, ago: 90 });
  await seed({ nodeId: 'n-failed', state: 'FAILED', attempts: 1, ago: 60 });
  await seed({ nodeId: 'n-tie-b', state: 'PENDING', attempts: 1, ago: 30 });
  await seed({ nodeId: 'n-tie-a', kind: 'REMOVE', removeLoc: 'z/old', state: 'PENDING', attempts: 1, ago: 30 });
  await seed({ nodeId: 'n-tie-a', kind: 'REMOVE', removeLoc: 'a/old', state: 'PENDING', attempts: 1, ago: 30 });
  await seed({ nodeId: 'n-tie-a', kind: 'WRITE', removeLoc: '', state: 'PENDING', attempts: 1, ago: 30 });
}
const EXPECTED = ['n-pending-old/WRITE/', 'n-failed/WRITE/', 'n-tie-a/WRITE/', 'n-tie-a/REMOVE/a/old', 'n-tie-a/REMOVE/z/old', 'n-tie-b/WRITE/'];

describe('#5068 the in-lock re-read keeps the sweep order', () => {
  // beforeGit answering false settles the debt, so each physical order seeds its own rows.
  it.each(['desc', 'asc'] as const)('hands the obligations over in due-time order with the nodeId, kind, removeLoc, branch tiebreak when the database returns them %s', async physical => {
    await seedMixed();
    expect(await handed(physical)).toEqual(EXPECTED);
  });
  it('ranks kind as the database does (the enum declaration order), not by label', async () => {
    await seedMixed();
    const rows = await db.$queryRaw<{ kind: string }[]>`SELECT DISTINCT kind FROM git_mirror_obligations WHERE memory_id = ${memoryId} ORDER BY kind`;
    expect(rows.map(r => r.kind)).toEqual(['WRITE', 'REMOVE']);
    const row = (kind: string) => ({ nodeId: 'n', kind, removeLoc: '', branch: 'b', state: 'PENDING', attempts: 1, lastAttemptAt: at(10) });
    expect(compareMirrorObligations(row('WRITE'), row('REMOVE'))).toBeLessThan(0);
  });
  it('the comparator is a total order: due time first, then nodeId, kind, removeLoc, branch, by code unit', () => {
    const row = (nodeId: string, kind: string, removeLoc: string, branch: string, ago: number) => ({ nodeId, kind, removeLoc, branch, state: 'PENDING', attempts: 1, lastAttemptAt: at(ago) });
    const rows = [row('b', 'WRITE', '', 'x', 10), row('a', 'WRITE', '', 'y', 10), row('a', 'WRITE', '', 'x', 10), row('c', 'WRITE', '', 'x', 20), row('a', 'REMOVE', 'q', 'x', 10)];
    const sorted = [...rows].sort(compareMirrorObligations).map(r => `${r.nodeId}/${r.kind}/${r.removeLoc}/${r.branch}`);
    expect(sorted).toEqual(['c/WRITE//x', 'a/WRITE//x', 'a/WRITE//y', 'a/REMOVE/q/x', 'b/WRITE//x']);
    expect([...rows].reverse().sort(compareMirrorObligations).map(r => `${r.nodeId}/${r.kind}/${r.removeLoc}/${r.branch}`)).toEqual(sorted);
  });
});
