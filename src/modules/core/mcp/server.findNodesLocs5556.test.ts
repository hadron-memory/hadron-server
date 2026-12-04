/**
 * #5556 (pin 8) — `hadron_find_nodes` takes `locs` and hands it to the same resolver; its refusals use the shared
 * validator (`checkLocsFilter`) and run before any scope resolution or early return. (createTestableMcpServer
 * bypasses zod, so the malformed-element case is the validator's; the registered schema is pinned separately.)
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

let memUrn: string;
let mcp: ReturnType<typeof createTestableMcpServer>;

beforeEach(async () => {
  await cleanDb(db);
  const { graph } = await createDbOrgAndGraph(db, { orgName: 'locs-mcp-org', graphName: 'locs/mcp' });
  for (const loc of ['m:one', 'm:two', 'm:three', 'm:two:deep']) {
    await db.node.create({ data: { id: generateId(), memoryId: graph.id, loc, name: `mcpmarker ${loc}`, content: `mcpmarker ${loc}` } as any });
  }
  const mem = await db.memory.findUniqueOrThrow({ where: { id: graph.id } });
  memUrn = mem.urn.startsWith('hrn:') ? mem.urn : `hrn:mem:${mem.urn}`;
  const user = await db.user.create({ data: { githubId: 555601, githubUsername: 'locs-mcp-admin', handle: 'locs-mcp-admin', roles: [] } });
  mcp = createTestableMcpServer({ userId: user.id, roles: ['ADMIN'], clientId: `user:${user.id}` });
});

const find = (args: Record<string, unknown>) => mcp.callToolText('hadron_find_nodes', { memoryUrn: memUrn, ...args });

describe('hadron_find_nodes locs (#5556)', () => {
  it('narrows to exactly the listed locs in survey and keyword mode', async () => {
    const survey = await find({ query: '*', locs: ['m:one', 'm:two'] });
    expect(survey).toContain('m:one');
    expect(survey).toContain('m:two');
    expect(survey).not.toContain('m:three');
    expect(survey).not.toContain('m:two:deep');
    const keyword = await find({ query: 'mcpmarker', locs: ['m:three'] });
    expect(keyword).toContain('m:three');
    expect(keyword).not.toContain('m:one');
  });

  it('refuses [], 201 entries, a malformed loc and a non-string, naming the field and echoing no value', async () => {
    for (const locs of [
      [],
      Array.from({ length: 201 }, () => 'm:one'),
      ['m:one', 'secret loc xyz'],
      ['secretxyz::b'],
      [5 as unknown as string],
    ]) {
      const out = await find({ query: 'mcpmarker', locs });
      expect(out, JSON.stringify(locs).slice(0, 60)).toContain('locs');
      expect(out).not.toContain('secret');
      // No supplied value comes back: check each string the call carried, not a fixed fragment.
      for (const v of new Set(locs.filter((x): x is string => typeof x === 'string'))) expect(out).not.toContain(v);
    }
  });

  it('refuses before the scope and early-return paths: unreadable memory, vector survey', async () => {
    expect(await find({ memoryUrn: 'hrn:mem:nope.example:missing', query: 'x', locs: [] })).toContain('locs');
    expect(await find({ query: '*', mode: 'vector', locs: [] })).toContain('locs');
  });

  it('the REGISTERED schema accepts null as omitted and still rejects a non-array', () => {
    const schema = mcp.toolParamSchema('hadron_find_nodes', 'locs');
    expect(() => schema.parse(null)).not.toThrow();
    expect(() => schema.parse(undefined)).not.toThrow();
    expect(() => schema.parse(['m:one'])).not.toThrow();
    expect(() => schema.parse('m:one')).toThrow();
    expect(() => schema.parse([1])).toThrow();
  });
});
