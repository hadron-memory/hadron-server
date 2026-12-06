/**
 * #700: hadron_get_node (and its batch form) refuses a federated `<urn>@<instance>` with `[federation_not_supported]`
 * (hrn:node:hadronmemory.com:specs:cor:urn:010:02): never "not found", never resolved to the local node.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import { toolErrorResult, withToolErrorBoundary } from '../../../composition/mcp/toolError.js';
import { assertFullyQualifiedUrn } from '../../../shared/lib/urn.js';
import { generateId } from '../../../shared/lib/id.js';

let userId: string;
beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), urn: 'acme.test', name: 'Acme' } });
  const user = await db.user.create({ data: { githubId: 700700, githubUsername: 'fed700', roles: ['READER'] } });
  userId = user.id;
  await db.orgMember.create({ data: { userId, organizationId: org.id, role: 'ADMIN' } });
  const memory = await db.memory.create({ data: { id: generateId(), urn: 'acme.test:mem', name: 'mem', class: 'knowledge', organizationId: org.id } });
  await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'loc', name: 'Local', nodeType: 'info', content: 'local body' } });
});

const call = async (tool: string, args: Record<string, unknown>) =>
  (await createTestableMcpServer({ userId, roles: ['READER'] }).callTool(tool, args)) as { isError?: boolean; content: { text: string }[] };

describe('hadron_get_node on a federated URN (#700)', () => {
  it.each([
    'hrn:node:acme.test:mem:loc@other.example',
    'urn:node:acme.test::mem::loc@other.example',
    'acme.test:mem:loc@other.example',
    'hrn:node:acme.test:mem:loc#data@other.example',
    'hrn:node:nobody.test:nomem:loc@other.example',
    'hrn:eventcode:acme.test:agent:code@other.example',
  ])('%s is refused [federation_not_supported]', async (urn) => {
    const result = await call('hadron_get_node', { urn });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/^\[federation_not_supported\] .*Federation is not supported yet/);
    expect(result.content[0]!.text).not.toMatch(/not found|local body|other\.example/i);
  });

  it('hadron_get_nodes refuses the batch the same way', async () => {
    const result = await call('hadron_get_nodes', { refs: ['hrn:node:acme.test:mem:loc@other.example'] });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/^\[federation_not_supported\] /);
    expect(result.content[0]!.text).not.toContain('local body');
  });

  it.each([
    'hrn:node:acme.test:mem:loc',
    'hrn:node:@holger::mem::loc',
    'hrn:node:user:holger::mem::loc',
    'hrn:node:acme.test:mem:ke@y',
  ])('control: %s does not get the federation code', async (urn) => {
    const result = await call('hadron_get_node', { urn });
    expect(result.content[0]!.text).not.toContain('federation');
  });
});

describe('hadron_run_action on a federated URN (#700)', () => {
  it.each([
    'hrn:eventcode:acme.test:agent:code@other.example',
    'hrn:node:acme.test:mem:loc@other.example',
  ])('%s is refused [federation_not_supported]', async (urn) => {
    const result = await call('hadron_run_action', { urn });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/^\[federation_not_supported\] /);
    expect(result.content[0]!.text).not.toMatch(/not found|local body|other\.example/i);
  });
});

describe('the shared MCP error boundary codes a delegated federation refusal (#700)', () => {
  const refusal = (): unknown => {
    try {
      assertFullyQualifiedUrn('hrn:mem:acme.test:mem@other.example', 'memory');
    } catch (e) {
      return e;
    }
    throw new Error('expected a refusal');
  };
  const expected = { isError: true, content: [{ text: expect.stringMatching(/^\[federation_not_supported\] (?!.*other\.example)/) }] };

  it('toolErrorResult', () => {
    const error = refusal();
    expect(toolErrorResult(error, () => 'domain text')).toMatchObject(expected);
  });

  it('withToolErrorBoundary', async () => {
    const error = refusal();
    await expect(withToolErrorBoundary('t', async () => { throw error; })({}, {})).resolves.toMatchObject(expected);
  });
});
