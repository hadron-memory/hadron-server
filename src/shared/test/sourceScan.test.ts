/** #5542 item 1: the shared source-scan helper resolves the tree from its own location and names itself and the file when it fails. */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { productionFiles, readCode, readSource, withoutComments } from './sourceScan.js';

describe('#5542 sourceScan', () => {
  it('lists production files only, as repo-relative forward-slash paths, whatever the working directory', () => {
    const files = productionFiles();
    expect(files).toContain('src/modules/core/lib/asset/ownerBytes.ts');
    expect(files.filter((p) => p.endsWith('.test.ts') || /^src\/(?:modules\/[^/]+|shared|composition|tools\/gh)\/test\//.test(p) || p.includes('/generated/'))).toEqual([]);
    expect(files.every((p) => p.startsWith('src/') && !p.includes('\\'))).toBe(true);
  });

  it('resolves the tree from its own location: a child process started in another directory lists the same files', () => {
    const script = "import('./src/shared/test/sourceScan.ts').then((m) => console.log(JSON.stringify(m.productionFiles())))";
    const run = (cwd: string) => JSON.parse(execFileSync(process.execPath, ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href, '-e', script.replace('./src', `${process.cwd().split('\\').join('/')}/src`)], { cwd, encoding: 'utf8' })) as string[];
    expect(run(tmpdir())).toEqual(productionFiles());
  });

  it('a file it cannot read is named, with the helper', () => {
    expect(() => readSource('src/lib/asset/does-not-exist.ts')).toThrow(/src\/shared\/test\/sourceScan\.ts: cannot read src\/lib\/asset\/does-not-exist\.ts/);
  });

  it('withoutComments drops line and block comments but keeps a URL', () => {
    expect(withoutComments("a(); // gone\n/* gone */ b('http://x');")).toBe("a(); \n b('http://x');");
    expect(readCode('src/modules/core/lib/asset/ownerBytes.ts')).not.toMatch(/#5506/); // its header is a comment
  });
});
