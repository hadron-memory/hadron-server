/**
 * #5606 (S1 of #1443) — the run tool `team_chat_read` delivers messages and
 * records no node read event.
 *
 * RED on main: the read records one `read` usage event per delivered message
 * (unattributed — the run principal carries no session). GREEN by design: the
 * run principal never carries a sessionId, so nothing was session-attributed
 * and liveness is unaffected either way (Vera's FIT 1 parity: no change).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../workerSignature.js';
import { runContext } from '../../../jobs/appRunDeps.js';
import { ensureChannelWithRoot } from '../../channels.js';
import { appendChatMessage } from '../../chatRoot.js';
import { getMemoryEncryptionInfo } from '../../../../core/lib/nodeCrypto.js';
import { drainNodeUsage } from '../../../../analytics/lib/usageRecorder.js';
import { resolvers } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { teamChatRead } from './teamChatTools.js';
import type { AppRun } from '../../../../../generated/prisma/index.js';
import type { RunToolContext } from './types.js';
import { testRunAgentId } from '../../../test/runAgent.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;

let org: { id: string; urn: string };
let app: { id: string };
let agentId: string;
let manager: { id: string };
let member: { id: string };
let channel: { id: string; memoryId: string; loc: string; chatRootNodeId: string };

type Out = { source: string; messages: Array<{ seq: number }>; nextSinceSeq: number; hasMore: boolean };
const run_ = async (c: RunToolContext, args: Record<string, unknown> = {}) => (await teamChatRead.execute(c, args)) as Out;

async function say(c: typeof channel, body: string) {
  const enc = await getMemoryEncryptionInfo(db, c.memoryId);
  return appendChatMessage(db, { id: c.chatRootNodeId, memoryId: c.memoryId, loc: c.loc }, enc, async ({ tx, seq, msgNum }) =>
    tx.node.create({
      data: {
        id: generateId(), memoryId: c.memoryId, loc: `${c.loc}:messages:${msgNum}`, name: msgNum, nodeType: 'chat-message', seq,
        messageChannelId: c.id, content: body, data: { authorUserId: manager.id, authorName: 'manager', mentions: [] },
      } as never,
    }), { asChannel: true });
}

async function mintRun(extra: Record<string, unknown> = {}): Promise<AppRun> {
  return db.appRun.create({
    data: { id: generateId(), organizationId: org.id, appId: app.id, agentId: await testRunAgentId(db, org.id, app.id), triggerKind: 'MANUAL', entryNodeUrn: 'tcu::mem::flow:entry', status: 'RUNNING', ...extra },
  });
}
const toolCtx = (run: AppRun): RunToolContext => ({ log: vi.fn(), db, run, principal: runContext(db, run) });

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'tcu', urn: `tcu-${n}.example` }, select: { id: true, urn: true } });
  manager = await db.user.create({ data: { githubId: 96_000_000 + n, githubUsername: `tcu-m-${n}`, roles: ['READER'] }, select: { id: true } });
  member = await db.user.create({ data: { githubId: 96_100_000 + n, githubUsername: `tcu-u-${n}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, { db, userId: manager.id, roles: ['READER'] })).id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true } });
  await db.appAgent.create({ data: { appId: app.id, agentId } });
  await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
  const team = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agentId } as never });
  const made = await ensureChannelWithRoot(db, { memoryId: team.id, loc: 'chats:team', name: 'team', createdBy: manager.id });
  channel = { id: made.channel.id, memoryId: team.id, loc: 'chats:team', chatRootNodeId: made.rootId };
});

describe('#5606 the run tool records no read event (RED on main)', () => {
  it('team_chat_read delivers the team chat and records 0 read events', async () => {
    await say(channel, 'one');
    await say(channel, 'two');
    const run = await mintRun({ userId: member.id });

    const out = await run_(toolCtx(run));
    expect(out.source).toBe('chat');
    expect(out.messages).toHaveLength(2);

    await drainNodeUsage(db);
    expect(await db.usageEvent.findMany({ where: { type: 'read' } })).toEqual([]);
  });

  it('team_chat_read delivers a named Channel and records 0 read events', async () => {
    await say(channel, 'hello channel');
    const run = await mintRun({ userId: member.id });

    const out = await run_(toolCtx(run), { channelRef: channel.id });
    expect(out.source).toBe('chat');
    expect(out.messages).toHaveLength(1);

    await drainNodeUsage(db);
    expect(await db.usageEvent.findMany({ where: { type: 'read' } })).toEqual([]);
  });
});

describe('#5606 what must NOT move (guards, green on main)', () => {
  it('the run principal carries no sessionId — chat reads were never session-attributed', () => {
    const principal = runContext(db, { id: 'r1', appId: app.id, userId: member.id, organizationId: org.id } as AppRun);
    expect(principal.sessionId).toBeUndefined();
  });
});
