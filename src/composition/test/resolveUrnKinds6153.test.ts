/**
 * #6153: what `resolveUrn` answers for each kind of thing a URN can name that a module ABOVE `core` owns, pinned
 * through the composed resolver map before those kinds leave `core`'s switch.
 *
 * Per kind, as far as the existing pins of each kind do not already hold it (they are named in the report of the
 * slice and stay where they are): the reader the kind admits gets `{ kind, id, ... }`; a caller the kind's gate refuses
 * gets null; a URN of the kind that names nothing gets null, the SAME answer (no existence oracle); a PUBLIC Agent
 * resolves for a caller with no membership; a malformed URN of the kind is null for a caller who could read a
 * well-formed one; a `#data` fragment is honoured on `apprun` alone. Also: a type word no kind claims is null, the
 * same answer, including a word an object's prototype carries (`constructor`), so a lookup by type word can never
 * reach something that is not a kind.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { testRunAgentId } from '../../modules/platform/test/runAgent.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const CODE = 'task.kinds.6153';
const resolveUrn = (urn: string, ctx: Context): Promise<unknown> => (resolvers.Query as any).resolveUrn({}, { urn }, ctx);

const f = {} as {
  orgId: string; orgUrn: string; owner: string; outsider: string;
  agentId: string; agentUrn: string; publicAgentId: string; publicAgentUrn: string;
  entryId: string; systemMemoryId: string;
  appId: string; appUrn: string; runId: string; workerId: string; workerSlug: string;
};
const asOwner = (): Context => ({ db, userId: f.owner, roles: ['READER'] });
const asOutsider = (): Context => ({ db, userId: f.outsider, roles: ['READER'] });
const anonymous = (): Context => ({ db, roles: [] } as unknown as Context);

beforeAll(async () => {
  await cleanDb(db);
  const s = generateId().toLowerCase().slice(-8);
  const org = await db.organization.create({ data: { name: 'kinds org', urn: `kinds6153-${s}.example` } });
  const otherOrg = await db.organization.create({ data: { name: 'kinds other', urn: `kinds6153-other-${s}.example` } });
  const owner = await db.user.create({ data: { handle: `kinds-owner-${s}`, roles: ['READER'] } });
  const outsider = await db.user.create({ data: { handle: `kinds-out-${s}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'OWNER' } });
  await db.orgMember.create({ data: { organizationId: otherOrg.id, userId: outsider.id, role: 'OWNER' } });
  Object.assign(f, { orgId: org.id, orgUrn: org.urn, owner: owner.id, outsider: outsider.id });

  const createAgent = (name: string) => (resolvers.Mutation as any).createAgent({}, { orgRef: org.id, name }, asOwner());
  const agent = await db.agent.findUniqueOrThrow({ where: { id: (await createAgent('Kinds Agent')).id } });
  const publicAgent = await db.agent.update({ where: { id: (await createAgent('Kinds Public Agent')).id }, data: { visibility: 'PUBLIC' } });
  const entry = await db.node.create({ data: { id: generateId(), memoryId: agent.systemMemoryId!, loc: `register:${CODE}`, name: CODE, content: 'entry' } });
  Object.assign(f, {
    agentId: agent.id, agentUrn: agent.urn, publicAgentId: publicAgent.id, publicAgentUrn: publicAgent.urn,
    entryId: entry.id, systemMemoryId: agent.systemMemoryId,
  });

  const app = await db.app.create({ data: { organizationId: org.id, name: 'kinds app', urn: `${org.urn}:kinds-app` } });
  const runAgentId = await testRunAgentId(db, org.id, app.id);
  const run = await db.appRun.create({
    data: { id: generateId(), organizationId: org.id, appId: app.id, agentId: runAgentId, triggerKind: 'MANUAL', entryNodeUrn: `hrn:node:${org.urn}:f:e`, status: 'COMPLETED' },
  });
  const worker = await db.worker.create({
    data: { appId: app.id, agentId: runAgentId, name: 'Kinds Worker', slug: 'kinds-worker', signature: 'Kinds Worker', trailer: 'Kinds-Worker' },
  });
  Object.assign(f, { appId: app.id, appUrn: app.urn, runId: run.id, workerId: worker.id, workerSlug: worker.slug });
});

afterAll(async () => { await cleanDb(db); });

/** One kind a module above `core` owns: the URN its reader resolves, that reader, the answer, a caller its gate refuses, and a URN naming nothing. */
interface KindRow {
  kind: string;
  urn: () => string;
  reader: () => Context;
  answer: () => Record<string, unknown>;
  refused: () => Context;
  missing: () => string;
}

