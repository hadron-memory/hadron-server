/**
 * #5434 (gate condition 1): every door that judges the `nodes` limit takes its owner from the ONE counts-for function
 * (`countsFor.ts`), so a door left on the stored owner is red here and not silently wrong. Two routes exist and both end there:
 * the memory-id helpers in `nodes.ts` (`requireNodeHeadroom`, `sameMemoryOwner`, `memoryOwnerInTx`: every node door and the move,
 * merge and restore doors call these), and the three multi-key doors that name an owner for a memory that is NEW or being received
 * (`cloneMemory`, `extractParentNodeToMemory`, `transferMemoryOwnership`): none of them can hold a per-Agent memory's nodes, which
 * the pins in `resolvers.agentMemoryNodesCountForUser5434.test.ts` show (a clone is an ordinary memory, an extract goes to a new
 * organization memory, an Agent-scoped memory cannot be transferred).
 *
 * #5443 (item 7): the scan no longer looks for the `key: 'nodes'` spelling only. A door can name the key in a `lockOwnerLimitKeys`
 * array, in a `checks` list or through a constant, so a file counts as naming the `nodes` key itself ({@link namesNodesKeyItself})
 * when, outside comments, it either spells `key: 'nodes'` (the #5434 spelling, flagged on its own as before, however the gate is
 * reached: an alias, a wrapper, `.call`), or names an owner-limit gate function anywhere (a call, an aliased import, `.call`) AND
 * spells the key another way: a quoted `'nodes'` or `OWNER_LIMIT_KEYS.nodes`. Its reach, stated: a door that reaches the gate only
 * through a wrapper defined in another file AND spells the key only through a constant imported from a third is not seen; such a
 * wrapper's own file still names the gate.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const withoutComments = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
const walk = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? (f === 'generated' ? [] : walk(p)) : [p];
});
/** The owner-limit gate functions that take an owner the caller names (`gate.ts`): every export of it that locks or judges headroom (`ownerLimitWhere` and `effectiveOwnerLimit` take an owner but only read a limit). Named
 * anywhere, not only called, so an aliased import (`requireOwnerHeadroom as withRoom`) or `.call` still counts. */
