/**
 * The typed register of what a module needs from outside itself (#6153, decision D2): its three kinds of slot,
 * who may fill one, the order of several fillers, the refusal while a required slot is empty, and the refusal to
 * read any slot in a process that did not load the composition.
 */
import { describe, expect, it } from 'vitest';
import {
  assertRequiredNeedsFilled, defineNeeds, markNeedsComposed, needsComposed, NeedsNotComposedError, NeedsSlotTakenError,
  NeedsUnfilledError, uncomposeNeedsForTests, unfilledRequiredNeeds,
  type Several,
} from './needs.js';

interface Slots {
  oldName: (id: string) => string | null;
  keyFor: (id: string) => string;
  beforeGone: Several<(id: string) => string[]>;
}

const define = (module: string) =>
  defineNeeds<Slots>(module, {
    oldName: { otherwise: () => null },
    keyFor: { required: true },
    beforeGone: { several: true },
  });

describe('a one-provider slot with a stated default', () => {
  it('answers the default while it is empty and the provider once it is filled', () => {
    const needs = define('t-optional');
    expect(needs.use('oldName')('a')).toBeNull();
    needs.provide('oldName', 'upper', (id) => `was-${id}`);
    expect(needs.use('oldName')('a')).toBe('was-a');
  });

  it('refuses a second module, and lets the same module replace its own function', () => {
    const needs = define('t-taken');
    needs.provide('oldName', 'upper', () => 'first');
    expect(() => needs.provide('oldName', 'other', () => 'second')).toThrow(NeedsSlotTakenError);
    expect(needs.use('oldName')('a')).toBe('first');
    needs.provide('oldName', 'upper', () => 'replaced');
    expect(needs.use('oldName')('a')).toBe('replaced');
    expect(needs.providers().oldName).toEqual(['upper']);
  });
});

describe('a required slot', () => {
  it('is listed as unfilled, refuses its use and the start, and is quiet once it is filled', () => {
    const needs = define('t-required');
    expect(needs.unfilled()).toEqual(['t-required.keyFor']);
    expect(unfilledRequiredNeeds()).toContain('t-required.keyFor');
    expect(() => needs.use('keyFor')).toThrow(NeedsUnfilledError);
    let refusal: unknown;
    try { assertRequiredNeedsFilled(); } catch (e) { refusal = e; }
    expect(refusal).toBeInstanceOf(NeedsUnfilledError);
    expect((refusal as NeedsUnfilledError).slots).toContain('t-required.keyFor');

    needs.provide('keyFor', 'upper', (id) => `k-${id}`);
    expect(needs.unfilled()).toEqual([]);
    expect(unfilledRequiredNeeds()).not.toContain('t-required.keyFor');
    expect(needs.use('keyFor')('a')).toBe('k-a');
  });
});

describe('a slot several modules fill', () => {
  it('answers none while it is empty, and its fillers in the order they were provided', () => {
    const needs = define('t-several');
    expect(needs.each('beforeGone')).toEqual([]);
    needs.provide('beforeGone', 'first', () => ['1']);
    needs.provide('beforeGone', 'second', () => ['2']);
    expect(needs.each('beforeGone').map((filler) => filler('x'))).toEqual([['1'], ['2']]);
    expect(needs.providers().beforeGone).toEqual(['first', 'second']);
  });

  it('a name provided again replaces its function and keeps its place', () => {
    const needs = define('t-replace');
    needs.provide('beforeGone', 'first', () => ['1']);
    needs.provide('beforeGone', 'second', () => ['2']);
    needs.provide('beforeGone', 'first', () => ['1b']);
    expect(needs.each('beforeGone').map((filler) => filler('x'))).toEqual([['1b'], ['2']]);
    expect(needs.providers().beforeGone).toEqual(['first', 'second']);
  });

  it('answers a snapshot: a filler that provides another does not change a run that has begun', () => {
    const needs = define('t-snapshot');
    needs.provide('beforeGone', 'first', () => {
      needs.provide('beforeGone', 'late', () => ['late']);
      return ['1'];
    });
    const run = needs.each('beforeGone');
    expect(run.map((filler) => filler('x'))).toEqual([['1']]);
    expect(needs.providers().beforeGone).toEqual(['first', 'late']);
  });
});

