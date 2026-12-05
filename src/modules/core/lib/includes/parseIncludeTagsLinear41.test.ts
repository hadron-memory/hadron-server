import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  IncludeSyntaxError, TooManyIncludeTags, locateIncludeTags, locateLiteralIncludeTags, maskCode, parseIncludeTags,
} from './parseIncludeTags.js';
import * as parser from './parseIncludeTags.js';
import { runKilledChild } from '../../../../shared/test/killedChild.js';

// Read off the module object so the old code (which has no scanner export) fails these pins on their values.
type Scan = (text: string) => Iterable<{ index: number; end: number; inner: string }>;
const scanIncludeTags = (parser as Record<string, unknown>).scanIncludeTags as Scan | undefined;
const OLD_TAG = /\{\{>\s*([^}]*?)\s*\}\}/g;

/*
 * hadron-internal#41: the include mask and tag scan do work linear in the text, with the same
 * results as before (the oracle is parseIncludeTagsOracle41.test.ts).
 */

const targets = (s: string) => parseIncludeTags(s).map(t => t.target);
const refusal = (fn: () => unknown) => {
  try {
    fn();
    return null;
  } catch (e) {
    return { name: (e as Error).name, raw: (e as IncludeSyntaxError).raw };
  }
};

describe('fixed table: the built masking and tag activation are kept (hadron-internal#41)', () => {
  it('a longer opener closes at a shorter later run (preserve as built; cor:dmo:150:02 question stays open)', () => {
    const s = '```a {{> x}} `` b';
    expect(maskCode(s)).toBe(' '.repeat(15) + ' b');
    expect(targets(s)).toEqual([]);
    expect(locateLiteralIncludeTags(s)).toEqual([{ index: 5, raw: '{{> x}}' }]);
  });

  it('a nearer shorter run loses to a longer run of the opener\'s own length', () => {
    expect(targets('``` a ` {{> t}} `` c ``` {{> u}}')).toEqual(['u']);
  });

  it('the largest available length wins over a smaller one', () => {
    // Opener of 3; later runs of 1 and 2 only: it closes at the run of 2, so the tag after it is active.
    expect(targets('``` {{> t}} ` x `` {{> u}}')).toEqual(['u']);
    expect(maskCode('``` ` x `` y')).toBe(' '.repeat(10) + ' y');
  });

  it('a span closes at the FIRST later run of the chosen length', () => {
    expect(targets('`` a `` {{> t}} `` b')).toEqual(['t']);
  });

  it('an opener with no later run of any length up to its own is skipped, and the next run opens', () => {
    expect(targets('` {{> a}} `` {{> b}} ``')).toEqual(['a']);
  });

  it('a span does not cross a blank line', () => {
    expect(targets('a ` b\n\n{{> real}} c ` d')).toEqual(['real']);
    expect(targets('a ` b\n \n{{> real}} c ` d')).toEqual(['real']);
  });

  it('a span may wrap lines inside one paragraph', () => {
    expect(targets('`one\n{{> a}}\ntwo` {{> b}}')).toEqual(['b']);
  });

  it('CRLF: a CR after a fence run is not a fence (as built), the runs then pair inline', () => {
    expect(targets('```\r\n{{> a}}\r\n```\r\n{{> b}}')).toEqual(['b']);
    expect(targets('`x\r\n{{> a}}\r\n` {{> b}}')).toEqual(['b']);
  });

  it('fences still open and close on the whole run', () => {
    expect(targets('````\n{{> a}}\n```\n{{> b}}\n````\n{{> c}}')).toEqual(['c']);
    expect(targets('~~~ info\n{{> a}}\n~~~\n{{> b}}')).toEqual(['b']);
    // An info string with a backtick is not a fence; its run then pairs inline with the shorter run (as built).
    expect(targets('``` x`y\n{{> a}}\n```')).toEqual(['a']);
  });

  it('tag shapes: a lone } ends the attempt, the next opener is tried', () => {
    expect(locateIncludeTags('{{> a } {{> b}}')).toMatchObject([{ target: 'b', raw: '{{> b}}', index: 8 }]);
  });

  it('tag shapes: an opener inside an unclosed tag belongs to the first one', () => {
    expect(refusal(() => parseIncludeTags('{{> a {{> b}}'))).toEqual({ name: 'IncludeSyntaxError', raw: '{{> a {{> b}}' });
  });

  it('tag shapes: an empty or blank tag is a missing target', () => {
    expect(refusal(() => parseIncludeTags('{{>}}'))).toEqual({ name: 'IncludeSyntaxError', raw: '{{>}}' });
    expect(refusal(() => parseIncludeTags('{{> }}'))).toEqual({ name: 'IncludeSyntaxError', raw: '{{> }}' });
  });

  it('tag shapes: inner whitespace is trimmed, raw is kept', () => {
    expect(locateIncludeTags('{{>  \ta \u00a0}}')).toMatchObject([{ target: 'a', raw: '{{>  \ta \u00a0}}', index: 0 }]);
  });

  it('tag shapes: consecutive tags, and a tag after a closed one', () => {
    expect(locateIncludeTags('{{> a}} {{> b}}{{> c}}}').map(t => [t.target, t.index])).toEqual([['a', 0], ['b', 8], ['c', 15]]);
  });

  it('literal walk: a raw tag that starts where an active tag ends, or ends where one starts, is still literal (both overlap bounds)', () => {
    // The active tag `{{> a}}` ends at 7, exactly where the literal `{{> b `}}` starts.
    expect(locateLiteralIncludeTags('{{> a}}{{> b `}}`')).toEqual([{ index: 7, raw: '{{> b `}}' }]);
    // The literal `{{> a`}}` ends at 9, exactly where the active `{{> b}}` starts.
    expect(locateLiteralIncludeTags('`{{> a`}}{{> b}}')).toEqual([{ index: 1, raw: '{{> a`}}' }]);
  });

  it('tag shapes: an opener with no } anywhere after it is not a tag', () => {
    expect(targets('{{> a {{> b {{>')).toEqual([]);
  });
});

