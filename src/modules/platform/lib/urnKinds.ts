/**
 * The kinds of thing a URN can name that `platform` owns, as registered in `core`'s slot `urnKinds` (#6153;
 * `core/needs.ts`, "What a URN can name"): an Agent, an entry of an Agent's event code register, an App, a run of an
 * App (the one kind that accepts a `#data` fragment), an App key, a worker, a grant, an AI service config.
 *
 * This list states each kind's type word and `#data` acceptance and nothing heavier: each kind's resolver, the arm
 * `resolveUrn`'s switch held for the word, stays in `../api/graphql/schema/resolvers.urnKinds.ts` and is loaded when a
 * URN of the kind is resolved. So the composition (`src/composition/hooks.ts`) and the test setup
 * (`src/composition/test/registerHooks.ts`) register the same list, and registering it loads no resolver graph.
 */
import { urnKindLoadedOnCall } from '../../core/lib/urnKinds.js';
import type { UrnKind } from '../../core/needs.js';

const arms = () => import('../api/graphql/schema/resolvers.urnKinds.js');

/** `platform`'s kinds, each claiming its own type word, in the order of the arms they load. */
export const platformUrnKinds: readonly UrnKind[] = [
  urnKindLoadedOnCall('agent', async () => (await arms()).agentKind),
  urnKindLoadedOnCall('eventcode', async () => (await arms()).eventcodeKind),
  urnKindLoadedOnCall('app', async () => (await arms()).appKind),
  urnKindLoadedOnCall('apprun', async () => (await arms()).apprunKind, { acceptsDataFragment: true }),
  urnKindLoadedOnCall('appkey', async () => (await arms()).appkeyKind),
  urnKindLoadedOnCall('worker', async () => (await arms()).workerKind),
  urnKindLoadedOnCall('grant', async () => (await arms()).grantKind),
  urnKindLoadedOnCall('aiconf', async () => (await arms()).aiconfKind),
];

/** The filler of `core`'s slot `urnKinds`. */
export function platformUrnKindList(): readonly UrnKind[] {
  return platformUrnKinds;
}
