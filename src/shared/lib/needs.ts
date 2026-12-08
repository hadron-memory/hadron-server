/**
 * A module's typed register of what it needs from outside itself (#6153; decision D2 of the design discussion
 * `hadron-concept/design-discussions/hadron-platform/2026-12-05-backend-module-surface`, Holger, turn 029).
 *
 * A module calls a module BELOW it with an ordinary import. What it needs from a module ABOVE it, or from one a
 * deployment can leave out, it declares here as a slot, and the composition (`src/composition/hooks.ts`) fills the
 * slot with a function of exactly the slot's type. The lower module never imports the upper one.
 *
 * A slot is one of three kinds, stated where the register is defined:
 *
 * | Declared as | Providers | When it is empty |
 * |---|---|---|
 * | `{ otherwise: fn }` | one | `use` answers `fn`, the stated default |
 * | `{ required: true }` | one | the server refuses to start ({@link assertRequiredNeedsFilled}); `use` throws |
 * | `{ several: true }` | any number, run in the order they were provided | `each` answers none |
 *
 * In the slot map a one-provider slot is written as its function type and a several-provider slot as
 * {@link Several} of it, so the compiler knows which of `use` and `each` a slot has.
 *
 * Rules a module and a provider can rely on:
 * - `provide` accepts only a function of the slot's type, under the name of the module that provides it.
 * - Providing a name again replaces that provider's function and keeps its place in the order. A one-provider slot
 *   refuses a second name ({@link NeedsSlotTakenError}): which module answers is never decided by load order.
 * - `each` answers a snapshot, so a provider that provides another cannot change a run that has begun.
 * - A slot that runs inside the caller's database transaction takes that transaction as its first argument. The
 *   register knows nothing of transactions; the slot's type says it.
 * - **A slot is read only in a process that loaded the composition.** The composition says so once it has filled the
 *   registers ({@link markNeedsComposed}); `use` and `each` throw {@link NeedsNotComposedError} before that. An empty
 *   optional slot therefore means one thing, "this deployment has no module that fills it", and never "this script
 *   forgot the composition": a default answered silently in such a process would drop a check or a lookup with
 *   nothing to show it. The server loads the composition at its start and the test setup stands in for it
 *   (`src/composition/test/registerHooks.ts`); a script or a hand-run job that reaches a slot imports
 *   `src/composition/hooks.js` itself.
 *
 * `shared` holds this because it belongs to no module. It imports nothing.
 */

/** A function a slot can hold. */
type SlotFn = (...args: never[]) => unknown;

/** Marks a slot that several modules fill, in order. `F` is the type of each filler. */
export interface Several<F extends SlotFn> {
  readonly several: F;
}

/** The function type of a slot, whichever kind it is. */
export type SlotFunction<S> = S extends Several<infer F> ? F : S;

type SeveralSlots<Slots> = { [K in keyof Slots]: Slots[K] extends Several<SlotFn> ? K : never }[keyof Slots];
type OneSlots<Slots> = Exclude<keyof Slots, SeveralSlots<Slots>>;

/** How each slot of `Slots` is declared: its kind and, for an optional one, its default. */
export type NeedsDeclaration<Slots> = {
  [K in keyof Slots]: Slots[K] extends Several<SlotFn>
    ? { several: true }
    : { otherwise: Slots[K] } | { required: true };
};

/** Raised when a second module provides a one-provider slot. */
export class NeedsSlotTakenError extends Error {
  constructor(module: string, slot: string, holder: string, provider: string) {
    super(
      `The slot ${module}.${slot} has one provider and "${holder}" already fills it, so "${provider}" is refused. ` +
        'Declare the slot as several if more than one module may fill it.',
    );
    this.name = 'NeedsSlotTakenError';
  }
}

/** Raised when a required slot is used, or the server starts, while it is empty. Names the slots, never a value. */
export class NeedsUnfilledError extends Error {
  readonly slots: readonly string[];
  constructor(slots: readonly string[]) {
    super(
      `No module provides ${slots.join(', ')}, which ${slots.length === 1 ? 'is' : 'are'} required. ` +
        'The composition fills every required slot before the server starts (src/composition/hooks.ts).',
    );
    this.name = 'NeedsUnfilledError';
    this.slots = slots;
  }
}

/** Raised when a slot is read in a process that never loaded the composition. Names the slot and the remedy. */
export class NeedsNotComposedError extends Error {
  readonly slot: string;
  constructor(slot: string) {
    super(
      `The slot ${slot} was read in a process that did not load the composition, so nothing had the chance to fill ` +
        "it. Import src/composition/hooks.js at the process's entry point (the server and the test setup do).",
    );
    this.name = 'NeedsNotComposedError';
    this.slot = slot;
  }
}