describe('scanIncludeTags: the exported scanner gives what the earlier regex matched (index, end, capture)', () => {
  const viaRegex = (s: string) => [...s.matchAll(OLD_TAG)].map(m => ({ index: m.index!, end: m.index! + m[0].length, inner: m[1]! }));
  it.each([
    '{{>  a  }}', '{{> a b }}', '{{>\ta\u00a0}}', '{{> a } {{> b}}', '{{> a {{> b}}', '{{>}}', '{{> }}', '{{> a}}}}', '{{{> a}}',
    '{{> a}} {{> b}}', 'x {{> a', '}} {{> a }}',
  ])('%j', s => {
    expect(scanIncludeTags).toBeTypeOf('function');
    expect([...scanIncludeTags!(s)]).toEqual(viaRegex(s));
  });
  it('seeded random strings over the tag alphabet', () => {
    let a = 0x41;
    const next = () => { a = (Math.imul(a, 1103515245) + 12345) >>> 0; return a / 4294967296; };
    const alphabet = ['{{>', '{', '}', '}}', ' ', '\t', '\n', 'a', 'b', '\u00a0', '\ufeff'];
    for (let i = 0; i < 20_000; i++) {
      let s = '';
      for (let k = 1 + Math.floor(next() * 12); k > 0; k--) s += alphabet[Math.floor(next() * alphabet.length)];
      expect({ s, got: [...scanIncludeTags!(s)] }).toEqual({ s, got: viaRegex(s) });
    }
  }, 60_000);
});

describe('refusal order with the tag cap (FIT request; positional, as on the reviewed base)', () => {
  it('a malformed tag before the cap is reached refuses as syntax', () => {
    expect(refusal(() => locateIncludeTags('{{> bad x}} {{> a}} {{> b}}', 1))).toEqual({ name: 'IncludeSyntaxError', raw: '{{> bad x}}' });
  });
  it('the cap is met before a later malformed tag', () => {
    expect(refusal(() => locateIncludeTags('{{> a}} {{> b}} {{> bad x}}', 1))?.name).toBe('TooManyIncludeTags');
  });
  it('the tag one past the cap is itself malformed: syntax wins, as the settings are read first', () => {
    expect(refusal(() => locateIncludeTags('{{> a}} {{> bad x}}', 1))).toEqual({ name: 'IncludeSyntaxError', raw: '{{> bad x}}' });
  });
  it('a cap of zero refuses at the first well-formed tag', () => {
    expect(() => locateIncludeTags('x {{> a}}', 0)).toThrow(TooManyIncludeTags);
  });
});

describe('a paragraph of very many lines parses (X1, not a size policy)', () => {
  it('200,000 lines in one paragraph', () => {
    const s = `{{> a}}\n${'x\n'.repeat(200_000)}{{> b}}`;
    expect(targets(s)).toEqual(['a', 'b']);
    expect(maskCode(s)).toBe(s);
  });
});

/*
 * Budgets, each in a child the parent kills (hadron-internal#41). Sizes are chosen so the old and
 * the new code differ by orders of magnitude: old work at these sizes is many seconds to hours,
 * new work is milliseconds. Each runs the write-side parse and the read-side literal scan.
 */
const PARSER = './src/modules/core/lib/includes/parseIncludeTags.ts';
const INCLUDE_BUDGET_MS = 1000;
/*
 * The laziness pin is judged by the 96 MB child heap (a materialized scanner crashes there), not by
 * time: its honest work is a linear walk of 30 MB, about 500 ms on a loaded dev host, and a starved
 * 2-vCPU CI runner took it past 1 s. A wide wall clock keeps it from flaking without weakening it.
 */
const LAZY_BUDGET_MS = 15_000;

async function withinBudget(build: string, budgetMs = INCLUDE_BUDGET_MS) {
  const r = await runKilledChild(`
    const { parseIncludeTags, locateLiteralIncludeTags } = await import('${PARSER}');
    const s = ${build};
    ready();
    let tags = 0, err = null;
    try { tags = parseIncludeTags(s).length; } catch (e) { err = e.name; }
    const literal = locateLiteralIncludeTags(s).length;
    done({ tags, err, literal });
  `, { budgetMs });
  return r;
}

