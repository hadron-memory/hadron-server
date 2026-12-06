/**
 * #6153 (slice T of the `auth` pilot): turning a GraphQL `<label>Ref` argument into an entity id. It belongs to no
 * module (every module's mutations take refs), so it lives in `shared`. Moved verbatim from
 * `core/api/graphql/schema/resolvers.helpers.ts`, with one change of form: which errors count as "this ref names
 * nothing" is given by the module that builds its resolvers ({@link refArgResolvers}), because `shared` imports no
 * module and so cannot name a module's not-found error.
 */
import { GraphQLError } from 'graphql';
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { AmbiguousUserRefError } from '../../lib/entityRef/errors.js';

/** The ref `resolveRefArg` resolves: the trimmed `<label>Ref`, else the deprecated `<label>Id`. */
export function chosenRefArg(args: { ref?: string | null; id?: string | null }): string | undefined {
  return args.ref?.trim() || args.id?.trim();
}

/**
 * `resolveRefArg`'s answer for a ref that resolves to nothing. Exported so a
 * surface that CONCEALS an unreadable target (#1381, `cor:api:140:03`) throws
 * the identical error rather than a copy that could drift.
 *
 * The second parameter is the ref that missed. It is not read: since #5168 the message names the argument and
 * never quotes the value. It stays in the signature because every caller has the ref at hand and passes it.
 */
export function refArgNotFoundError(label: string, _chosen: string): GraphQLError {
  // #5168: names the argument, never quotes the value the caller typed in it.
  return new GraphQLError(`No match for ${label}Ref.`, { extensions: { code: 'NOT_FOUND' } });
}

/**
 * The two ref-argument resolvers, for a module's own entity resolvers. `isEntityNotFound` says which errors of those
 * resolvers are a genuine miss (each `resolveXRef` throws a distinct `*NotFoundError`).
 */
export function refArgResolvers(isEntityNotFound: (e: unknown) => boolean) {
  /**
   * Resolve a GraphQL mutation's `<label>Ref` / deprecated `<label>Id` argument
   * pair to a definite entity id (#764, spec cor:api:180). Generalizes
   * `resolveGranteeId` (PR #774) over any `resolveXRef` helper so every access
   * mutation accepts a URN / handle / email / id uniformly:
   *
   *  - BOTH ref and id supplied → `BAD_USER_INPUT` (silently preferring one would
   *    contradict the schema).
   *  - a ref that resolves to nothing → `NOT_FOUND` (the shape that missed is not
   *    leaked, matching `resolveGranteeId`).
   *  - `AmbiguousUserRefError` (two accounts differing only by email case) →
   *    `BAD_USER_INPUT`.
   *  - neither supplied → `BAD_USER_INPUT` naming the ref arg.
   *
   * BOTH the new `xRef` and the deprecated `xId` are resolved through the same
   * `resolveXRef` helper (every one accepts a raw id, a URN, and — for users —
   * a handle/email). Routing `xId` through the resolver too preserves the
   * pre-#764 behavior of the id-named args that already accepted URNs
   * (subscription memoryId/orgId, orgMember orgId, appMember appId), rather than
   * silently narrowing them to raw-PK-only.
   */
  async function resolveRefArg(
    db: PrismaClient,
    resolve: (db: PrismaClient, ref: string) => Promise<{ id: string }>,
    args: { ref?: string | null; id?: string | null; label: string },
  ): Promise<string> {
    const ref = args.ref?.trim();
    const id = args.id?.trim();
    if (ref && id) {
      throw new GraphQLError(`Pass either ${args.label}Ref or ${args.label}Id, not both.`, {
        extensions: { code: 'BAD_USER_INPUT' },
      });
    }
    const chosen = chosenRefArg(args);
    if (!chosen) {
      throw new GraphQLError(
        `${args.label}Ref is required (or the deprecated ${args.label}Id).`,
        { extensions: { code: 'BAD_USER_INPUT' } },
      );
    }
    return resolveChosenRefArg(db, resolve, args.label, chosen);
  }

  /**
   * #4142 (S6 chunk F) — the collapsed single-ref form for surfaces whose
   * deprecated `…Id` alias is GONE from the SDL. The "not both" arm is
   * unconstructable there; a blank or whitespace-only ref still refuses
   * `BAD_USER_INPUT` here, BEFORE any gate, with text that names only the ref
   * arg — the alias the paired form would name no longer exists to pass.
   */
  async function resolveRequiredRefArg(
    db: PrismaClient,
    resolve: (db: PrismaClient, ref: string) => Promise<{ id: string }>,
    args: { ref?: string | null; label: string },
  ): Promise<string> {
    const chosen = args.ref?.trim();
    if (!chosen) {
      throw new GraphQLError(`${args.label}Ref is required.`, {
        extensions: { code: 'BAD_USER_INPUT' },
      });
    }
    return resolveChosenRefArg(db, resolve, args.label, chosen);
  }

  /** The resolve-and-typed-miss core shared by the paired and collapsed ref forms. */
  async function resolveChosenRefArg(
    db: PrismaClient,
    resolve: (db: PrismaClient, ref: string) => Promise<{ id: string }>,
    label: string,
    chosen: string,
  ): Promise<string> {
    try {
      const { id: resolvedId } = await resolve(db, chosen);
      return resolvedId;
    } catch (e) {
      if (isEntityNotFound(e)) throw refArgNotFoundError(label, chosen);
      if (e instanceof AmbiguousUserRefError) {
        // #5627 (cor:api:140:01): names the argument, never quotes the value the caller typed in it.
        throw new GraphQLError(
          `${label}Ref matches more than one account (differing only by email case). Use the exact-case email, the handle, or the id.`,
          { extensions: { code: 'BAD_USER_INPUT' } },
        );
      }
      throw e;
    }
  }

  return { resolveRefArg, resolveRequiredRefArg };
}
