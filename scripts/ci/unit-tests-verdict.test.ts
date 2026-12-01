import { describe, expect, it } from 'vitest';
import { passes } from './unit-tests-verdict.mjs';

describe('required test verdict (#5787)', () => {
  it.each([
    ['full', 'success', 'success', 'skipped', 'success'],
    ['related', 'success', 'skipped', 'success', 'success'],
    ['none', 'success', 'skipped', 'skipped', 'success'],
  ])('accepts the complete %s path', (...args) => expect(passes(...args)).toBe(true));
  it.each([
    ['', 'failure', 'skipped', 'skipped', 'success'],
    ['full', 'success', 'skipped', 'skipped', 'success'],
    ['full', 'success', 'failure', 'success', 'success'],
    ['related', 'success', 'skipped', 'failure', 'success'],
    ['related', 'success', 'skipped', 'cancelled', 'success'],
    ['none', 'success', 'skipped', 'skipped', 'failure'],
    ['full', 'cancelled', 'success', 'skipped', 'success'],
  ])('rejects incomplete or failed path %s', (...args) => expect(passes(...args)).toBe(false));
});