let composed = false;

/** The composition calls this once it has filled the registers. From then on slots may be read. */
export function markNeedsComposed(): void {
  composed = true;
}

/** Whether the composition has filled the registers in this process. */
export function needsComposed(): boolean {
  return composed;
}

/** Test hook: read slots as a process that never loaded the composition does. Returns a function that undoes it. */
export function uncomposeNeedsForTests(): () => void {
  const was = composed;
  composed = false;
  return () => { composed = was; };
}

/** A module's register. Built by {@link defineNeeds}. */
export interface Needs<Slots> {
  /** The module that declares the slots. */
  readonly module: string;
  /** Fill `slot` as `provider` (a module's name). Replaces that provider's earlier function and keeps its place. */
  provide<K extends keyof Slots & string>(slot: K, provider: string, fn: SlotFunction<Slots[K]>): void;
  /** The provider of a one-provider slot, or its stated default. Throws for a required slot that is empty. */
  use<K extends OneSlots<Slots> & string>(slot: K): Slots[K];
  /** The fillers of a several-provider slot, in the order they were provided. A snapshot. */
  each<K extends SeveralSlots<Slots> & string>(slot: K): ReadonlyArray<SlotFunction<Slots[K]>>;
  /** The provider names of every slot, in run order: what the boundary report and the tests list. */
  providers(): Record<keyof Slots & string, string[]>;
  /** The required slots nothing provides, as `module.slot`. */
  unfilled(): string[];
  /** Test hook: empty every slot. Returns a function that puts the providers back as they were. */
  clearForTests(): () => void;
}

const registers: Array<Needs<unknown>> = [];

/**
 * Declare the register of `module`. `Slots` maps each slot's name to its function type ({@link Several} of it for a
 * slot several modules fill); `declaration` states each slot's kind.
 */
export function defineNeeds<Slots>(module: string, declaration: NeedsDeclaration<Slots>): Needs<Slots> {
  type Name = keyof Slots & string;
  const kinds = declaration as Record<string, { several?: true; required?: true; otherwise?: SlotFn }>;
  const filled = new Map<string, Map<string, SlotFn>>();
  for (const slot of Object.keys(kinds)) filled.set(slot, new Map());

  const providersOf = (slot: string): Map<string, SlotFn> => {
    const providers = filled.get(slot);
    if (!providers) throw new Error(`${module} declares no slot named ${slot}.`);
    return providers;
  };

  const needs: Needs<Slots> = {
    module,
    provide(slot, provider, fn) {
      const providers = providersOf(slot);
      if (!kinds[slot].several && providers.size > 0 && !providers.has(provider)) {
        throw new NeedsSlotTakenError(module, slot, [...providers.keys()][0], provider);
      }
      providers.set(provider, fn as SlotFn);
    },
    use(slot) {
      const kind = kinds[slot];
      if (kind?.several) throw new Error(`The slot ${module}.${slot} has several providers; read it with each().`);
      if (!composed) throw new NeedsNotComposedError(`${module}.${slot}`);
      const [fn] = providersOf(slot).values();
      if (fn) return fn as Slots[typeof slot];
      if (kind.otherwise) return kind.otherwise as Slots[typeof slot];
      throw new NeedsUnfilledError([`${module}.${slot}`]);
    },
    each(slot) {
      if (!kinds[slot]?.several) throw new Error(`The slot ${module}.${slot} has one provider; read it with use().`);
      if (!composed) throw new NeedsNotComposedError(`${module}.${slot}`);
      return [...providersOf(slot).values()] as Array<SlotFunction<Slots[typeof slot]>>;
    },
    providers() {
      const names = {} as Record<Name, string[]>;
      for (const [slot, providers] of filled) names[slot as Name] = [...providers.keys()];
      return names;
    },
    unfilled() {
      return [...filled]
        .filter(([slot, providers]) => kinds[slot].required && providers.size === 0)
        .map(([slot]) => `${module}.${slot}`);
    },
    clearForTests() {
      const saved = [...filled].map(([slot, providers]) => [slot, [...providers]] as const);
      for (const providers of filled.values()) providers.clear();
      return () => {
        for (const [slot, providers] of saved) filled.set(slot, new Map(providers));
      };
    },
  };
  registers.push(needs as Needs<unknown>);
  return needs;
}

/** Every required slot of every register that nothing provides, as `module.slot`. */
export function unfilledRequiredNeeds(): string[] {
  return registers.flatMap((needs) => needs.unfilled());
}

/** Refuse to go on while a required slot is empty. The composition calls it once, before the server serves. */
export function assertRequiredNeedsFilled(): void {
  const unfilled = unfilledRequiredNeeds();
  if (unfilled.length > 0) throw new NeedsUnfilledError(unfilled);
}
