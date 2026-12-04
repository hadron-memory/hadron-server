/**
 * #5896 — pins for the two charset guards of the sessionless error fingerprint (`src/composition/mcp/sessionlessFault.ts`).
 *
 * Coverage pins, not red-first: both guards exist on main and these tests pass there. What they add is that each
 * guard is now load-bearing in a test. Before them, removing or widening `SAFE_PATH` (mutant M7), removing
 * `SAFE_LABEL` or raising its length bound (mutant M9), or dropping the `continue` after the `SAFE_PATH` test left
 * every test green (SEC10 delta on PR #5881).
 *
 * Each pin asserts the REDACTION, not just the shape: the unsafe text is absent from the whole field set the log line
 * is built from, and the safe neighbour (the next safe frame, the frame of a redacted label) is still logged, so a
 * pin cannot pass by logging nothing at all.
 */
import { describe, it, expect } from 'vitest';
import { sessionlessFaultFields, sourceFrame } from './sessionlessFault.js';

const SENTINEL = 'SENTINEL5896';
const ROOT = '/srv/checkout';

/** An error whose stack is exactly `Error: m` followed by `frames`, so the header match is not what is under test. */
function withFrames(...frames: string[]): Error {
  const e = new Error('m');
  e.stack = ['Error: m', ...frames].join('\n');
  return e;
}

describe('#5896 SAFE_PATH: a frame whose relative path is not plain code is skipped, and the next safe frame is logged', () => {
  // Each directory name carries a character outside `[\w@./+-]`; the sentinel marks where it would leak.
  const unsafeDirs: Array<[string, string]> = [
    ['a space', `${SENTINEL} dir`],
    ['a tab', `${SENTINEL}\tdir`],
    ['a colon', `${SENTINEL}:dir`],
    ['a quote', `${SENTINEL}"dir`],
    ['a percent sign', `${SENTINEL}%20dir`],
    ['a non-ASCII letter', `${SENTINEL}é`],
    ['a parenthesis', `${SENTINEL}(dir)`],
  ];

  it.each(unsafeDirs)('a directory name with %s', (_label, dir) => {
    const e = withFrames(
      `    at evil (${ROOT}/src/${dir}/x.ts:7:3)`,
      `    at good (${ROOT}/src/mcp/y.ts:12:5)`,
    );
    const frame = sourceFrame(e, ROOT);
    expect(frame).toBe('src/mcp/y.ts:12 good');
    expect(frame).not.toContain(SENTINEL);
  });

  it('an unsafe frame with no safe frame after it gives no frame at all', () => {
    const e = withFrames(`    at evil (${ROOT}/src/${SENTINEL} dir/x.ts:7:3)`);
    expect(sourceFrame(e, ROOT)).toBeUndefined();
  });

  it('a plain path using every allowed character is logged as is (the guard is not simply refusing everything)', () => {
    const e = withFrames(`    at ok (${ROOT}/src/@scope/a_b-c+d.e/f1.ts:3:1)`);
    expect(sourceFrame(e, ROOT)).toBe('src/@scope/a_b-c+d.e/f1.ts:3 ok');
  });

  it('through the log fields: the unsafe path is in no field, the safe frame is', () => {
    const e = withFrames(
      `    at evil (${process.cwd()}/src/${SENTINEL} dir/x.ts:7:3)`,
      `    at good (${process.cwd()}/src/mcp/y.ts:12:5)`,
    );
    const fields = sessionlessFaultFields(e);
    expect(fields.frame).toBe('src/mcp/y.ts:12 good');
    expect(JSON.stringify(fields)).not.toContain(SENTINEL);
  });
});

describe('#5896 SAFE_LABEL: an error class whose name is not an identifier logs no name field', () => {
  /** An Error subclass whose own `name` (what `error.constructor.name` reads) is `label`. */
  function errorOfClass(label: string): Error {
    class Labelled extends Error {}
    Object.defineProperty(Labelled, 'name', { value: label });
    return new Labelled('m');
  }

  const unsafeLabels: Array<[string, string]> = [
    ['a space', `${SENTINEL} Error`],
    ['62 characters (one past the bound)', `${SENTINEL}${'A'.repeat(62 - SENTINEL.length)}`],
    ['a far longer name', `${SENTINEL}${'A'.repeat(200)}`],
    ['a leading digit', `9${SENTINEL}`],
    ['a newline', `${SENTINEL}\nError`],
    ['a colon', `${SENTINEL}:Error`],
    ['a dot', `${SENTINEL}.Error`],
  ];

  it.each(unsafeLabels)('a class name with %s', (_label, name) => {
    const e = errorOfClass(name);
    expect(e.constructor.name).toBe(name); // the scenario holds: the label really is the unsafe text
    const fields = sessionlessFaultFields(e);
    expect(fields).not.toHaveProperty('name');
    expect(JSON.stringify(fields)).not.toContain(SENTINEL);
    // The rest of the fingerprint survives: only the label is withheld.
    expect(fields.frame).toMatch(/^src\/composition\/mcp\/sessionlessFault5896\.test\.ts:\d+/);
  });

  it('an identifier of exactly 61 characters (the bound) is logged', () => {
    const name = `L${'a'.repeat(60)}`;
    expect(name).toHaveLength(61);
    expect(sessionlessFaultFields(errorOfClass(name)).name).toBe(name);
  });
});
