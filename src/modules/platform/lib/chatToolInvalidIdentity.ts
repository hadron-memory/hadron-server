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
import * as Sentry from '@sentry/node';

/**
 * #5662: an invalid-identity answer that named NO usable id (the tool may hold a registration nothing can name). Only a
 * diagnostic: no intent can be recorded for it and no teardown is attempted, so this event makes the case visible and
 * closes nothing (the registration stays at the tool until an operator cleans it; the tool-side listing gap and #5629
 * are separate).
 */
export const CHAT_TOOL_NO_USABLE_ID_TAG = 'chat_tool_teardown.invalid_identity_no_usable_id';

/**
 * One Sentry event for the no-usable-id answer. Carries kind and provider ONLY: there is no id to name, and no token or
 * provider error text may reach it. Fingerprinted per kind (a fingerprint groups events, it does not dedupe them).
 * Never throws: it runs on the refusal path.
 */
export function reportInvalidIdentityNoUsableId(kind: 'telegram' | 'slack', provider: string): void {
  try {
    Sentry.captureMessage('Chat tool answered an invalid identity with no usable connection id: the tool may hold a registration nothing can name', {
      level: 'error',
      tags: { [CHAT_TOOL_NO_USABLE_ID_TAG]: 'true', kind },
      fingerprint: [CHAT_TOOL_NO_USABLE_ID_TAG, kind],
      extra: { kind, provider },
    });
  } catch { /* an alarm must not break the refusal */ }
}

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
