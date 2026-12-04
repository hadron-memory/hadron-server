/**
 * #5749 (cor:dmo:080:02; Holger's ruling QAP A, 2026-12-02): `usageActionArgs` stores an object or array argument as
 * compact JSON, cut at USAGE_ACTION_ARG_JSON_MAX code units with a visible marker. A string, number, boolean, null or
 * absent argument records as before. Plain strings are NOT bounded here (QBN, the string cut, is open). Pure formatter
 * pins, no database; the doors are pinned in templateArgs.usageActionArgs5749.doors.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { USAGE_ACTION_ARG_JSON_MAX, usageActionArgs } from './templateArgs.js';

const MARK = '…[cut]';

describe('#5749 usageActionArgs: object and array arguments are recorded as compact JSON', () => {
  it('1. an object records its JSON, not [object Object]', () => {
    expect(usageActionArgs({ a: { a: { b: 1 } } })).toEqual({ a: '{"a":{"b":1}}' });
  });

  it('2. an array of objects records its compact JSON, nested values kept', () => {
    expect(usageActionArgs({ l: [{ x: 1 }, { y: [2] }] })).toEqual({ l: '[{"x":1},{"y":[2]}]' });
  });

  it('3. an object with its own toString key records its JSON and does not throw', () => {
    expect(usageActionArgs({ o: { toString: 'x', n: 1 } })).toEqual({ o: '{"toString":"x","n":1}' });
  });

  it('4. a JSON form over the bound is cut with the marker; one exactly at the bound is not', () => {
    const exact = { s: 'x'.repeat(USAGE_ACTION_ARG_JSON_MAX - '{"s":""}'.length) };
    const exactJson = JSON.stringify(exact);
    expect(exactJson.length).toBe(USAGE_ACTION_ARG_JSON_MAX);
    expect(usageActionArgs({ o: exact })).toEqual({ o: exactJson });
    const over = { s: 'x'.repeat(USAGE_ACTION_ARG_JSON_MAX) };
    expect(usageActionArgs({ o: over })).toEqual({ o: JSON.stringify(over).slice(0, USAGE_ACTION_ARG_JSON_MAX) + MARK });
    expect(USAGE_ACTION_ARG_JSON_MAX).toBe(1000);
  });

  it('keeps recording a scalar, null and absent value as before, and passes no args through', () => {
    expect(usageActionArgs({ s: 'str', n: 3, b: false, nil: null, u: undefined })).toEqual({ s: 'str', n: '3', b: 'false', nil: '', u: '' });
    expect(usageActionArgs(undefined)).toBeUndefined();
  });

  it('a cut never splits a surrogate pair: an emoji across the cutoff is dropped whole, the result is well-formed', () => {
    const value = { s: 'x'.repeat(USAGE_ACTION_ARG_JSON_MAX - '{"s":"'.length - 1) + '😀tail' };
    const json = JSON.stringify(value);
    expect(json.charCodeAt(USAGE_ACTION_ARG_JSON_MAX - 1)).toBeGreaterThanOrEqual(0xd800); // the high half sits last before the cut
    const out = usageActionArgs({ o: value })!.o!;
    expect(out).toBe(json.slice(0, USAGE_ACTION_ARG_JSON_MAX - 1) + MARK);
    expect(out).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/); // no lone high surrogate
  });

  it('a value with no JSON form records the placeholder and does not throw', () => {
    expect(usageActionArgs({ o: { toJSON: () => { throw new Error('x'); } } })).toEqual({ o: '[object Object]' });
    expect(usageActionArgs({ o: { toJSON: () => undefined } })).toEqual({ o: '[object Object]' });
  });
});
