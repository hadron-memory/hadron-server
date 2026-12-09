/**
 * What the database client needs from the modules above `shared` (#6153; Holger, 2026-12-09, turn 149 of the design
 * discussion `hadron-concept/design-discussions/hadron-platform/2026-12-05-backend-module-surface`).
 *
 * `client.ts` is the one database client of the process, and every write of every module passes through it. Two
 * things it does there belong to a module: it stamps who edited a node, for which it must know which fields make an
 * authored edit, and it turns the database's refusal of a write that names a worker which no longer exists into the
 * refusal a caller is shown. `shared` imports no module, so each is a slot of this register (`shared/lib/needs.ts`)
 * and the composition fills it (`src/composition/hooks.ts`; for tests `src/composition/test/registerHooks.ts`).
 *
 * | Slot | What the client asks | Filled by |
 * |---|---|---|
 * | `authoredNodeFields` | Which node fields, when a write sets one, make it an authored edit (#1610)? | `core` (`lib/nodeTrackedFields.ts`) |
 * | `refusalOfDatabaseError` | Is this database error a refusal a caller must be shown as such? The filler answers the refusal, or null to let the error pass as it is. | `platform` (the worker-reference fence, #1162) |
 *
 * **Both are required, and the client asks for both before it runs a statement.** A composition that leaves one
 * empty does not start. A process that did not load the composition is refused at its first statement
 * (`NeedsNotComposedError`), whatever the statement is: the alternative, a client that works until the day it writes
 * a node or meets that one error, would stamp no editor or hide the refusal with nothing to show it. A script or a
 * hand-run job therefore imports `src/composition/hooks.js` before it uses the client; `pnpm modules:slots` names one
 * that does not.
 *
 * What a filler can rely on: `authoredNodeFields` is called on every node update and must answer at once, from
 * memory; `refusalOfDatabaseError` is called with whatever a statement threw and must not throw itself.
 */
import { defineNeeds } from '../../lib/needs.js';

export interface DbClientNeeds {
  /** The node fields whose write makes an authored edit, which stamps the editor. */
  authoredNodeFields: () => ReadonlySet<string>;
  /** The refusal a caller is shown for this database error, or null when the error is not one of the filler's. */
  refusalOfDatabaseError: (error: unknown) => Error | null;
}

export const dbClientNeeds = defineNeeds<DbClientNeeds>('shared/db', {
  authoredNodeFields: { required: true },
  refusalOfDatabaseError: { required: true },
});
