import { GraphQLError } from 'graphql';

/**
 * #1450 — the write patch that turns a PLACEHOLDER spec into a real one.
 *
 * A placeholder is a reserved citation with no spec yet, marked by the
 * server-set `Node.isPlaceholder`, never inferred from an empty body. Writing
 * real content to it (anything but blank) is what writing the spec means, so
 * that write clears the flag and the node stays at the same citation. A write
 * that leaves the body blank (a rename, a tag) keeps it a placeholder.
 */
export function placeholderFillPatch(
  prior: { isPlaceholder?: boolean | null } | null | undefined,
  content: unknown,
): { isPlaceholder: false } | Record<string, never> {
  return prior?.isPlaceholder === true && typeof content === 'string' && content.trim() !== ''
    ? { isPlaceholder: false }
    : {};
}

/**
 * #1450 (@codex P1, PR #1452) — a placeholder stays a SPEC until it is written.
 *
 * A reserved placeholder starts with `role: 'spec'`, and a Git-restored one
 * may carry a dotted spec-family role. The governed-spec gates are
 * what keep generic writers and copy paths away from it. A write that removed
 * the role while leaving the body unwritten would turn it into an ungoverned
 * blank node that still claims to be a reserved citation, and copy paths would
 * accept it. So that write refuses: write the spec's content first, or delete
 * the placeholder.
 *
 * @throws GraphQLError `SPEC_PLACEHOLDER_ROLE_LOCKED`.
 */
export function assertPlaceholderKeepsSpecRole(
  prior: { isPlaceholder?: boolean | null; loc?: string; role: string | null } | null | undefined,
  input: { role?: string | null; content?: unknown },
): void {
  if (prior?.isPlaceholder !== true || input.role === undefined) return;
  const wasSpec = prior.role === 'spec' || (prior.role?.startsWith('spec.') ?? false);
  if (wasSpec && input.role === prior.role) return; // re-sending the stored role is not a change
  if (!wasSpec && input.role === 'spec') return; // repair a drifted role
  if (Object.keys(placeholderFillPatch(prior, input.content)).length > 0) return; // written in this same write
  throw new GraphQLError(
    `Placeholder${prior.loc ? ` "${prior.loc}"` : ''} must stay a spec until it is written: ` +
      'write its content first, or delete the placeholder.',
    { extensions: { code: 'SPEC_PLACEHOLDER_ROLE_LOCKED', ...(prior.loc ? { loc: prior.loc } : {}) } },
  );
}
