/**
 * What `auth` needs from the modules above it (#6153; decision D2 of the design discussion
 * `hadron-concept/design-discussions/hadron-platform/2026-12-05-backend-module-surface`).
 *
 * `auth` is at the bottom of the memory layer and imports no module above it. Where it has to ask one, it declares
 * the question here as a slot, and the composition (`src/composition/hooks.ts`) fills the slot. Both slots are
 * optional: a deployment without the module that fills one gets the stated default. A process that reads a slot
 * without having loaded the composition gets no default; it is refused (`NeedsNotComposedError`).
 *
 * | Slot | What `auth` asks | Filled by | When nothing fills it |
 * |---|---|---|---|
 * | `refuseReservedHandle` | May a user take this handle, or does a module above reserve it? The filler throws its own refusal. | `platform` (the team tag prefix) | No handle is reserved. |
 * | `organizationsOnceNamed` | Which organizations did this URN name before a rename? (P4 of the discussion, turn 077) | `core` (the alias map, `urn_aliases`) | No organization has an old name. |
 */
import type { PrismaClient } from '../../generated/prisma/index.js';
import { defineNeeds } from '../../shared/lib/needs.js';

export interface AuthNeeds {
  /**
   * Called with a handle already trimmed and lowercased, before `auth`'s own checks of it. Not in a transaction.
   * A filler that reserves the handle throws the refusal the caller should see; otherwise it returns.
   */
  refuseReservedHandle: (handle: string) => void;
  /**
   * The organizations `lookupUrn` (normalized for lookup) used to name. `findLive` receives candidate ids and applies
   * the caller's own liveness filter, so the filler never decides what the caller may see. Runs on the client it is
   * given, which may be the caller's transaction. Answers enough rows to tell one match from several.
   */
  organizationsOnceNamed: <T extends { id: string }>(
    db: Pick<PrismaClient, 'urnAlias'>,
    lookupUrn: string,
    findLive: (ids: string[]) => Promise<T[]>,
  ) => Promise<T[]>;
}

export const authNeeds = defineNeeds<AuthNeeds>('auth', {
  refuseReservedHandle: { otherwise: () => {} },
  organizationsOnceNamed: { otherwise: async () => [] },
});
