/**
 * In-transaction hooks on a change of an owner's root name (#6153; Q4 of that issue, Holger 2026-12-04).
 *
 * A user's handle and an organization's URN are the ROOT of every URN stored under that owner
 * (`<root>:<slug>` on memories, Agents and Apps, and the node URNs that schedules, webhooks and poll bindings keep).
 * When the root changes, those rows must move with it and each old URN must be recorded as an alias, in the SAME
 * transaction as the change (hrn:node:hadronmemory.com:specs:cor:urn:030:01). The rows belong to modules above
 * `auth`, which `auth` may not import, so `auth` declares the two facts here and the modules that own the rows
 * register a handler for them. The composition (`src/composition/hooks.ts`) does the registering.
 *
 * Why a hook and not an event: the cascade can REFUSE the change (a live holder of the new address, or a deleted
 * memory holding questions in the target namespace), and that refusal has to roll the owner's row back. That needs the
 * caller's transaction. The ruling admits a hook for exactly this case and no other.
 *
 * Rules a caller and a handler can rely on:
 * - Handlers run inside the caller's transaction, one after another, in the order they were registered. Registering
 *   a name again replaces its handler and keeps its place.
 * - A handler that throws fails the run with its own error; no later handler runs. The caller's transaction then
 *   rolls back, the owner's own row included.
 * - **With no handler registered the run is refused** ({@link OwnerRootHookUnregisteredError}). A change that ran no
 *   cascade would leave every stored URN under the old root with no alias, which is the defect the alias map exists
 *   to prevent. A deployment or a test that serves one of these doors registers the handlers first.
 */
import type { Prisma } from '../../../../generated/prisma/index.js';

/** A user's handle changed. `oldRoot` is null for a user who had none. A user changes only their own, so no actor. */
export interface UserRootRenamed {
  owner: { kind: 'user'; id: string };
  oldRoot: string | null;
  newRoot: string;
}

/** An organization's URN changed. `actor` is who changed it (a user id or a client id), for the alias rows. */
export interface OrganizationRootRenamed {
  owner: { kind: 'organization'; id: string };
  oldRoot: string;
  newRoot: string;
  actor: string | null;
}

/** An owner's root name changed. */
export type OwnerRootRenamed = UserRootRenamed | OrganizationRootRenamed;

/** Narrows the fact by its owner's kind (TypeScript does not narrow a union by a nested property). */
export function isOrganizationRootRenamed(fact: OwnerRootRenamed): fact is OrganizationRootRenamed {
  return fact.owner.kind === 'organization';
}

/** The source account is being merged into the target: what the source owned under its handle follows the target. */
export interface UsersMerged {
  sourceUserId: string;
  targetUserId: string;
  /** The surviving user's live handle: the new owner root. */
  targetHandle: string;
  /** The source's ORIGINAL handle, captured before the merge released it; null for a source that had none. */
  sourceHandle: string | null;
}

export type OwnerRootHandler<Fact> = (tx: Prisma.TransactionClient, fact: Fact) => Promise<void>;

export type OwnerRootHookName = 'ownerRootRenamed' | 'usersMerged';

/** Raised when a door runs a hook nothing is registered for. The message is fixed and names no owner. */
export class OwnerRootHookUnregisteredError extends Error {
  readonly hook: OwnerRootHookName;
  constructor(hook: OwnerRootHookName) {
    super(
      `No handler is registered for the ${hook} hook, so the change is refused: it would leave stored URNs under ` +
        'the old root with no alias. Register the handlers first (src/composition/hooks.ts).',
    );
    this.name = 'OwnerRootHookUnregisteredError';
    this.hook = hook;
  }
}

const renamedHandlers = new Map<string, OwnerRootHandler<OwnerRootRenamed>>();
const mergedHandlers = new Map<string, OwnerRootHandler<UsersMerged>>();

/** Register (or replace) the handler `name` runs when an owner's root name changes. */
export function registerOwnerRootRenamedHandler(name: string, handler: OwnerRootHandler<OwnerRootRenamed>): void {
  renamedHandlers.set(name, handler);
}

/** Register (or replace) the handler `name` runs when one account is merged into another. */
export function registerUsersMergedHandler(name: string, handler: OwnerRootHandler<UsersMerged>): void {
  mergedHandlers.set(name, handler);
}

/** The registered handler names per hook, in run order: what the boundary report and the tests list. */
export function ownerRootHandlerNames(): Record<OwnerRootHookName, string[]> {
  return { ownerRootRenamed: [...renamedHandlers.keys()], usersMerged: [...mergedHandlers.keys()] };
}

/** Test hook: drop every handler of both hooks. */
export function clearOwnerRootHandlers(): void {
  renamedHandlers.clear();
  mergedHandlers.clear();
}

async function run<Fact>(
  hook: OwnerRootHookName,
  handlers: Map<string, OwnerRootHandler<Fact>>,
  tx: Prisma.TransactionClient,
  fact: Fact,
): Promise<void> {
  if (handlers.size === 0) throw new OwnerRootHookUnregisteredError(hook);
  // A snapshot, so a handler that registers another cannot change this run.
  for (const handler of [...handlers.values()]) await handler(tx, fact);
}

/** Run inside the transaction that changed the owner's root, after the owner's own row is written. */
export function runOwnerRootRenamed(tx: Prisma.TransactionClient, fact: OwnerRootRenamed): Promise<void> {
  return run('ownerRootRenamed', renamedHandlers, tx, fact);
}

/** Run inside the merge transaction, once the target's handle is final and the source's is released. */
export function runUsersMerged(tx: Prisma.TransactionClient, fact: UsersMerged): Promise<void> {
  return run('usersMerged', mergedHandlers, tx, fact);
}
