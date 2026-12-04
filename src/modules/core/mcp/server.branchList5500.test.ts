/**
 * #5500 item 7: `hadron_list_nodes` on a memory a pure App key reads ONLY under a branch whose root is two or more
 * levels deep (`docs:api`). Depth used to be counted from the memory's top, so the branch root sat at depth 2 and the default
 * depth 1 answered "No child nodes found" while the nodes existed (they showed only at depth 5). A whole-memory listing counts a
 * top-level node as depth 1; for a branch-only memory the branch root is that first level.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { seedBranchRig, keyAuth, alicesMemory, activeGrant, node } from '../../platform/lib/grants/branchReadFixtures5982.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

const call = (tool: string, args: Record<string, unknown>) => createTestableMcpServer(keyAuth()).callToolText(tool, args);

async function branchMemory(branch: string | string[], locs: string[]) {
  const m = await alicesMemory();
  for (const loc of locs) await node(m.id, loc, 'x', `n-${loc}`);
  for (const b of Array.isArray(branch) ? branch : [branch]) await activeGrant({ memory: m.id, branch: b });
  return { m, memUrn: `hrn:mem:${m.urn}` };
}

beforeEach(() => seedBranchRig('bl5500'));

const LOCS = ['docs', 'docs:api', 'docs:api:v1', 'docs:api:v1:intro', 'docs:guide', 'docsx', 'other', 'other:secret'];

/** The tree's rows, anchored: each is `{ urn, name }` from a `├── <urn> — <name> [type]` line (a gap row has the name `(missing ...)`). */
function rowsOf(out: string): Array<{ urn: string; name: string }> {
  return out.split('\n').filter((l) => l.includes('├── ')).map((l) => {
    const [urn, ...rest] = l.slice(l.indexOf('├── ') + 4).split(' — ');
    return { urn: urn!, name: rest.join(' — ') };
  });
}
/** A node row's loc, read once from its URN: `hrn:node:<memory urn>:<loc>`, so the loc is what follows the memory's own prefix. */
const locOfUrn = (urn: string, memUrn: string): string => {
  const prefix = `hrn:node:${memUrn.slice('hrn:mem:'.length)}:`;
  if (!urn.startsWith(prefix)) throw new Error(`row ${urn} is not under ${prefix}`);
  return urn.slice(prefix.length);
};
/** The listed locs, from the fixture's `n-<loc>` names; a synthesized gap is reported as `gap:<loc>`. */
const listed = (out: string, memUrn: string): string[] => rowsOf(out).map((r) => {
  const m = /^n-(\S+) \[/.exec(r.name);
  return m ? m[1]! : `gap:${locOfUrn(r.urn, memUrn)}`;
});

describe('hadron_list_nodes: a branch root two levels deep', () => {
  it('the default depth lists exactly the branch root: nothing above, beside or below it', async () => {
    const { memUrn } = await branchMemory('docs:api', LOCS);
    const out = await call('hadron_list_nodes', { memoryUrn: memUrn });
    expect(out).not.toContain('No child nodes found');
    expect(listed(out, memUrn)).toEqual(['docs:api']);
  });

  it('depth counts from the branch root: 2 adds its children, 3 their children, never a sibling or ancestor', async () => {
    const { memUrn } = await branchMemory('docs:api', LOCS);
    expect(listed(await call('hadron_list_nodes', { memoryUrn: memUrn, depth: 2 }), memUrn)).toEqual(['docs:api', 'docs:api:v1']);
    expect(listed(await call('hadron_list_nodes', { memoryUrn: memUrn, depth: 3 }), memUrn).sort()).toEqual(['docs:api', 'docs:api:v1', 'docs:api:v1:intro']);
  });

  it('a root with no node of its own lists as one synthesized gap, never an ancestor above it', async () => {
    const { memUrn } = await branchMemory('docs:api', ['docs:api:v1', 'docs:api:v2', 'docs', 'other']);
    const rows = rowsOf(await call('hadron_list_nodes', { memoryUrn: memUrn }));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.name).toContain('(missing');
    expect(locOfUrn(rows[0]!.urn, memUrn)).toBe('docs:api');
  });

  it('a top-level branch root lists as before; an explicit parentRel keeps its own depth', async () => {
    const { memUrn } = await branchMemory('docs', LOCS);
    expect(listed(await call('hadron_list_nodes', { memoryUrn: memUrn }), memUrn)).toEqual(['docs']);
    expect(listed(await call('hadron_list_nodes', { memoryUrn: memUrn, parentRel: 'docs' }), memUrn)).toEqual(['docs:api', 'docs:guide']);
  });

  it('branch roots of different depths each list as a first level (depth counts from each root)', async () => {
    const { memUrn } = await branchMemory(['docs:api', 'guide:a:b'], ['docs', 'docs:api', 'docs:api:v1', 'guide', 'guide:a', 'guide:a:b', 'guide:a:b:c', 'other']);
    expect(listed(await call('hadron_list_nodes', { memoryUrn: memUrn }), memUrn).sort()).toEqual(['docs:api', 'guide:a:b']);
    expect(listed(await call('hadron_list_nodes', { memoryUrn: memUrn, depth: 2 }), memUrn).sort()).toEqual(['docs:api', 'docs:api:v1', 'guide:a:b', 'guide:a:b:c']);
  });

  it('an empty branch still says so', async () => {
    const { memUrn } = await branchMemory('docs:api', ['other']);
    expect(await call('hadron_list_nodes', { memoryUrn: memUrn })).toContain('No child nodes found');
  });
});
