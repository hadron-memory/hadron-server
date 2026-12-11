/**
 * hadron-server#3669 — the MCP twins of the `hrn:action` to `hrn:eventcode` rename (ruling 0240 point 12; old
 * links name nothing, ruling 0251; hrn:node:hadronmemory.com:specs:cor:urn:010:01). The GraphQL side is pinned in
 * resolvers.eventCodeUrn3669.test.ts.
 *
 *   - `hadron_get_node` and `hadron_run_action` accept `hrn:eventcode:<root>:<agent-slug>:<code>` as the entry's
 *     second address, exactly as they accepted the `hrn:action` spelling.
 *   - The read's discovery line names the new address under user-facing text that says event code (gate decision
 *     4): `Event code URN: hrn:eventcode:…`, and no `Action URN:` line remains.
 *   - An old `hrn:action` link of a real entry answers exactly as a code that names nothing, on both tools.
 *
 * The URNs are spelled by hand: these pins state the contract and must not go through the emitter they judge.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { emitNodeUrnV2 } from '../../../shared/lib/urnEmit.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import type { AuthContext } from '../../auth/middleware/auth.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const M = resolvers.Mutation as any;
const CODE = 'task.finish.open-children';
const MISSING_CODE = 'task.assign.no-such-code';
const BODY = 'RUN-BODY-3669 {{who}}';

let admin: { id: string };
let agent: { id: string; urn: string };
let memoryId: string;
let memoryUrn: string;
let entry: { id: string };

const gqlCtx = (userId: string): Context => ({ db, userId, roles: ['READER'] });
const auth = (userId: string): AuthContext => ({ userId, roles: ['READER'], clientId: `user:${userId}` });
const eventCodeUrn = (code = CODE) => `hrn:eventcode:${agent.urn}:${code}`;
const oldActionUrn = (code = CODE) => `hrn:action:${agent.urn}:${code}`;
const mcp = () => createTestableMcpServer(auth(admin.id));
const getNode = (urn: string) => mcp().callToolText('hadron_get_node', { urn });
const getNodes = (urns: string[]) => mcp().callToolText('hadron_get_nodes', { refs: urns });
const run = (urn: string) => mcp().callToolText('hadron_run_action', { urn, args: { who: 'W' } });

beforeEach(async () => {
  await cleanDb(db);
  const s = generateId().toLowerCase();
  const org = await db.organization.create({ data: { id: generateId(), name: 'mcp-ec-org', urn: `mcpec3669-${s}.example` } });
  admin = await db.user.create({ data: { handle: `mcp-ec-admin-${s}` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  const created = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, gqlCtx(admin.id));
  const row = await db.agent.findUniqueOrThrow({ where: { id: created.id } });
  agent = { id: row.id, urn: row.urn };
  memoryId = row.systemMemoryId as string;
  memoryUrn = (await db.memory.findUniqueOrThrow({ where: { id: memoryId } })).urn;
  entry = await db.node.create({
    data: {
      id: generateId(), memoryId, loc: `register:${CODE}`, name: CODE, content: BODY,
      data: { registerEntry: { code: CODE, taskLoc: 'tasks:finish' } },
    },
  });
});

afterEach(() => { process.env.FRONTEND_URL = ''; });

describe('#3669 hadron_get_node', () => {
  it('serves the entry by its eventcode address, byte-identical to its node address', async () => {
    const byEventCode = await getNode(eventCodeUrn());
    expect(byEventCode).toContain(`ID: ${entry.id}`);
    expect(byEventCode).toBe(await getNode(emitNodeUrnV2(memoryUrn, `register:${CODE}`)));
  });

  it('the discovery line is "Event code URN:" with the eventcode spelling, and no "Action URN:" line remains', async () => {
    const text = await getNode(emitNodeUrnV2(memoryUrn, `register:${CODE}`));
    expect(text).toContain(`Event code URN: ${eventCodeUrn()}`);
    expect(text).not.toContain('Action URN:');
    expect(text).not.toContain('hrn:action:');
  });

  it('the batch read renders the same line per node', async () => {
    const text = await getNodes([emitNodeUrnV2(memoryUrn, `register:${CODE}`)]);
    expect(text).toContain(`Event code URN: ${eventCodeUrn()}`);
    expect(text).not.toContain('Action URN:');
  });

  it('an old hrn:action link of the real entry answers exactly as a code that names nothing (ruling 0251)', async () => {
    const old = await getNode(oldActionUrn());
    expect(old).not.toContain(entry.id);
    expect(old).toBe(await getNode(eventCodeUrn(MISSING_CODE)));
  });
});

describe('#3669 hadron_run_action', () => {
  it('runs the entry by its eventcode address, byte-identical to its node address', async () => {
    const byNode = await run(emitNodeUrnV2(memoryUrn, `register:${CODE}`));
    expect(byNode).toContain('RUN-BODY-3669 W');
    expect(await run(eventCodeUrn())).toBe(byNode);
  });

  it('an old hrn:action link of the real entry is refused exactly as a code that names nothing (ruling 0251)', async () => {
    const old = await run(oldActionUrn());
    expect(old).not.toContain('RUN-BODY-3669');
    expect(old).toBe(await run(eventCodeUrn(MISSING_CODE)));
  });
});
