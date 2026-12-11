import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * True when the module at `importMetaUrl` is the file this process was started with (#4348).
 *
 * The jobs' hand-run entry used `import.meta.url === \`file://${process.argv[1]}\``, which is false for a relative
 * `argv[1]` and for a symlink whose real path differs, so the job exited 0 having done nothing. Both sides are compared
 * by real path. No `argv[1]` (`node -e`, a REPL) or a path that cannot be resolved is not the entry: it never throws.
 */
export function isProcessEntry(importMetaUrl: string, argv1: string | undefined = process.argv[1]): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(fileURLToPath(importMetaUrl)) === realpathSync(argv1);
  } catch {
    return false;
  }
}

/**
 * A job file that used to be run by hand says where its entry went, and stops (#6153).
 *
 * The database client is used only in a process that loaded the composition (`shared/integrations/db/needs.ts`), and
 * a module's file may not import the composition, so the entry of every hand-run job is a file under `scripts/jobs/`.
 * Without this line the old command would load the job, find nothing to run and exit 0, which is how a sweep an
 * operator believes they ran did nothing (#4348). Exit status 2, the usage status. A no-op when the file is imported.
 */
export function refuseDirectRun(importMetaUrl: string, entry: string): void {
  if (!isProcessEntry(importMetaUrl)) return;
  console.error(`This file is not run directly any more (hadron-server#6153). Run it as: pnpm tsx ${entry} [the same arguments]`);
  process.exit(2);
}
