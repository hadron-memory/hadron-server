import { composeWorkerUrnV2 } from '../urn.js';

/**
 * Compose the canonical `hrn:worker:<root>:<app-slug>:<worker-slug>` URN from
 * the App's URN (the stored bare `<root>:<slug>` form) and the worker's slug.
 * Throws if the app URN isn't a simple `<root>:<slug>` pair — worker's arity is
 * fixed by design, exactly like apprun's.
 */
export function composeWorkerUrn(appUrn: string, workerSlug: string): string {
  const firstColon = appUrn.indexOf(':');
  if (firstColon === -1) throw new Error(`Malformed app URN (no root:slug): ${appUrn}`);
  const root = appUrn.slice(0, firstColon);
  const slug = appUrn.slice(firstColon + 1);
  return composeWorkerUrnV2(root, slug, workerSlug);
}
