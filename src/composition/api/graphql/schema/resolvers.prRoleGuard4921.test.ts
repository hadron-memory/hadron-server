/**
 * #4921 / #5804: the CI guard that keeps team role names out of the PR protocol runs as a real script
 * (`scripts/check-pr-protocol-role-literals.sh`, called by `.github/workflows/no-agent-specific-code.yml`). Each pin builds a
 * disposable git repository and runs the script in it; the old pin matched the workflow's YAML text and proved nothing about
 * the guard. Coverage stays on `resolvers.prProtocol.ts` only (#5804 item 3).
 * Red on main: there is no script, so every run exits 127 and the clean and real-tree pins fail with the rest.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, symlinkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../../../../', import.meta.url));
const SCRIPT = join(ROOT, 'scripts/check-pr-protocol-role-literals.sh');
const PROTOCOL = 'src/modules/proj/api/graphql/schema/resolvers.prProtocol.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function git(cwd: string, ...args: string[]) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
}
/** A committed repository holding `files`. */
function repo(files: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), 'rg5804-'));
  dirs.push(d);
  git(d, 'init', '-q');
  git(d, 'config', 'user.email', 't@example.invalid');
  git(d, 'config', 'user.name', 't');
  for (const [p, c] of Object.entries({ 'README.md': 'x\n', ...files })) {
    mkdirSync(join(d, p, '..'), { recursive: true });
    writeFileSync(join(d, p), c);
  }
  git(d, 'add', '-A');
  git(d, 'commit', '-q', '-m', 'fixture');
  return d;
}
const run = (cwd: string) => spawnSync('bash', [SCRIPT], { cwd, encoding: 'utf8' });

describe('#4921 / #5804 the PR protocol role-literal guard, run for real', () => {
  it('a protocol file with no team role literal passes', () => {
    const r = run(repo({ [PROTOCOL]: "const roles = await appProtocolRoleList(tx, app.id, 'DEFECT_LINK');\n" }));
    expect(r.status, r.stderr).toBe(0);
  });

  it.each([
    ['coordinator, in code', "const x = 'coordinator';\n"],
    ['qa-engineer, in code', "const x = 'qa-engineer';\n"],
    ['Coordinator, capitalised, in a comment', '// The Coordinator withdraws it.\n'],
    ['QA-Engineer, upper case, in refusal text', "throw new Error('Only a QA-ENGINEER links a defect.');\n"],
  ])('%s fails (exit 1) and names the file', (_label, line) => {
    const r = run(repo({ [PROTOCOL]: `const ok = 1;\n${line}` }));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${PROTOCOL}:2:${line.trimEnd()}`); // path:line:text, as documented
  });

  it('a literal in another file is out of this guard (coverage stays on the protocol file)', () => {
    const r = run(repo({ [PROTOCOL]: 'const ok = 1;\n', 'src/lib/other.ts': "const x = 'coordinator';\n" }));
    expect(r.status, r.stderr).toBe(0);
  });

  it('a repository without the protocol file is not judged clean: exit 2, never a silent pass', () => {
    const r = run(repo({ 'src/lib/other.ts': 'const ok = 1;\n' }));
    expect(r.status).toBe(2);
  });

  it('a tracked protocol file deleted from the work tree is not judged clean: exit 2 (F2)', () => {
    const d = repo({ [PROTOCOL]: 'const ok = 1;\n' });
    rmSync(join(d, PROTOCOL));
    const r = run(d);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('nothing was judged');
  });

  it('a directory standing where the tracked protocol file was is not judged clean: exit 2 (D1)', () => {
    const d = repo({ [PROTOCOL]: 'const ok = 1;\n' });
    rmSync(join(d, PROTOCOL));
    mkdirSync(join(d, PROTOCOL));
    const r = run(d);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('nothing was judged');
  });

  it('a symlink standing where the tracked protocol file was is not judged clean: exit 2, even to a readable file holding a literal (D1)', () => {
    const d = repo({ [PROTOCOL]: 'const ok = 1;\n', 'elsewhere.ts': "const x = 'coordinator';\n" });
    rmSync(join(d, PROTOCOL));
    symlinkSync(join(d, 'elsewhere.ts'), join(d, PROTOCOL));
    const r = run(d);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('nothing was judged');
  });

  it('a git grep that errors is not judged clean: exit 2, with the reason on stderr (F1)', () => {
    const d = repo({ [PROTOCOL]: 'const ok = 1;\n' });
    const found = spawnSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' });
    expect(found.error, 'bash started').toBeUndefined();
    expect(found.status, 'git is on the PATH').toBe(0);
    const real = String(found.stdout).trim();
    expect(real, 'the resolved git path').not.toBe('');
    const bin = mkdtempSync(join(tmpdir(), 'rg5804-bin-'));
    dirs.push(bin);
    writeFileSync(join(bin, 'git'), '#!/bin/sh\nif [ "$1" = grep ]; then exit 128; fi\nexec "$REAL_GIT" "$@"\n');
    chmodSync(join(bin, 'git'), 0o755);
    const r = spawnSync('bash', [SCRIPT], { cwd: d, encoding: 'utf8', env: { ...process.env, REAL_GIT: real, PATH: `${bin}:${process.env.PATH}` } });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('git grep failed (status 128)');
  });

  it('a directory that is not a git work tree is not judged clean: exit 2', () => {
    const d = mkdtempSync(join(tmpdir(), 'rg5804-nogit-'));
    dirs.push(d);
    expect(run(d).status).toBe(2);
  });

  it('this tree passes it, and the workflow calls the script instead of an inline grep', () => {
    const r = spawnSync('bash', [SCRIPT], { cwd: ROOT, encoding: 'utf8' });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    const workflow = readFileSync(join(ROOT, '.github/workflows/no-agent-specific-code.yml'), 'utf8');
    expect(workflow).toContain('scripts/check-pr-protocol-role-literals.sh');
    expect(workflow).not.toMatch(/git grep -niP '\\b\(coordinator/);
  });
});
