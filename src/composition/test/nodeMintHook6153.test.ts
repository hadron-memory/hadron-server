/**
 * #6153 — the composed server registers `specs` for `core`'s mint hook, and the composed mint runs its checks.
 *
 * `core/lib/hooks/nodeMint.test.ts` pins the hook with `core` alone. This pins the other half: importing the composed
 * resolver map registers the handler, and a mint through that map is blocked by a finding only `specs` can raise.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { beforeNodesMintedHandlerNames } from '../../modules/core/lib/hooks/nodeMint.js';

let admin: { id: string };
let memory: { id: string; urn: string };
const as = (): Context => ({ db, userId: admin.id, roles: [] });

beforeEach(async () => {
  await cleanDb(db);
  const { org, graph } = await createDbOrgAndGraph(db, { orgName: 'minthook6153.example', graphName: 'specs' });
  admin = await db.user.create({ data: { githubId: 615302, githubUsername: 'mint-hook-admin', handle: 'mint-hook-admin', roles: [] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  memory = graph;
});

describe('the composed server and core\'s mint hook', () => {
  it('registers specs, and nothing else, for beforeNodesMinted', () => {
    expect(beforeNodesMintedHandlerNames()).toEqual(['specs']);
  });

  it('a mint through the composed map is blocked by a reference only the corpus scan can find', async () => {
    await db.node.create({ data: {
      id: generateId(), memoryId: memory.id, loc: 'pas:010', name: 'pas:010', role: 'spec', tags: ['spec'],
      nodeType: 'info', content: `See hrn:node:${memory.urn}:pas:999, which does not exist.`,
    } });
    await resolvers.Mutation.approveMemoryNodes(null, { memoryRef: memory.id }, as());
    const dry = await resolvers.Mutation.mintMemoryNodes(null, { memoryRef: memory.id, dryRun: true }, as());
    expect(dry.blockers.map((b: { kind: string }) => b.kind)).toContain('UNRESOLVED_REFERENCE');
    const error = await resolvers.Mutation.mintMemoryNodes(null, { memoryRef: memory.id, dryRun: false }, as())
      .then(() => null, (e: unknown) => e as GraphQLError);
    expect(error?.extensions.code).toBe('SPEC_CORPUS_MINT_BLOCKED');
    // The refusal is the corpus scan's own finding, not some other blocker, and nothing was minted.
    expect((error?.extensions.blockers as Array<{ kind: string; loc: string }>).map((b) => [b.kind, b.loc]))
      .toContainEqual(['UNRESOLVED_REFERENCE', 'pas:010']);
    expect(await db.node.count({ where: { memoryId: memory.id, mintedAt: { not: null } } })).toBe(0);
  });

  it('refuses an encrypted memory with the corpus scan\'s own refusal, as before the move', async () => {
    await db.memory.update({ where: { id: memory.id }, data: { isEncrypted: true } });
    const error = await resolvers.Mutation.mintMemoryNodes(null, { memoryRef: memory.id, dryRun: true }, as())
      .then(() => null, (e: unknown) => e as GraphQLError);
    expect(error?.extensions.code).toBe('SPEC_CORPUS_ENCRYPTED_UNSUPPORTED');
    expect(error?.message).toBe('Reference scans do not support encrypted memories.');
  });
});
