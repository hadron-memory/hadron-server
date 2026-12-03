import { describe, expect, it } from 'vitest';
import { HostOperationArgsError, validateHostOperation } from './types.js';

// #5785: inherited Object.prototype names are never valid worker.start arguments, even when their value is absent.
const valid = { workerId: 'worker-1', worktree: 'repo/tree', family: 'codex' };

describe('#5785 worker.start argument keys', () => {
  it.each([
    ['constructor', 'valid-token'],
    ['hasOwnProperty', 'valid-token'],
    ['valueOf', 'valid-token'],
    ['toString', null],
    ['toString', undefined],
  ] as const)('refuses own %s with value %s', (key, value) => {
    const args = { ...valid, [key]: value };
    expect(Object.hasOwn(args, key)).toBe(true);
    let error: unknown;
    try {
      validateHostOperation('worker.start', args);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(HostOperationArgsError);
    expect(error).toMatchObject({ code: 'BAD_HOST_OPERATION_ARGS' });
  });

  it.each([
    ['without taskId', valid],
    ['with taskId', { ...valid, taskId: 'task-1' }],
  ] as const)('accepts a valid payload %s and retains its own keys and values', (_label, args) => {
    const result = validateHostOperation('worker.start', args);
    expect(result.type).toBe('worker.start');
    expect(Object.keys(result.args).sort()).toEqual(Object.keys(args).sort());
    for (const [key, value] of Object.entries(args)) {
      expect(Object.hasOwn(result.args, key)).toBe(true);
      expect(result.args[key]).toBe(value);
    }
  });
});
