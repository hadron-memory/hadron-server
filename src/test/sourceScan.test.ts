/** #5542 item 1: the shared source-scan helper resolves the tree from its own location and names itself and the file when it fails. */
import { describe, expect, it } from 'vitest';
import { productionFiles, readCode, readSource, withoutComments } from './sourceScan.js';

describe('#5542 sourceScan', () => {
  it('lists production files only, as repo-relative forward-slash paths, whatever the working directory', () => {
    const files = productionFiles();
    expect(files).toContain('src/lib/asset/ownerBytes.ts');
    expect(files.filter((p) => p.endsWith('.test.ts') || p.startsWith('src/test/') || p.includes('/generated/'))).toEqual([]);
    expect(files.every((p) => p.startsWith('src/') && !p.includes('\\'))).toBe(true);
  });

  it('a file it cannot read is named, with the helper', () => {
    expect(() => readSource('src/lib/asset/does-not-exist.ts')).toThrow(/src\/test\/sourceScan\.ts: cannot read src\/lib\/asset\/does-not-exist\.ts/);
  });

  it('withoutComments drops line and block comments but keeps a URL', () => {
    expect(withoutComments("a(); // gone\n/* gone */ b('http://x');")).toBe("a(); \n b('http://x');");
    expect(readCode('src/lib/asset/ownerBytes.ts')).not.toMatch(/#5506/); // its header is a comment
  });
});
