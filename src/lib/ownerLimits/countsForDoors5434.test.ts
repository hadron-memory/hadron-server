/**
 * #5434 (gate condition 1): every door that judges the `nodes` limit takes its owner from the ONE counts-for function
 * (`countsFor.ts`), so a door left on the stored owner is red here and not silently wrong. Two routes exist and both end there:
 * the memory-id helpers in `nodes.ts` (`requireNodeHeadroom`, `sameMemoryOwner`, `memoryOwnerInTx`: every node door and the move,
 * merge and restore doors call these), and the three multi-key doors that name an owner for a memory that is NEW or being received
 * (`cloneMemory`, `extractParentNodeToMemory`, `transferMemoryOwnership`): none of them can hold a per-Agent memory's nodes, which
 * the pins in `resolvers.agentMemoryNodesCountForUser5434.test.ts` show (a clone is an ordinary memory, an extract goes to a new
 * organization memory, an Agent-scoped memory cannot be transferred).
 */
import { describe, expect, it } from 'vitest';
import { productionFiles, readCode, readSource } from '../../test/sourceScan.js';

const production = productionFiles();

/** The files that ask the `nodes` key with an owner they name themselves (not through the memory-id helpers), and why each is safe. */
const NAMES_OWNER_ITSELF: Record<string, string> = {
  'src/lib/ownerLimits/nodes.ts': 'the memory-id helpers: requireNodeHeadroom reads the owner through memoryOwnerInTx, which is countsForOwnerOf',
  'src/api/graphql/schema/resolvers.mutation.memoryTransfer.ts': 'the RECEIVING owner of a transfer; an Agent-scoped memory is refused by the preview, so no per-Agent memory\'s nodes reach it',
  'src/controller/operations/cloneMemory.ts': 'the target organization of a NEW memory; a clone is created without userMemoryOfAgentId, so it counts for its stored owner',
  'src/controller/operations/extractParentNode.ts': 'the target organization of a NEW memory; whether a move adds nodes compares memoryOwnerInTx(source), the counts-for owner, with it',
};

describe('#5434 every door judges the nodes limit through the counts-for owner', () => {
  it('only the listed files ask the nodes key with an owner they name themselves', () => {
    const found = production.filter((p) => /key:\s*'nodes'/.test(readCode(p))).sort();
    expect(found).toEqual(Object.keys(NAMES_OWNER_ITSELF).sort());
  });

  it('no file that uses the memory-id helpers reads a memory\'s stored owner for the limit itself', () => {
    const users = production.filter((p) => p !== 'src/lib/ownerLimits/nodes.ts' && /ownerLimits\/nodes\.js'/.test(readSource(p)));
    expect(users.length).toBeGreaterThan(5); // CONTROL: the scan finds the doors
    for (const p of users) expect(readCode(p), p).not.toMatch(/\bownerRefOf\(/);
  });

  it('the helpers read the per-Agent columns and decide through countsForOwnerOf; both count paths use the SQL form of the same rule', () => {
    const nodes = readCode('src/lib/ownerLimits/nodes.ts');
    expect(nodes).toMatch(/userMemoryOfAgentId: true/);
    expect(nodes).toMatch(/countsForOwnerOf\(row\)/);
    const keys = readCode('src/lib/ownerLimits/keys.ts');
    // on-demand and totals; #5506 adds assetBytes, which follows the same rule (assetBytesDoors5506.test.ts pins it)
    expect(keys.match(/countedFor\(owner\)/g)).toHaveLength(3);
    // the other keys keep the stored owner (memories, agents, apps, nodeBytes)
    expect(keys.match(/\$\{ownedBy\(owner\)\}/g)!.length).toBeGreaterThanOrEqual(4);
  });
});