const ROWS: KindRow[] = [
  {
    kind: 'agent',
    urn: () => `hrn:agent:${f.agentUrn}`, reader: asOwner, answer: () => ({ kind: 'agent', id: f.agentId }),
    refused: asOutsider, missing: () => `hrn:agent:${f.orgUrn}:no-such-agent`,
  },
  {
    kind: 'eventcode',
    urn: () => `hrn:eventcode:${f.agentUrn}:${CODE}`, reader: asOwner,
    answer: () => ({ kind: 'eventcode', id: f.entryId, memoryId: f.systemMemoryId }),
    refused: asOutsider, missing: () => `hrn:eventcode:${f.agentUrn}:no.such.code`,
  },
  {
    kind: 'app',
    urn: () => `hrn:app:${f.appUrn}`, reader: asOwner, answer: () => ({ kind: 'app', id: f.appId, organizationId: f.orgId }),
    refused: asOutsider, missing: () => `hrn:app:${f.orgUrn}:no-such-app`,
  },
  {
    kind: 'apprun',
    urn: () => `hrn:apprun:${f.appUrn}:${f.runId}`, reader: asOwner,
    answer: () => ({ kind: 'apprun', id: f.runId, organizationId: f.orgId }),
    refused: asOutsider, missing: () => `hrn:apprun:${f.appUrn}:${generateId()}`,
  },
  {
    // #1149: a worker link opens a profile any signed-in user may read, so the caller the gate refuses is anonymous.
    kind: 'worker',
    urn: () => `hrn:worker:${f.appUrn}:${f.workerSlug}`, reader: asOutsider,
    answer: () => ({ kind: 'worker', id: f.workerId, organizationId: f.orgId }),
    refused: anonymous, missing: () => `hrn:worker:${f.appUrn}:no-such-worker`,
  },
];

describe('#6153 resolveUrn: each kind a module above core owns', () => {
  it.each(ROWS.map((r) => [r.kind, r] as const))('%s: the reader it admits gets exactly its answer', async (_k, row) => {
    expect(await resolveUrn(row.urn(), row.reader())).toEqual(row.answer());
  });

  it.each(ROWS.map((r) => [r.kind, r] as const))('%s: a caller its gate refuses gets null', async (_k, row) => {
    expect(await resolveUrn(row.urn(), row.refused())).toBeNull();
  });

  it.each(ROWS.map((r) => [r.kind, r] as const))('%s: a URN naming nothing is the same null, for the reader and the refused caller', async (_k, row) => {
    const refused = await resolveUrn(row.urn(), row.refused());
    expect(await resolveUrn(row.missing(), row.reader())).toEqual(refused);
    expect(await resolveUrn(row.missing(), row.refused())).toEqual(refused);
    expect(refused).toBeNull();
  });
});

describe('#6153 resolveUrn: a PUBLIC Agent', () => {
  it('resolves for a caller with no membership, for an anonymous one and for a member alike', async () => {
    const urn = `hrn:agent:${f.publicAgentUrn}`;
    expect(await resolveUrn(urn, asOutsider())).toEqual({ kind: 'agent', id: f.publicAgentId });
    expect(await resolveUrn(urn, anonymous())).toEqual({ kind: 'agent', id: f.publicAgentId });
    expect(await resolveUrn(urn, asOwner())).toEqual({ kind: 'agent', id: f.publicAgentId });
  });
});

