/**
 * Imported first by `foldReadUsageEvents.ts`, for its effect (#6153, keeping #6010's rule).
 *
 * The fold job reports a failure by its class alone and exits 1: a message can carry connection or query text. When
 * the entry was in the job's own file, the database client was loaded inside a `try`. The entry now loads the
 * composition by a static import (it must: `pnpm modules:slots`), and a static import that throws cannot be caught by
 * the file that makes it. So this file, which imports nothing and is evaluated before the composition, takes what
 * would otherwise reach Node's default output. It stays in force for the whole run; the entry's own `try` blocks
 * report the fold and the disconnect themselves, in the same words.
 */
const errorClass = (err: unknown): string => (err instanceof Error ? err.constructor.name : typeof err);

const report = (err: unknown): never => {
  console.error(`usage_read_fold.failed error=${errorClass(err)}`);
  process.exit(1);
};

process.on('uncaughtException', report);
process.on('unhandledRejection', report);
