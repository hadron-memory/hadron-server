/**
 * #5142 — five mutations refuse an Agent with no system memory with the typed AGENT_HAS_NO_SYSTEM_MEMORY, the code
 * agentRevisions answers for the same state (#5110) and repairAgentSystemMemory uses.
 *
 * Every Agent owns a system memory from creation (hrn:node:hadronmemory.com:specs:cor:dmo:050:01), so the state is a
 * broken invariant, not a product path; the refusal is defensive. A bare Error is masked on the wire as
 * INTERNAL_SERVER_ERROR, so these run through the executor with the real formatError: a direct resolver call never
 * sees the mask.
 *
 * Gate conditions (Victor's FIT, #5142): each refusal stays after the caller's gate, so a caller the gate refuses gets
 * the same answer with or without the system memory (cor:dmo:050:23), and before any write.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { buildSchema } from 'graphql';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { formatGraphQLError } from '../../../../../composition/api/graphql/formatError.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const server = new ApolloServer<Context>({ typeDefs, resolvers: resolvers as never, formatError: formatGraphQLError, includeStacktraceInErrorResponses: false });

let manager: { id: string };
let reader: { id: string };
let contributor: { id: string };
let outsider: { id: string };
let agent: { id: string; systemMemoryId: string | null };
let appId: string;

const REV = 'revisions:rev-1';

/** The four revision mutations and startChat, each as one operation on the wire. */
const OPS: Record<string, () => { query: string; variables: Record<string, unknown> }> = {
  createRevision: () => ({ query: 'mutation($a: ID!){ createRevision(agentRef: $a){ revisionLoc } }', variables: { a: agent.id } }),
  deleteAgentRevision: () => ({ query: 'mutation($a: ID!, $l: String!){ deleteAgentRevision(agentRef: $a, revisionLoc: $l){ revisionLoc } }', variables: { a: agent.id, l: REV } }),
  publishRevision: () => ({ query: 'mutation($a: ID!, $l: String!){ publishRevision(agentRef: $a, revisionLoc: $l){ revisionLoc } }', variables: { a: agent.id, l: REV } }),
  restoreRevision: () => ({ query: 'mutation($a: ID!, $l: String!){ restoreRevision(agentRef: $a, revisionLoc: $l){ revisionLoc } }', variables: { a: agent.id, l: REV } }),
  startChat: () => ({ query: 'mutation($a: ID!, $p: ID){ startChat(agentRef: $a, appRef: $p){ chatId } }', variables: { a: agent.id, p: appId } }),
};
const NAMES = Object.keys(OPS);

async function wireError(op: string, userId: string | undefined) {
  const r = await server.executeOperation(OPS[op](), { contextValue: { db, roles: userId ? ['READER'] : [], userId } as Context });
  if (r.body.kind !== 'single') throw new Error('expected a single result');
  const { errors } = r.body.singleResult;
  expect(errors).toHaveLength(1);
  return { message: errors![0].message, extensions: errors![0].extensions };
}

const dropSystemMemory = () => db.agent.update({ where: { id: agent.id }, data: { systemMemoryId: null } });

/**
 * Everything a refused call could have written: nodes, subscriptions, the Agent's pin. Complete for startChat: its refusal is
 * raised before the subscription and chat-node writes (resolvers.mutation.chat.ts).
 */
const writeState = async () => ({
  nodes: await db.node.count(),
  subscriptions: await db.agentSubscription.count({ where: { agentId: agent.id } }),
  pin: (await db.agent.findUniqueOrThrow({ where: { id: agent.id }, select: { publishedRevisionLoc: true } })).publishedRevisionLoc,
});

