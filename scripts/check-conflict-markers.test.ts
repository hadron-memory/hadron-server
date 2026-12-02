/**
 * #5655 (sibling of hadron-cli#3446, the approved shape of hadron-cli#3452): no tracked file may carry a committed conflict-marker line.
 * A marker line STARTS with seven '<', '|' or '>' followed by a space, or is exactly seven '=' (a CRLF ending included). There is no
 * allowlist: a setext underline or a rule of exactly seven '=' fails too and must take another form.
 *
 * Each pin builds a throwaway repository. The marker strings are composed (never written literally), so this file passes its own gate.
 * Red on main: there is no script, no package.json entry and no workflow step.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = join(ROOT, 'scripts/check-conflict-markers.sh');
const seven = (c: string) => c.repeat(7);
const MARKERS = [`${seven('<')} HEAD`, `${seven('|')} merged common ancestors`, `${seven('>')} origin/main`, seven('=')];

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function git(cwd: string, ...args: string[]) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
}
/** A committed repository holding `files` (path -> content); `untracked` are written but never added. */
function repo(files: Record<string, string | Buffer>, untracked: Record<string, string> = {}): string {
  const d = mkdtempSync(join(tmpdir(), 'cm5655-'));
  dirs.push(d);
  git(d, 'init', '-q');
  git(d, 'config', 'user.email', 't@example.invalid');
  git(d, 'config', 'user.name', 't');
  for (const [p, c] of Object.entries({ 'README.md': 'clean\n', ...files })) {
    mkdirSync(join(d, p, '..'), { recursive: true });
    writeFileSync(join(d, p), c);
  }
  git(d, 'add', '-A');
  git(d, 'commit', '-q', '-m', 'fixture');
  for (const [p, c] of Object.entries(untracked)) writeFileSync(join(d, p), c);
  return d;
}
const run = (cwd: string) => spawnSync('bash', [SCRIPT], { cwd, encoding: 'utf8' });

describe('#5655 the committed-conflict-marker gate', () => {
  it.each(MARKERS)('a tracked line %j fails (exit 1) and names the file and line', (marker) => {
    const d = repo({ 'src/a.ts': `const x = 1;\n${marker}\nconst y = 2;\n` });
    const r = run(d);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`src/a.ts:2:${marker}`);
  });

  it('a separator with a CRLF ending fails too', () => {
    const r = run(repo({ 'notes.txt': `a\r\n${seven('=')}\r\nb\r\n` }));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('notes.txt:2:');
  });

  it('look-alikes pass: other lengths, a marker not at line start, a label-less angle run, eight =, a == ruler inside text', () => {
    const r = run(repo({
      'a.md': [`${'<'.repeat(6)} six`, `${'>'.repeat(8)} eight`, ` ${seven('<')} indented`, seven('<'), seven('>') + 'x',
        '='.repeat(8), '='.repeat(6), `${seven('=')} trailing text`, `x ${seven('=')}`].join('\n') + '\n',
    }));
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  it('untracked and binary files are not read', () => {
    const binary = Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from(`\n${seven('<')} HEAD\n`)]);
    const r = run(repo({ 'blob.bin': binary }, { 'loose.ts': `${seven('>')} origin/main\n` }));
    expect(r.status).toBe(0);
  });

  it('it judges the whole tree when run from a subdirectory', () => {
    const d = repo({ 'deep/x/y.ts': 'ok\n', 'top.ts': `${seven('>')} origin/main\n` });
    const r = run(join(d, 'deep/x'));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('top.ts:1:');
  });

  it('outside a git work tree it cannot judge: exit 2, never a pass', () => {
    const d = mkdtempSync(join(tmpdir(), 'cm5655-nogit-'));
    dirs.push(d);
    const r = spawnSync('bash', [SCRIPT], { cwd: d, encoding: 'utf8', env: { ...process.env, GIT_CEILING_DIRECTORIES: tmpdir() } });
    expect(r.status).toBe(2);
  });

  it('a git grep failure (a corrupt index) is exit 2, never a pass', () => {
    const d = repo({ 'a.ts': 'ok\n' });
    writeFileSync(join(d, '.git/index'), 'not an index');
    expect(run(d).status).toBe(2);
  });

  it('this repository is clean today (born green)', () => {
    const r = run(ROOT);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  it('CI and the package script run it directly, so neither can swallow the verdict', () => {
    const workflow = readFileSync(join(ROOT, '.github/workflows/conflict-markers.yml'), 'utf8');
    expect(workflow).toMatch(/^\s+run: bash scripts\/check-conflict-markers\.sh\s*$/m);
    expect(workflow).not.toMatch(/check-conflict-markers\.sh\s*(\|\||;|\|)/);
    expect(workflow).not.toMatch(/continue-on-error/);
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['check:conflict-markers']).toBe('bash scripts/check-conflict-markers.sh');
  });
});
