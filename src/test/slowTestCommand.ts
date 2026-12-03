/**
 * Reads the vitest command line for the slow-test switch (`slowTests.ts`). Its own module because it imports vitest's
 * node API, which only the main process (`vitest.config.ts`) should load, never a test worker.
 */
import { parseCLI } from 'vitest/node';

/**
 * Whether a vitest command line names test files or directories (positional filters), read with vitest's own parser.
 *
 * `argv` is `process.argv` of the vitest main process: the node binary, the vitest entry, then the arguments. A
 * command line the parser refuses (an IDE integration, a wrapper with its own flags) counts as naming none, so such a
 * run gets the whole-suite default.
 */
export function commandNamesFiles(argv: readonly string[]): boolean {
  try {
    return parseCLI(['vitest', ...argv.slice(2)]).filter.length > 0;
  } catch {
    return false;
  }
}
