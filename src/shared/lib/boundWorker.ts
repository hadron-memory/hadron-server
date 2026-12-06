/**
 * #6153: the worker the request's published actor is bound to. It reads only `shared`'s request actor, and `auth`,
 * `core` and `platform` all ask it, so it lives beside that record. Moved verbatim from `platform/lib/bootPrompt.ts`.
 */
import { currentActor } from './requestActor.js';

/**
 * The worker session behind this request, from the request's published actor. A Git sync runs as the system
 * (#1610: its revisions name `system:github-sync`), so nothing inside one is bound to a worker: until #5453 the
 * requester was carried into the sync for guard B alone, and went with it.
 */
export function boundWorkerId(): string | null {
  return currentActor().workerId ?? null;
}
