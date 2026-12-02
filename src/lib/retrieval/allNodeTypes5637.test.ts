/**
 * #5637 — `checkAllNodeTypesFilter`: the one validator for `NodeFilter.allNodeTypes` (cor:api:090:02).
 * true is on; false, null and omitted are off; true together with `nodeType` (an empty string counts as set) or
 * `nodeTypes` (an empty list counts as set) is refused, naming the fields and echoing no value.
 */
import { describe, expect, it } from 'vitest';
import { checkAllNodeTypesFilter, NodeTypesFilterError } from './nodeTypeList.js';

describe('checkAllNodeTypesFilter (#5637)', () => {
  it('only true is on; false, null, omitted and a missing filter are off', () => {
    expect(checkAllNodeTypesFilter({ allNodeTypes: true }, 'x')).toBe(true);
    for (const filter of [{ allNodeTypes: false }, { allNodeTypes: null }, {}, null, undefined]) {
      expect(checkAllNodeTypesFilter(filter, 'x')).toBe(false);
    }
  });

  it('off never refuses, whatever else names types', () => {
    expect(checkAllNodeTypesFilter({ allNodeTypes: false, nodeType: 'task', nodeTypes: ['a'] }, 'x')).toBe(false);
    expect(checkAllNodeTypesFilter({ nodeType: '', nodeTypes: [] }, 'x')).toBe(false);
  });

  it('explicit nulls beside true are not naming', () => {
    expect(checkAllNodeTypesFilter({ allNodeTypes: true, nodeType: null, nodeTypes: null }, 'x')).toBe(true);
  });

  it.each([
    { nodeType: 'secret-type-xyz' },
    { nodeType: '' },
    { nodeTypes: ['secret-type-xyz'] },
    { nodeTypes: [] },
  ])('true with %j is refused: fields named, no value echoed', (named) => {
    let err: unknown;
    try { checkAllNodeTypesFilter({ allNodeTypes: true, ...named }, 'findNodes'); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(NodeTypesFilterError);
    const message = (err as Error).message;
    expect(message).toContain('allNodeTypes');
    expect(message).toContain('nodeType');
    expect(message).toContain('nodeTypes');
    expect(message).not.toContain('secret-type-xyz');
    expect(message).toContain('findNodes');
  });
});
