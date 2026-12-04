/**
 * #5849 — `beginAssetUploadV2` and `createAssetReferenceNode`'s TARGET memory answer a caller who cannot open an existing
 * memory exactly as they answer a missing one (hrn:node:hadronmemory.com:specs:cor:api:140:03: memory URNs are guessable,
 * so any difference is a cross-tenant existence oracle). A caller who can open the memory but not write to it keeps the
 * ordinary `PERMISSION_DENIED`; a writer is never refused for failing a read check.
 *
 * "Can open" here is the content gate `canReadMemory` (src/mcp/access-control.ts): the gate `createAssetReferenceNode`
 * already applies to the asset's own memory, and narrower than the record gate `Query.memory` uses, which the rule allows
 * (the carve-out for keeping the denial is a "may"). A caller refused by the narrower gate gets the folded answer.
 *
 * Fixtures: an ORGANIZATION-visibility memory owned by an organization, with an org ADMIN (writes), an org READER member
 * (reads, cannot write) and an outsider (neither). Answers are compared as a whole (class, code, message, own fields),
 * and the GraphQL wire answers are compared whole, extensions included.
 */
import { ApolloServer } from '@apollo/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import * as accessControl from '../../mcp/access-control.js';
import { formatGraphQLError } from '../../../../composition/api/graphql/formatError.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../composition/api/graphql/schema/typeDefs.js';
import { beginAssetUploadV2 } from './beginAssetUpload.js';
import { createAssetReferenceNode } from './createAssetReferenceNode.js';

vi.mock('../../integrations/objectstore/index.js', () => ({
  mintPutUrl: vi.fn().mockResolvedValue('https://r2.example/presigned-put'),
  headObject: vi.fn(),
  deleteObject: vi.fn().mockResolvedValue(undefined),
  getObjectStoreBucket: vi.fn().mockReturnValue('test-bucket'),
}));
// A pass-through spy on the read gate, so a pin can say it was (not) asked.
vi.mock('../../mcp/access-control.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../mcp/access-control.js')>();
  return { ...actual, canReadMemory: vi.fn(actual.canReadMemory) };
});

const graphql = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });

let org: { id: string; urn: string };
let writer: string; // org ADMIN: reads and writes
let reader: string; // org READER: reads, cannot write
let outsider: string; // no relation
let target: { id: string; urn: string };
let missingUrn: string;
const MISSING_ID = '0123456789abcdef0123456789abcdef';

const user = async (handle: string) =>
  (await db.user.create({ data: { id: generateId(), name: handle, handle: `${handle}-${generateId().slice(-6)}`, roles: ['READER'] } })).id;

/** The whole refusal as a comparable value: its class, code, message and every own field. */
async function answer(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return 'RESOLVED';
  } catch (e) {
    const err = e as Error & Record<string, unknown>;
    return JSON.stringify({ cls: err.constructor.name, ...Object.fromEntries(Object.keys(err).sort().map((k) => [k, err[k]])), message: err.message });
  }
}

const begin = (userId: string, memoryId: string) => () =>
  beginAssetUploadV2(db, { userId, roles: ['READER'] as never }, {
    memoryId, filename: 'x.pdf', mimeType: 'application/pdf', sizeBytes: 1024, uploadIntent: 'USER',
  });

let assetId: string;
const reference = (userId: string, nodeUrn: string) => () =>
  createAssetReferenceNode(db, { userId, roles: ['READER'] as never }, { db, userId, roles: ['READER'] } as never, { assetRef: assetId, nodeUrn });

beforeEach(async () => {
  await cleanDb(db);
  vi.mocked(accessControl.canReadMemory).mockClear();
  const n = generateId().slice(-8).toLowerCase();
  org = await db.organization.create({ data: { id: generateId(), name: 'oracle', urn: `oracle-${n}.example` }, select: { id: true, urn: true } });
  [writer, reader, outsider] = await Promise.all(['writer', 'reader', 'outsider'].map(user));
  await db.orgMember.create({ data: { organizationId: org.id, userId: writer, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: reader, role: 'READER' } });
  target = await db.memory.create({
    data: { class: 'knowledge', id: generateId(), organizationId: org.id, urn: `${org.urn}:vault`, name: 'vault', visibility: 'ORGANIZATION' },
    select: { id: true, urn: true },
  });
  missingUrn = `${org.urn}:ghost`;
  // An asset the outsider and the reader can both read: in a PUBLIC memory, so the asset lookup folds nothing here.
  const open = await db.memory.create({
    data: { class: 'knowledge', id: generateId(), organizationId: org.id, urn: `${org.urn}:open`, name: 'open', visibility: 'PUBLIC' },
  });
  assetId = generateId();
  await db.asset.create({
    data: { id: assetId, memoryId: open.id, filename: 'plan.pdf', mimeType: 'application/pdf', sizeBytes: 2048, storageKey: `key-${assetId}`, scanStatus: 'CLEAN', uploadedBy: writer },
  });
});