describe('reading a slot the wrong way, or one that is not declared', () => {
  it('refuses, naming the slot', () => {
    const needs = define('t-wrong');
    const loose = needs as unknown as {
      use(slot: string): unknown; each(slot: string): unknown; provide(slot: string, provider: string, fn: unknown): void;
    };
    expect(() => loose.use('beforeGone')).toThrow(/t-wrong\.beforeGone has several providers/);
    expect(() => loose.each('oldName')).toThrow(/t-wrong\.oldName has one provider/);
    expect(() => loose.provide('nothing', 'upper', () => null)).toThrow(/declares no slot named nothing/);
  });
});

describe('the test hook', () => {
  it('empties every slot and puts the providers back in their order', () => {
    const needs = define('t-clear');
    needs.provide('oldName', 'upper', () => 'kept');
    needs.provide('beforeGone', 'first', () => ['1']);
    needs.provide('beforeGone', 'second', () => ['2']);
    const restore = needs.clearForTests();
    expect(needs.use('oldName')('a')).toBeNull();
    expect(needs.each('beforeGone')).toEqual([]);
    needs.provide('beforeGone', 'during', () => ['d']);
    restore();
    expect(needs.use('oldName')('a')).toBe('kept');
    expect(needs.providers().beforeGone).toEqual(['first', 'second']);
  });
});

describe('a process that did not load the composition', () => {
  const caught = (fn: () => unknown): unknown => {
    try { fn(); } catch (e) { return e; }
    return undefined;
  };

  it('the test setup stands in for the composition, so a test reads slots', () => {
    expect(needsComposed()).toBe(true);
  });

  it('refuses to read a slot, filled or not, naming the slot and the remedy; filling and listing still work', () => {
    const needs = define('t-uncomposed');
    needs.provide('oldName', 'upper', () => 'kept');
    needs.provide('beforeGone', 'first', () => ['1']);
    const undo = uncomposeNeedsForTests();
    try {
      expect(needsComposed()).toBe(false);
      // A filled slot, an empty slot with a default, an empty required slot and a slot with several fillers.
      for (const read of [() => needs.use('oldName'), () => define('t-uncomposed-empty').use('oldName'), () => needs.use('keyFor'), () => needs.each('beforeGone')]) {
        expect(caught(read)).toBeInstanceOf(NeedsNotComposedError);
      }
      const refusal = caught(() => needs.use('oldName')) as NeedsNotComposedError;
      expect(refusal.slot).toBe('t-uncomposed.oldName');
      expect(refusal.message).toContain('t-uncomposed.oldName');
      expect(refusal.message).toContain('src/composition/hooks.js');
      expect((caught(() => needs.each('beforeGone')) as NeedsNotComposedError).slot).toBe('t-uncomposed.beforeGone');
      // The composition fills the registers before it says so, and the start's check lists them.
      needs.provide('beforeGone', 'second', () => ['2']);
      expect(needs.providers().beforeGone).toEqual(['first', 'second']);
      expect(needs.unfilled()).toEqual(['t-uncomposed.keyFor']);
      // Reading a slot the wrong way keeps its own message.
      expect(() => needs.each('oldName' as never)).toThrow(/read it with use\(\)/);
    } finally {
      undo();
    }
    expect(needsComposed()).toBe(true);
    expect(needs.use('oldName')('a')).toBe('kept');
    expect(needs.each('beforeGone').map((fn) => fn('a'))).toEqual([['1'], ['2']]);
  });

  it('reads slots from the moment the composition says it has filled them', () => {
    const needs = define('t-marked');
    const undo = uncomposeNeedsForTests();
    try {
      expect(caught(() => needs.use('oldName'))).toBeInstanceOf(NeedsNotComposedError);
      markNeedsComposed();
      expect(needsComposed()).toBe(true);
      expect(needs.use('oldName')('a')).toBeNull();
    } finally {
      undo();
    }
  });
});
