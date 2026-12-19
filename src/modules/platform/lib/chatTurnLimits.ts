import { GraphQLError } from 'graphql';

/** #6103; hrn:node:hadronmemory.com:specs:cor:cht:020:01. Platform ceilings for configurable limits. */
export const CHAT_LIMIT_MAXIMUMS = {
  inputChars: 8_000, historyMessages: 50, historyChars: 32_000,
  outputTokens: 2_048, judgeOutputTokens: 256, modelCallMs: 45_000, requestMs: 60_000,
} as const;
export type ChatLimits = { -readonly [K in keyof typeof CHAT_LIMIT_MAXIMUMS]: number };
export type ChatLimitSettings = Partial<ChatLimits>;

/** An omitted field preserves the row; null clears it. An object replaces the entire setting. */
export function validateChatLimitSettings(value: unknown): ChatLimitSettings | null | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new GraphQLError('chatTurnLimits must be an object.', { extensions: { code: 'BAD_USER_INPUT', field: 'chatTurnLimits' } });
  }
  for (const [field, n] of Object.entries(value)) {
    const max = CHAT_LIMIT_MAXIMUMS[field as keyof ChatLimits];
    if (!Object.hasOwn(CHAT_LIMIT_MAXIMUMS, field) || typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > max) {
      throw new GraphQLError(`Invalid chatTurnLimits.${field}.`, { extensions: { code: 'BAD_USER_INPUT', field } });
    }
  }
  return value as ChatLimitSettings;
}

/** Lowest of the live Agent, App, and platform ceilings; malformed stored values never raise a ceiling. */
export function effectiveChatLimits(...settings: unknown[]): ChatLimits {
  const result: ChatLimits = { ...CHAT_LIMIT_MAXIMUMS };
  for (const setting of settings) {
    if (!setting || typeof setting !== 'object' || Array.isArray(setting)) continue;
    for (const key of Object.keys(result) as Array<keyof ChatLimits>) {
      const n = (setting as Record<string, unknown>)[key];
      if (typeof n === 'number' && Number.isInteger(n) && n > 0) result[key] = Math.min(result[key], n);
    }
  }
  return result;
}
