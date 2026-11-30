/**
 * #5618 (hrn:node:hadronmemory.com:specs:cor:int:030:03 clauses 1-2) — the error a chat-tool client throws when the
 * tool answered 2xx but the identity it derived cannot be used (a required field missing or empty, or the wrong
 * provider). The registration MAY exist at the tool under `toolConnectionId`: the create doors catch this error,
 * record the guaranteed teardown intent for that id (src/lib/chatToolTeardown.ts) and let the refusal propagate
 * unchanged.
 *
 * `toolConnectionId` is an INSTANCE FIELD on purpose, never an extensions entry: error extensions are wire-visible
 * GraphQL API surface, and the id of a registration the caller will never own must not become one. The field is an
 * opaque handle only — the bot/app tokens and the registration key never reach it, this error, or the intent row.
 */
import { GraphQLError } from 'graphql';

export class ToolInvalidIdentityError extends GraphQLError {
  /** The tool connection id the answer named, when one is usable; null when the answer named none core could use. */
  readonly toolConnectionId: string | null;

  constructor(message: string, opts: { code: string; provider: string; toolConnectionId: string | null }) {
    super(message, { extensions: { code: opts.code, provider: opts.provider } });
    this.name = 'ToolInvalidIdentityError';
    this.toolConnectionId = opts.toolConnectionId;
  }
}

/** The id an invalid-identity answer named, when one is usable; null otherwise (and for every other error). */
export function invalidIdentityToolConnectionId(err: unknown): string | null {
  return err instanceof ToolInvalidIdentityError ? err.toolConnectionId : null;
}
