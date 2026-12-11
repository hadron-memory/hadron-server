/**
 * The kinds of thing a URN can name, as `resolveUrn` asks for them (#6153; `core/needs.ts`, "What a URN can name").
 *
 * `core` resolves the kinds it owns itself in `resolveUrn`'s own arms ({@link CORE_URN_TYPE_WORDS}). A kind a module
 * above owns is registered in `core`'s slot `urnKinds`, and `resolveUrn` reads it here by its type word. A word no kind
 * claims answers undefined, and `resolveUrn` then answers null, as it always has for a word it does not know.
 */
import type { V2UrnType } from '../../../shared/lib/urn.js';
import { coreNeeds, type UrnKind } from '../needs.js';

/** The type words `resolveUrn` resolves in `core`'s own arms. No module above may claim one. */
export const CORE_URN_TYPE_WORDS: readonly string[] = ['mem', 'memory', 'node', 'org', 'user', 'noderev'];

/** Raised when two kinds claim one type word, or a kind claims a word `core` resolves itself. Names the word and both claimants. */
export class UrnKindTakenError extends Error {
  readonly typeWord: string;
  constructor(typeWord: string, holder: string, claimant: string) {
    super(
      `The URN type word "${typeWord}" is claimed by "${holder}", so "${claimant}" is refused. A type word names one ` +
        "kind of thing; which kind answers is never decided by load order (core's slot urnKinds, src/modules/core/needs.ts).",
    );
    this.name = 'UrnKindTakenError';
    this.typeWord = typeWord;
  }
}

/** Every kind the modules above registered, by type word. Throws {@link UrnKindTakenError} for a word claimed twice. */
export function urnKindsByWord(): ReadonlyMap<string, UrnKind> {
  const fillers = coreNeeds.each('urnKinds');
  const modules = coreNeeds.providers().urnKinds;
  const holders = new Map<string, string>(CORE_URN_TYPE_WORDS.map((word) => [word, 'core']));
  const kinds = new Map<string, UrnKind>();
  fillers.forEach((filler, i) => {
    for (const kind of filler()) {
      const holder = holders.get(kind.typeWord);
      if (holder !== undefined) throw new UrnKindTakenError(kind.typeWord, holder, modules[i]!);
      holders.set(kind.typeWord, modules[i]!);
      kinds.set(kind.typeWord, kind);
    }
  });
  return kinds;
}

/** The kind registered under `typeWord`, or undefined when no kind claims it (the URN then names nothing). */
export function urnKindFor(typeWord: string): UrnKind | undefined {
  return urnKindsByWord().get(typeWord);
}

/**
 * A kind whose type word and `#data` acceptance are stated here and whose resolver is loaded on the call. The modules
 * above register their kinds this way (`platform/lib/urnKinds.ts`, `proj/lib/urnKinds.ts`), so registering them, and
 * the start-time duplicate check, load no resolver graph: only a URN of the kind loads its arm. A failed load is the
 * call's rejection, and so is a loaded kind that claims another word (the list pointing at the wrong arm).
 */
export function urnKindLoadedOnCall(
  typeWord: V2UrnType,
  load: () => Promise<UrnKind>,
  options: { readonly acceptsDataFragment?: true } = {},
): UrnKind {
  return {
    typeWord,
    ...options,
    async resolveForCaller(ctx, named) {
      const kind = await load();
      if (kind.typeWord !== typeWord) {
        throw new Error(`The URN kind registered for "${typeWord}" loaded the resolver of "${kind.typeWord}".`);
      }
      return kind.resolveForCaller(ctx, named);
    },
  };
}
