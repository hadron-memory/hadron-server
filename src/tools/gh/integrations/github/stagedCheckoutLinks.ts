import { execGit } from './execGit.js';
import { UnsafeCheckoutPathError } from '../localFs/confinedCheckoutPath.js';
/** Never let a mirror commit author a link, including a checkout materialized
 * under a pre-existing core.symlinks=false configuration. No target/path leaks. */
export async function refuseStagedCheckoutLinks(localPath: string): Promise<void> {
  // --no-renames gives header NUL path NUL records. Retain only the fixed-size
  // header, discarding names even when they straddle chunks or resemble headers.
  let isHeader = true, header = '', refused = false;
  const consume = (chunk: string) => {
    let offset = 0;
    while (offset < chunk.length) {
      const end = chunk.indexOf('\0', offset);
      if (isHeader) {
        header += chunk.slice(offset, end < 0 ? chunk.length : end);
        if (header.length > 256) { refused = true; header = ''; }
      }
      if (end < 0) break;
      if (isHeader) {
        if (/^:[0-7]{6} 120000 /.test(header)) refused = true;
        if (!/^:[0-7]{6} [0-7]{6} /.test(header)) refused = true;
        header = '';
      }
      isHeader = !isHeader;
      offset = end + 1;
    }
  };
  const { stdout } = await execGit(
    ['diff', '--cached', '--raw', '-z', '--no-abbrev', '--no-renames', '--diff-filter=AMT'],
    { cwd: localPath, onStdout: consume },
  );
  // Buffered test/transport adapters preserve the same parser; the real stream
  // returns empty stdout, so records are never inspected twice.
  if (stdout) consume(stdout);
  if (refused || !isHeader || header.length !== 0) throw new UnsafeCheckoutPathError();
}