describe('include parse budgets in a killed child (hadron-internal#41)', () => {
  it.each([
    ['an inline backtick run of 20,000', `'{{> x}} a' + '\`'.repeat(20000) + ' b'`],
    ['a backtick run of 20,000 then a CR', `'\`'.repeat(20000) + '\\r {{> x}} b'`],
    ['a fence run of 100,000 then a CR, its span closing on the next line (the fence pattern alone)', `'\`'.repeat(100000) + '\\r {{> x}}\\nb ' + '\`'.repeat(100000) + ' {{> y}}'`],
    ['an unclosed opener and 20,000 spaces', `'{{>' + ' '.repeat(20000) + 'x {{> y}'`],
    ['2,000 openers each followed by 50 spaces', `('{{>' + ' '.repeat(50)).repeat(2000) + 'x'`],
    ['400,000 openers', `'{{>'.repeat(400000) + 'x'`],
    ['400,000 openers before one lone } (the cached first brace)', `'{{>'.repeat(400000) + '} x'`],
    ['an unclosed opener before a fenced block the mask turns to spaces', `'{{> \\n\`\`\`\\n' + ('y'.repeat(99) + '\\n').repeat(200) + '\`\`\`\\nend'`],
  ])('%s', async (_name, build) => {
    const r = await withinBudget(build);
    expect({ outcome: r.outcome, stderr: r.stderr.slice(0, 500) }).toEqual({ outcome: 'done', stderr: '' });
  }, 90_000);

  it('the scanner differential, run in a killed child so a scanner that loops fails fast instead of holding the shard', async () => {
    const r = await runKilledChild(`
      const { scanIncludeTags } = await import('${PARSER}');
      const OLD = /\\{\\{>\\s*([^}]*?)\\s*\\}\\}/g;
      const viaRegex = s => [...s.matchAll(OLD)].map(m => [m.index, m.index + m[0].length, m[1]].join('|'));
      const alphabet = ['{{>', '{', '}', '}}', ' ', 'a'];
      let a = 0x41;
      const next = () => { a = (Math.imul(a, 1103515245) + 12345) >>> 0; return a / 4294967296; };
      const inputs = ['{{> a } {{> b}}', '{{> a {{> b}}', '{{>}} {{> a}}', '{{> a } } {{> b}} {{> c}}'];
      for (let i = 0; i < 2000; i++) {
        let s = '';
        for (let k = 1 + Math.floor(next() * 10); k > 0; k--) s += alphabet[Math.floor(next() * alphabet.length)];
        inputs.push(s);
      }
      ready();
      let mismatches = 0;
      for (const s of inputs) {
        const got = [...scanIncludeTags(s)].map(m => [m.index, m.end, m.inner].join('|'));
        if (got.join('\\n') !== viaRegex(s).join('\\n')) mismatches++;
      }
      done({ mismatches });
    `, { budgetMs: LAZY_BUDGET_MS });
    expect({ outcome: r.outcome, result: r.result }).toEqual({ outcome: 'done', result: { mismatches: 0 } });
  }, 90_000);

  it('the scan stays lazy: a cap of one over five million tags refuses without materializing them', async () => {
    const r = await runKilledChild(`
      const { locateIncludeTags, locateLiteralIncludeTags } = await import('${PARSER}');
      const s = '{{>a}}'.repeat(5_000_000);
      s.indexOf('x');
      ready();
      let err = null;
      try { locateIncludeTags(s, 1, s); } catch (e) { err = e.name; }
      const literal = locateLiteralIncludeTags(s, s).length;
      done({ err, literal });
    `, { budgetMs: LAZY_BUDGET_MS, maxOldSpaceMb: 96 });
    expect({ outcome: r.outcome, result: r.result }).toEqual({ outcome: 'done', result: { err: 'TooManyIncludeTags', literal: 0 } });
  }, 90_000);
});

/*
 * Regex inventory: a supplement, not functional proof. It fails when a regex literal in these
 * files is restored or added without review. Update the list only with a reviewed reason.
 */
function regexLiterals(file: string): string[] {
  const src = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (n: ts.Node) => {
    if (n.kind === ts.SyntaxKind.RegularExpressionLiteral) found.push(n.getText(src));
    ts.forEachChild(n, visit);
  };
  visit(src);
  return found;
}

describe('regex inventory (hadron-internal#41)', () => {
  it('parseIncludeTags.ts holds only the reviewed literals', () => {
    expect(regexLiterals('src/modules/core/lib/includes/parseIncludeTags.ts')).toEqual([
      '/^ {0,3}(?=(`{3,}|~{3,}))\\1(.*)$/',
      '/^(?: {4}|\\t)/',
      '/[^\\n]/g',
      '/\\s+/',
      '/^rev=(\\d+)$/',
    ]);
  });
  it('template.ts holds no include-tag literal', () => {
    expect(regexLiterals('src/modules/core/lib/includes/template.ts')).toEqual(['/\\{\\{[#^/]?([a-zA-Z0-9_-]+)\\./g']);
  });
});
