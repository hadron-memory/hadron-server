/**
 * #7003: the error class a diagnostic log line may name, moved out of `signingKeyUse5815.ts` (#6636) so `team`'s host-key
 * logging can use the same fixed list without importing a resolver file (the #3539 closure test forbids that edge).
 */
import { Prisma } from '../../../generated/prisma/index.js';

/** The classes the settlement diagnostic may name. A fixed list: an error's own `name`, `code` or constructor is never read. */
const DIAGNOSTIC_ERROR_CLASSES = [
  ['PrismaClientKnownRequestError', Prisma.PrismaClientKnownRequestError],
  ['PrismaClientUnknownRequestError', Prisma.PrismaClientUnknownRequestError],
  ['PrismaClientValidationError', Prisma.PrismaClientValidationError],
  ['PrismaClientInitializationError', Prisma.PrismaClientInitializationError],
  ['PrismaClientRustPanicError', Prisma.PrismaClientRustPanicError],
  ['TypeError', TypeError],
  ['RangeError', RangeError],
  ['ReferenceError', ReferenceError],
  ['SyntaxError', SyntaxError],
  ['Error', Error],
] as const;

export function diagnosticErrorClass(thrown: unknown): string {
  return DIAGNOSTIC_ERROR_CLASSES.find(([, type]) => thrown instanceof type)?.[0] ?? 'NonError';
}
