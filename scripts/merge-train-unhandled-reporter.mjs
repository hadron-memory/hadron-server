/**
 * #6011: a Vitest reporter that records how many unhandled errors the run caught. Vitest's JSON report has no such field
 * (a test can pass while a thrown exception it scheduled escapes, and the run still exits 1), so the merge-train runner
 * loads this beside the JSON reporter and reads the file named by HADRON_TRAIN_UNHANDLED_FILE. No file means the run did
 * not finish reporting, which the runner treats as an error, never as a pass.
 */
import { writeFileSync } from 'node:fs';

export default class UnhandledErrorReporter {
  onTestRunEnd(_modules, unhandledErrors) {
    const path = process.env.HADRON_TRAIN_UNHANDLED_FILE;
    if (!path) return;
    writeFileSync(path, JSON.stringify({ version: 1, unhandledErrors: Array.isArray(unhandledErrors) ? unhandledErrors.length : -1 }));
  }
}