describe('#6153 resolveUrn: a malformed URN of each kind is null for a caller who could read a well-formed one', () => {
  const MALFORMED: Array<[string, () => string[]]> = [
    ['agent', () => [`hrn:agent:${f.orgUrn}`, `hrn:agent:${f.agentUrn}:extra`, `hrn:agent:${f.orgUrn}:Not_A_Slug!`, 'hrn:agent:']],
    ['eventcode', () => [`hrn:eventcode:${f.agentUrn}`, `hrn:eventcode:${f.agentUrn}:${CODE}:extra`, `hrn:eventcode:${f.agentUrn}:Bad Code`, 'hrn:eventcode:']],
    ['app', () => [`hrn:app:${f.orgUrn}`, `hrn:app:${f.appUrn}:extra`, `hrn:app:${f.orgUrn}:Not_A_Slug!`, 'hrn:app:']],
    ['apprun', () => [`hrn:apprun:${f.appUrn}`, `hrn:apprun:${f.appUrn}:${f.runId}:extra`, `hrn:apprun:${f.appUrn}:not an id`, 'hrn:apprun:']],
    ['appkey', () => [`hrn:appkey:${f.appUrn}`, `hrn:appkey:${f.appUrn}:x:extra`, `hrn:appkey:${f.appUrn}:not an id`, 'hrn:appkey:']],
    ['worker', () => [`hrn:worker:${f.appUrn}`, `hrn:worker:${f.appUrn}:${f.workerSlug}:extra`, `hrn:worker:${f.appUrn}:Not_A_Slug!`, 'hrn:worker:']],
    ['agenttask', () => [`hrn:agenttask:${f.appUrn}`, `hrn:agenttask:${f.appUrn}:AT0:extra`, `hrn:agenttask:${f.appUrn}:not a handle`, 'hrn:agenttask:']],
    ['grant', () => [`hrn:grant:${f.appUrn}`, `hrn:grant:${f.appUrn}:x:extra`, `hrn:grant:${f.appUrn}:not an id`, 'hrn:grant:']],
    ['appevent', () => [`hrn:appevent:${f.appUrn}`, `hrn:appevent:${f.appUrn}:x:extra`, `hrn:appevent:${f.appUrn}:not an id`, 'hrn:appevent:']],
    ['aiconf', () => [`hrn:aiconf:org:${f.orgUrn}`, `hrn:aiconf:org:${f.orgUrn}:default:extra`, `hrn:aiconf:org:${f.orgUrn}:Not_A_Name!`, 'hrn:aiconf:']],
  ];
  it.each(MALFORMED)('%s', async (_kind, urns) => {
    for (const urn of urns()) expect(await resolveUrn(urn, asOwner()), urn).toBeNull();
  });
});

describe('#6153 resolveUrn: a `#data` fragment is honoured on apprun alone among these kinds', () => {
  it('apprun#data resolves to the run, tagged', async () => {
    expect(await resolveUrn(`hrn:apprun:${f.appUrn}:${f.runId}#data`, asOwner()))
      .toEqual({ kind: 'apprun', id: f.runId, organizationId: f.orgId, fragment: 'data' });
  });
  it.each(ROWS.filter((r) => r.kind !== 'apprun').map((r) => [r.kind, r] as const))('%s#data is null for the reader of %s', async (_k, row) => {
    expect(await resolveUrn(`${row.urn()}#data`, row.reader())).toBeNull();
  });
  it('apprun with any other fragment is null', async () => {
    expect(await resolveUrn(`hrn:apprun:${f.appUrn}:${f.runId}#other`, asOwner())).toBeNull();
  });
});

describe('#6153 resolveUrn: a type word no kind claims', () => {
  it.each([
    'hrn:nosuchkind:a:b', 'hrn:ticker:a:b:c', 'hrn:constructor:a:b', 'hrn:CONSTRUCTOR:a:b', 'hrn:tostring:a:b', 'hrn:hasownproperty:a:b',
  ])('%s is null, for an owner and for an anonymous caller', async (urn) => {
    expect(await resolveUrn(urn, asOwner())).toBeNull();
    expect(await resolveUrn(urn, anonymous())).toBeNull();
  });
});
