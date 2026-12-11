/**
 * The kinds of thing a URN can name that `proj` owns, as registered in `core`'s slot `urnKinds` (#6153;
 * `core/needs.ts`, "What a URN can name"): an agent task and an App event.
 *
 * This list states each kind's type word and nothing heavier: each kind's resolver, the arm `resolveUrn`'s switch held
 * for the word, stays in `../api/graphql/schema/resolvers.urnKinds.ts` and is loaded when a URN of the kind is
 * resolved. So the composition (`src/composition/hooks.ts`, after `platform`'s list) and the test setup
 * (`src/composition/test/registerHooks.ts`) register the same list, and registering it loads no resolver graph.
 */
import { urnKindLoadedOnCall } from '../../core/lib/urnKinds.js';
import type { UrnKind } from '../../core/needs.js';

const arms = () => import('../api/graphql/schema/resolvers.urnKinds.js');

/** `proj`'s kinds, each claiming its own type word, in the order of the arms they load. */
export const projUrnKinds: readonly UrnKind[] = [
  urnKindLoadedOnCall('agenttask', async () => (await arms()).agenttaskKind),
  urnKindLoadedOnCall('appevent', async () => (await arms()).appeventKind),
];

/** The filler of `core`'s slot `urnKinds`. */
export function projUrnKindList(): readonly UrnKind[] {
  return projUrnKinds;
}
