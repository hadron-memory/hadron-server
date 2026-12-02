/**
 * #5861 item 1 — the reflected `JSON_KEY_RESERVED` path is bounded: 256 UTF-16 code units for the WHOLE path, marker
 * included, one bounded text shared by the message and `extensions.path`. The cut keeps the argument at the head and
 * the offending final segment at the tail, and never splits a surrogate pair. A path at or under the bound is unchanged.
 */
import { describe, expect, it } from 'vitest';
import { assertNoReservedJsonKey, boundReflectedPath, jsonKeyReservedMessage, reservedJsonKeyArgPath } from './jsonKeyReserved.js';

const MAX = 256;
const proto = (): Record<string, unknown> => JSON.parse('{"__proto__":1}');
/** `depth` single-key objects deep, the innermost holding an own `__proto__`. */
const nested = (key: string, depth: number): Record<string, unknown> => {
  let v: Record<string, unknown> = proto();
  for (let i = 0; i < depth; i += 1) v = { [key]: v };
  return v;
};
const refusal = (args: Record<string, unknown>) => {
  try { assertNoReservedJsonKey(args); } catch (e) { return e as { message: string; extensions: { code: string; path: string } }; }
  throw new Error('expected a refusal');
};
const lone = (s: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

describe('#5861 the reflected path is bounded', () => {
  it('a path at or under the bound is unchanged', () => {
    expect(reservedJsonKeyArgPath({ data: nested('a', 3) })).toBe('data.a.a.a.__proto__');
    const key = 'k'.repeat(MAX - 'data.'.length - '.__proto__'.length);
    const path = reservedJsonKeyArgPath({ data: nested(key, 1) })!;
    expect(path.length).toBe(MAX);
    expect(path).toBe(`data.${key}.__proto__`);
  });

  it('a deep path is cut to at most 256 units, with the marker, keeping the argument and the offending key', () => {
    const path = reservedJsonKeyArgPath({ data: nested('level', 200) })!;
    expect(path.length).toBeLessThanOrEqual(MAX);
    expect(path).toContain('…');
    expect(path.startsWith('data.level')).toBe(true);
    expect(path.endsWith('.__proto__')).toBe(true);
  });

  it('an offending key past 256 characters still ends in __proto__, in the message and in extensions.path', () => {
    const err = refusal({ data: nested('x'.repeat(5000), 1) });
    expect(err.extensions.code).toBe('JSON_KEY_RESERVED');
    expect(err.extensions.path.length).toBeLessThanOrEqual(MAX);
    expect(err.extensions.path.endsWith('.__proto__')).toBe(true);
    expect(err.message).toContain(err.extensions.path);
    expect(err.message).toBe(jsonKeyReservedMessage(err.extensions.path));
  });

  it('the bound counts the whole path: many segments of moderate length', () => {
    const path = reservedJsonKeyArgPath({ data: nested('s'.repeat(40), 30) })!;
    expect(path.length).toBeLessThanOrEqual(MAX);
    expect(path.endsWith('.__proto__')).toBe(true);
  });

  it('a cut beside an astral character leaves no lone surrogate', () => {
    // Slide the offset so the cut lands on both halves of the pair at least once.
    for (let pad = 0; pad < 4; pad += 1) {
      const key = 'a'.repeat(pad) + '😀'.repeat(300);
      const path = reservedJsonKeyArgPath({ data: nested(key, 1) })!;
      expect(path.length).toBeLessThanOrEqual(MAX);
      expect(lone(path), `pad ${pad}`).toBe(false);
      expect(path.endsWith('.__proto__')).toBe(true);
    }
  });

  it('a final segment that alone exceeds the bound keeps its END, with no lone surrogate at either edge', () => {
    // The suffix length decides whether the 255-unit window opens on a high or on a low surrogate.
    for (const end of ['END', 'ENDS']) {
      const segment = '.' + '😀'.repeat(400) + end;
      const out = boundReflectedPath(`data${segment}`, segment.length);
      expect(out.length).toBeLessThanOrEqual(MAX);
      expect(out.endsWith(end)).toBe(true);
      expect(lone(out), end).toBe(false);
    }
  });

  it('a path at the bound exactly, and one unit over, behave as stated', () => {
    expect(boundReflectedPath('p'.repeat(MAX), 10)).toBe('p'.repeat(MAX));
    const over = boundReflectedPath('p'.repeat(MAX - 10) + '.__proto__' + 'x', 10);
    expect(over.length).toBe(MAX);
    expect(over).toContain('…');
  });
});