beforeEach(async () => {
  await cleanDb(db);
  const user = (n: number, name: string) => db.user.create({ data: { githubId: n, githubUsername: name, roles: ['READER'] } });
  manager = await user(85142, 'nsm5142-mgr');
  reader = await user(85143, 'nsm5142-reader');
  outsider = await user(85144, 'nsm5142-out');
  contributor = await user(85145, 'nsm5142-contrib');
  const org = await db.organization.create({ data: { id: generateId(), name: 'nsm5142', urn: 'nsm5142' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: reader.id, role: 'READER' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: contributor.id, role: 'CONTRIBUTOR' } });
  agent = await resolvers.Mutation.createAgent({}, { orgRef: org.id, name: 'agent-5142', visibility: 'ORGANIZATION' }, { db, roles: ['READER'], userId: manager.id } as Context);
  expect(agent.systemMemoryId).toBeTruthy();
  // #5394: a chat start names its App; this one installs the Agent and the manager takes part in it.
  appId = (await db.app.create({ data: { id: generateId(), name: 'app-5142', urn: 'nsm5142:app-5142', organizationId: org.id, appAgents: { create: { agentId: agent.id } }, members: { create: { userId: manager.id, role: 'member' } } } })).id;
  await serveEveryAgent(db);
});

describe('#5142: no system memory is a typed refusal on the wire, and writes nothing', () => {
  it.each(NAMES)('%s answers the manager AGENT_HAS_NO_SYSTEM_MEMORY with the agentId, not the masked server fault', async (op) => {
    await dropSystemMemory();
    const before = await writeState();
    const e = await wireError(op, manager.id);
    expect(e.extensions).toEqual({ code: 'AGENT_HAS_NO_SYSTEM_MEMORY', agentId: agent.id });
    expect(e.message).toBe('Agent has no system memory');
    expect(await writeState()).toEqual(before);
  });

  it('deleteAgentRevision\'s SDL lists the code with its other refusals', () => {
    const doc = buildSchema(typeDefs as unknown as string, { assumeValid: true }).getMutationType()!.getFields().deleteAgentRevision.description ?? '';
    for (const code of ['AGENT_HAS_NO_SYSTEM_MEMORY', 'REVISION_PUBLISHED', 'REVISION_ONLY']) expect(doc).toContain(code);
  });
});

describe('#5142: the code is reached only past the gate (cor:dmo:050:23)', () => {
  // The four revision mutations gate on ADMIN; a READER and a CONTRIBUTOR (the role just below) are refused there.
  it.each(NAMES.filter((n) => n !== 'startChat').flatMap((op) => [[op, 'reader'], [op, 'contributor']]))(
    '%s: a %s who does not manage the Agent gets the same refusal with or without the system memory',
    async (op, who) => {
      const id = who === 'reader' ? reader.id : contributor.id;
      const before = await wireError(op, id);
      expect(before.extensions?.code).toBe('FORBIDDEN');
      await dropSystemMemory();
      expect(await wireError(op, id)).toEqual(before);
    },
  );

  // The outsider below is refused by identifyChatApp (not in the App) before the Agent is resolved, so it never reaches
  // canChatWithAgent. This caller passes App identification (a member of an App of her own) and is refused by the chat
  // gate itself, so moving the refusal above that gate is caught.
  it('startChat: a caller past App identification whose App does not install the Agent gets the same not-found answer', async () => {
    const own = await db.organization.create({ data: { id: generateId(), name: 'nsm5142-other', urn: 'nsm5142-other' } });
    const otherApp = (await db.app.create({ data: { id: generateId(), name: 'app-5142-other', urn: 'nsm5142-other:app-5142-other', organizationId: own.id, members: { create: { userId: outsider.id, role: 'member' } } } })).id;
    const call = () => server.executeOperation(
      { query: 'mutation($a: ID!, $p: ID){ startChat(agentRef: $a, appRef: $p){ chatId } }', variables: { a: agent.id, p: otherApp } },
      { contextValue: { db, roles: ['READER'], userId: outsider.id } as Context },
    ).then((r) => (r.body.kind === 'single' ? r.body.singleResult.errors?.map((e) => ({ message: e.message, extensions: e.extensions })) : null));
    const before = await call();
    expect(before?.[0]?.extensions?.code).toBe('AGENT_NOT_FOUND');
    await dropSystemMemory();
    expect(await call()).toEqual(before);
  });

  it.each(NAMES)('%s: an outsider gets the not-found answer with or without the system memory', async (op) => {
    const before = await wireError(op, outsider.id);
    expect(before.extensions?.code).toBe('AGENT_NOT_FOUND');
    await dropSystemMemory();
    expect(await wireError(op, outsider.id)).toEqual(before);
  });
});