afterEach(() => vi.restoreAllMocks());

describe('#5849 beginAssetUploadV2', () => {
  it('an outsider is answered as for a missing memory, by id', async () => {
    const missing = await answer(begin(outsider, MISSING_ID));
    expect(JSON.parse(missing)).toMatchObject({ code: 'NOT_FOUND', message: 'memory not found' });
    expect(await answer(begin(outsider, target.id))).toBe(missing);
  });

  it('an outsider is answered as for a missing memory, by URN and by prefixed URN', async () => {
    expect(await answer(begin(outsider, target.urn))).toBe(await answer(begin(outsider, missingUrn)));
    expect(await answer(begin(outsider, `urn:memory:${target.urn}`))).toBe(await answer(begin(outsider, `urn:memory:${missingUrn}`)));
  });

  it('a reader who cannot write keeps PERMISSION_DENIED', async () => {
    expect(JSON.parse(await answer(begin(reader, target.id)))).toMatchObject({
      code: 'PERMISSION_DENIED', message: 'caller does not have write access to target memory',
    });
    expect(await answer(begin(reader, target.urn))).toBe(await answer(begin(reader, target.id)));
  });

  it('a writer is unaffected, and the read gate is never asked for them', async () => {
    const ticket = await begin(writer, target.id)();
    expect(ticket.putUrl).toBe('https://r2.example/presigned-put');
    expect(accessControl.canReadMemory).not.toHaveBeenCalled();
  });

  it('the wire answers are identical whole, extensions included (id and URN)', async () => {
    const wire = async (userId: string, memoryRef: string) => {
      const res = await graphql.executeOperation(
        {
          query: 'mutation($i: BeginAssetUploadV2Input!) { beginAssetUploadV2(input: $i) { uploadId } }',
          variables: { i: { memoryRef, filename: 'x.pdf', mimeType: 'application/pdf', sizeBytes: 1024, uploadIntent: 'USER' } },
        },
        { contextValue: { db, userId, roles: ['READER'] } as Context },
      );
      if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
      const { stacktrace: _drop, ...ext } = (res.body.singleResult.errors?.[0]?.extensions ?? {}) as Record<string, unknown>;
      return JSON.stringify({ data: res.body.singleResult.data, message: res.body.singleResult.errors?.[0]?.message, ext });
    };
    for (const [real, ghost] of [[target.id, MISSING_ID], [target.urn, missingUrn]] as const) {
      const missing = await wire(outsider, ghost);
      expect(JSON.parse(missing).ext.code).toBe('NOT_FOUND');
      expect(await wire(outsider, real)).toBe(missing);
    }
  });
});

describe('#5849 createAssetReferenceNode target memory', () => {
  it('an outsider is answered as for a missing target memory', async () => {
    const missing = await answer(reference(outsider, `hrn:node:${missingUrn}:files:plan`));
    expect(JSON.parse(missing)).toMatchObject({ code: 'NOT_FOUND', message: 'target memory not found' });
    expect(await answer(reference(outsider, `hrn:node:${target.urn}:files:plan`))).toBe(missing);
  });

  it('the wire answers are identical whole, extensions included', async () => {
    const wire = async (userId: string, nodeUrn: string) => {
      const res = await graphql.executeOperation(
        { query: 'mutation($i: CreateAssetReferenceNodeInput!) { createAssetReferenceNode(input: $i) { id } }', variables: { i: { assetRef: assetId, nodeUrn } } },
        { contextValue: { db, userId, roles: ['READER'] } as Context },
      );
      if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
      const { stacktrace: _drop, ...ext } = (res.body.singleResult.errors?.[0]?.extensions ?? {}) as Record<string, unknown>;
      return JSON.stringify({ data: res.body.singleResult.data, message: res.body.singleResult.errors?.[0]?.message, ext });
    };
    const missing = await wire(outsider, `hrn:node:${missingUrn}:files:plan`);
    expect(JSON.parse(missing).ext.code).toBe('NOT_FOUND');
    expect(await wire(outsider, `hrn:node:${target.urn}:files:plan`)).toBe(missing);
  });

  it('a reader who cannot write keeps PERMISSION_DENIED', async () => {
    expect(JSON.parse(await answer(reference(reader, `hrn:node:${target.urn}:files:plan`)))).toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('a writer is unaffected, and the read gate is not asked about the target memory', async () => {
    await reference(writer, `hrn:node:${target.urn}:files:plan`)();
    const asked = vi.mocked(accessControl.canReadMemory).mock.calls.map((c) => c[2]);
    expect(asked).not.toContain(target.id); // only the ASSET's memory is read-checked, as before
  });
});
