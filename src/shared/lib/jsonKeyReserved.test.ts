/**
 * #5733 PR 2 (BLIND F1 on #5760): the helper's own claims, pinned without a database: the first hit in document order,
 * own keys only, a root array, keys that cannot read as a path (empty, dotted, bracketed), a deep value that would
 * overflow a recursive walk, shared references and cycles, and the argument-name prefix.
 */
import { describe, expect, it } from 'vitest';
import { assertNoReservedJsonKey, jsonKeyReservedMessage, reservedJsonKeyArgPath, reservedJsonKeyPath } from './jsonKeyReserved.js';

const j = (s: string) => JSON.parse(s) as unknown;

describe('reservedJsonKeyPath', () => {
  it('finds an own key at the root, nested, and under an array; null when there is none', () => {
    expect(reservedJsonKeyPath(j('{"__proto__":1}'))).toBe('__proto__');
    expect(reservedJsonKeyPath(j('{"a":{"b":{"__proto__":1}}}'))).toBe('a.b.__proto__');
    expect(reservedJsonKeyPath(j('{"a":[{"x":1},{"__proto__":1}]}'))).toBe('a[1].__proto__');
    expect(reservedJsonKeyPath(j('[{"x":1},[{"__proto__":1}]]'))).toBe('[1][0].__proto__');
    expect(reservedJsonKeyPath(j('{"a":{"x__proto__":1,"__proto__x":2,"proto":3},"b":["__proto__"]}'))).toBeNull();
    for (const scalar of [null, undefined, 1, 'str', true]) expect(reservedJsonKeyPath(scalar)).toBeNull();
  });

  it('ignores an inherited __proto__ (an object literal sets the prototype; only an own key is a key)', () => {
    expect(reservedJsonKeyPath({ __proto__: { p: 1 }, a: 1 })).toBeNull();
  });

  it('answers the first hit in document order, own keys of an object before its children', () => {
    expect(reservedJsonKeyPath(j('{"a":{"__proto__":1},"b":{"__proto__":2}}'))).toBe('a.__proto__');
    expect(reservedJsonKeyPath(j('{"a":{"deep":{"__proto__":1}},"__proto__":2}'))).toBe('__proto__');
    expect(reservedJsonKeyPath(j('{"a":[{"deep":{"__proto__":1}},{"__proto__":2}]}'))).toBe('a[0].deep.__proto__');
  });

  it('quotes a key that is not a plain identifier, so no key can read as another path', () => {
    expect(reservedJsonKeyPath(j('{"":{"__proto__":1}}'))).toBe('[""].__proto__');
    expect(reservedJsonKeyPath(j('{"a.b":{"__proto__":1}}'))).toBe('["a.b"].__proto__');
    expect(reservedJsonKeyPath(j('{"x":{"a[0]":{"__proto__":1}}}'))).toBe('x["a[0]"].__proto__');
    expect(reservedJsonKeyPath(j('{"x":{"has \\"quote\\"":{"__proto__":1}}}'))).toBe('x["has \\"quote\\""].__proto__');
  });

  it('walks a value nested far deeper than the call stack allows', () => {
    const depth = 200_000;
    const text = '{"a":'.repeat(depth) + '{"__proto__":1}' + '}'.repeat(depth);
    const path = reservedJsonKeyPath(j(text));
    expect(path?.endsWith('.a.__proto__')).toBe(true);
    expect(path?.length).toBe(depth * 2 + '__proto__'.length);
  });

  it('ends on a cycle and visits a shared object once', () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(reservedJsonKeyPath(cyclic)).toBeNull();
    const withHit = j('{"__proto__":1}') as object;
    const outer: Record<string, unknown> = { loop: null, hit: withHit };
    outer.loop = outer;
    expect(reservedJsonKeyPath(outer)).toBe('hit.__proto__');
    // A shared object referenced many times is walked once: 2^40 paths, one visit each level.
    let node: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 40; i++) node = { l: node, r: node };
    expect(reservedJsonKeyPath(node)).toBeNull();
  });
});

describe('reservedJsonKeyArgPath and assertNoReservedJsonKey', () => {
  it('prefixes the argument name, joining an index without a dot, and skips null and undefined', () => {
    expect(reservedJsonKeyArgPath({ data: j('{"x":{"__proto__":1}}') })).toBe('data.x.__proto__');
    expect(reservedJsonKeyArgPath({ data: j('[{"__proto__":1}]') })).toBe('data[0].__proto__');
    expect(reservedJsonKeyArgPath({ 'widgets[2].config': j('{"__proto__":1}') })).toBe('widgets[2].config.__proto__');
    expect(reservedJsonKeyArgPath({ a: null, b: undefined, c: { ok: 1 } })).toBeNull();
  });

  it('names the first offending argument in the order given', () => {
    expect(reservedJsonKeyArgPath({ schema: j('{"__proto__":1}'), data: j('{"__proto__":1}') })).toBe('schema.__proto__');
    expect(reservedJsonKeyArgPath({ data: j('{"__proto__":1}'), schema: j('{"__proto__":1}') })).toBe('data.__proto__');
  });

  it('throws JSON_KEY_RESERVED with the path and the shared message, never a value', () => {
    let err: any = null;
    try { assertNoReservedJsonKey({ data: j('{"x":{"__proto__":"SECRETVALUE"}}') }); } catch (e) { err = e; }
    expect(err?.extensions).toEqual({ code: 'JSON_KEY_RESERVED', path: 'data.x.__proto__' });
    expect(err?.message).toBe(jsonKeyReservedMessage('data.x.__proto__'));
    expect(err?.message).not.toContain('SECRETVALUE');
    expect(() => assertNoReservedJsonKey({ data: { ok: 1 } })).not.toThrow();
  });
});