const GATE_NAME = /\b(?:lockOwnerLimitKeys|requireOwnerHeadroom|requireOwnerHeadroomMany|ownerHeadroomRefusals)\b/;
/** The #5434 spelling: flagged on its own, with no condition on how the gate is reached, as the #5434 scan did. */
const KEY_NODES = /\bkey\s*:\s*(['"`])nodes\1/;
/** Any other spelling of the key: a quoted `nodes` or a property read of the key registry. */
const NODES_KEY = /(['"`])nodes\1|\bOWNER_LIMIT_KEYS\s*\.\s*nodes\b/;
/** #5443: does this source ask an owner-limit gate about the `nodes` key with an owner it names itself (reach: the file header)? */
const namesNodesKeyItself = (src: string): boolean => {
  const code = withoutComments(src);
  return KEY_NODES.test(code) || (GATE_NAME.test(code) && NODES_KEY.test(code));
};
const production = walk('src').filter((p) => p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.startsWith('src/test/'));

/** The files that ask the `nodes` key with an owner they name themselves (not through the memory-id helpers), and why each is safe. */
const NAMES_OWNER_ITSELF: Record<string, string> = {
  'src/lib/ownerLimits/nodes.ts': 'the memory-id helpers: requireNodeHeadroom reads the owner through memoryOwnerInTx, which is countsForOwnerOf',
  'src/api/graphql/schema/resolvers.mutation.memoryTransfer.ts': 'the RECEIVING owner of a transfer; an Agent-scoped memory is refused by the preview, so no per-Agent memory\'s nodes reach it',
  'src/controller/operations/cloneMemory.ts': 'the target organization of a NEW memory; a clone is created without userMemoryOfAgentId, so it counts for its stored owner',
  'src/controller/operations/extractParentNode.ts': 'the target organization of a NEW memory; whether a move adds nodes compares memoryOwnerInTx(source), the counts-for owner, with it',
};

describe('#5434 every door judges the nodes limit through the counts-for owner', () => {
  it('only the listed files ask the nodes key with an owner they name themselves', () => {
    const found = production.filter((p) => namesNodesKeyItself(readFileSync(p, 'utf8'))).sort();
    expect(found).toEqual(Object.keys(NAMES_OWNER_ITSELF).sort());
  });

  it('#5443: the scan sees the nodes key beyond `key: \'nodes\'`, and keeps that spelling on its own', () => {
    // A lockOwnerLimitKeys array that skips the counts-for helpers: the spelling the #5434 scan missed.
    expect(namesNodesKeyItself(`await lockOwnerLimitKeys(tx, owner, ['memories', 'nodes']);`)).toBe(true);
    expect(namesNodesKeyItself(`const KEYS = ["nodes"] as const;\nawait lockOwnerLimitKeys(tx, owner, KEYS);`)).toBe(true);
    expect(namesNodesKeyItself(`await requireOwnerHeadroomMany(tx, { owner, checks: [{ key: \`nodes\`, amount }], caller });`)).toBe(true);
    expect(namesNodesKeyItself(`await requireOwnerHeadroom(tx, { owner, key: 'nodes', caller });`)).toBe(true);
    // The #5434 spelling is flagged however the gate is reached: an aliased import, a local wrapper, `.call` (blind F1).
    expect(namesNodesKeyItself(`import { requireOwnerHeadroom as withRoom } from './gate.js';\nawait withRoom(tx, { owner, key: 'nodes', caller });`)).toBe(true);
    expect(namesNodesKeyItself(`await headroomFor(tx, { owner, key: 'nodes', caller });`)).toBe(true);
    expect(namesNodesKeyItself(`await requireOwnerHeadroom.call(null, tx, { owner, key: "nodes", caller });`)).toBe(true);
    // Another spelling with the gate named through an alias, or the key read from the registry.
    expect(namesNodesKeyItself(`import { lockOwnerLimitKeys as lockKeys } from './gate.js';\nawait lockKeys(tx, owner, ['nodes']);`)).toBe(true);
    expect(namesNodesKeyItself(`await lockOwnerLimitKeys(tx, owner, [OWNER_LIMIT_KEYS.nodes.key]);`)).toBe(true);
    // Not a door: no gate named, or the key named only in a comment.
    expect(namesNodesKeyItself(`const unit = 'nodes';`)).toBe(false);
    expect(namesNodesKeyItself(`// the 'nodes' key\nawait lockOwnerLimitKeys(tx, owner, ['memories']);`)).toBe(false);
  });

  it('no file that uses the memory-id helpers reads a memory\'s stored owner for the limit itself', () => {
    const users = production.filter((p) => p !== 'src/lib/ownerLimits/nodes.ts' && /ownerLimits\/nodes\.js'/.test(readFileSync(p, 'utf8')));
    expect(users.length).toBeGreaterThan(5); // CONTROL: the scan finds the doors
    for (const p of users) expect(withoutComments(readFileSync(p, 'utf8')), p).not.toMatch(/\bownerRefOf\(/);
  });

  it('the helpers read the per-Agent columns and decide through countsForOwnerOf; both count paths use the SQL form of the same rule', () => {
    const nodes = withoutComments(readFileSync('src/lib/ownerLimits/nodes.ts', 'utf8'));
    expect(nodes).toMatch(/userMemoryOfAgentId: true/);
    expect(nodes).toMatch(/countsForOwnerOf\(row\)/);
    const keys = withoutComments(readFileSync('src/lib/ownerLimits/keys.ts', 'utf8'));
    // on-demand and totals; #5506 adds assetBytes, which follows the same rule (assetBytesDoors5506.test.ts pins it)
    expect(keys.match(/countedFor\(owner\)/g)).toHaveLength(3);
    // the other keys keep the stored owner (memories, agents, apps, nodeBytes)
    expect(keys.match(/\$\{ownedBy\(owner\)\}/g)!.length).toBeGreaterThanOrEqual(4);
  });
});
