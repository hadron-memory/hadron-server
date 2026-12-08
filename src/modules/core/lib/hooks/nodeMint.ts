/**
 * The in-transaction hook of a mint: what the modules above `core` check before nodes are minted (#6153).
 *
 * Minting is `core`'s (Holger, 2026-12-06: "let's make minting a feature of the core. Currently only used by specs").
 * `core` holds the operation: who may mint, the fence, the scope, the approval and tamper checks, "a minted node may
 * not cite an unminted one", and the stamp. What a CORPUS is belongs to `specs`, which `core` may not import: its
 * reference scan, its lint and its open questions. `specs` registers them here; the composition
 * (`src/composition/hooks.ts`) does the registering.
 *
 * Why a hook: a handler can REFUSE the mint (an encrypted memory cannot be scanned) and the caller reads its result
 * back (the findings that block, in the report). Both need the caller's transaction and its fence.
 *
 * A handler runs in two steps, because the operation did when it was one function:
 * 1. `begin(ctx, memoryId)`, right after the fence and the re-authorization, before any node is read. It may throw.
 * 2. the function it returns, called once with the nodes the mint read, after `core`'s own placeholder findings and
 *    before its approval findings, so a report lists its findings in the order it always did.
 *
 * Rules a caller and a handler can rely on:
 * - Handlers run inside the mint's transaction, under its fence, one after another in the order they were
 *   registered. Registering a name again replaces its handler and keeps its place.
 * - A handler that throws fails the mint with its own error; no later handler runs.
 * - A handler takes no lock of its own on the memory row or on a node row: the fence already holds them all.
 * - **With no handler registered the mint runs with `core`'s checks alone.** That is a server without `specs`.
 */
import type { Prisma } from '../../../../generated/prisma/index.js';
import type { Context } from '../../api/graphql/schema/resolvers.helpers.js';

export type MintFindingKind =
  | 'PLACEHOLDER' | 'UNRESOLVED_REFERENCE' | 'LINT' | 'STALE_ABSTRACT' | 'NOT_APPROVED' | 'TAMPERED' | 'CITES_UNMINTED';

export type MintFinding = {
  kind: MintFindingKind;
  loc: string;
  rule: string | null;
  message: string;
  targetLoc: string | null;
};

/** The open questions a report groups by who decides them. */
export type MintOpenQuestions = Array<{ decider: string | null; questions: Array<{ loc: string; question: string }> }>;

/** The columns the mint reads of every live node of the memory; a handler sees exactly these. */
export const MINT_NODE_SELECT = {
  id: true, loc: true, nodeType: true, tags: true, role: true, isPlaceholder: true, revSeq: true,
  name: true, description: true, abstract: true, content: true, abstractOriginHash: true,
  mintedAt: true, mintedRevNo: true, approvedRevNo: true, contentRevSeq: true, approvalHash: true,
} as const satisfies Prisma.NodeSelect;

export type MintNode = Prisma.NodeGetPayload<{ select: typeof MINT_NODE_SELECT }>;

/** What step 2 is given: every live node the mint read, by loc, and which of them are in the mint's scope. */
export interface MintChecksInput {
  nodes: readonly MintNode[];
  inScopeIds: ReadonlySet<string>;
  inScopeLocs: ReadonlySet<string>;
}

/** What step 2 answers: findings that block the mint, and the open questions the report lists. */
export interface MintChecksResult {
  blockers: MintFinding[];
  openQuestions: MintOpenQuestions;
}

export type MintChecks = (input: MintChecksInput) => Promise<MintChecksResult>;

/** Step 1. `ctx` is the mint's transaction context: its `db` is the transaction, under the fence. */
export type BeforeNodesMintedHandler = (ctx: Context, memoryId: string) => Promise<MintChecks>;

const handlers = new Map<string, BeforeNodesMintedHandler>();

/** Register (or replace) the handler `name` runs before nodes are minted. */
export function registerBeforeNodesMintedHandler(name: string, handler: BeforeNodesMintedHandler): void {
  handlers.set(name, handler);
}

/** The registered handler names, in run order: what the boundary report and the tests list. */
export function beforeNodesMintedHandlerNames(): string[] {
  return [...handlers.keys()];
}

/** Test hook: a server with no module above `core`. Returns a function that puts the handlers back. */
export function clearBeforeNodesMintedHandlersForTests(): () => void {
  const saved = [...handlers.entries()];
  handlers.clear();
  return () => {
    handlers.clear();
    for (const [name, handler] of saved) handlers.set(name, handler);
  };
}

/**
 * Run step 1 of every handler, in order, and return one function that runs their step 2 in the same order and
 * joins the answers: blockers concatenated, open questions concatenated.
 */
export async function beginMintChecks(ctx: Context, memoryId: string): Promise<MintChecks> {
  const begun: MintChecks[] = [];
  for (const handler of handlers.values()) begun.push(await handler(ctx, memoryId));
  return async (input) => {
    const result: MintChecksResult = { blockers: [], openQuestions: [] };
    for (const checks of begun) {
      const part = await checks(input);
      // One by one: a spread passes each element as an argument, and a large answer exceeds what a call can take.
      for (const blocker of part.blockers) result.blockers.push(blocker);
      for (const question of part.openQuestions) result.openQuestions.push(question);
    }
    return result;
  };
}
