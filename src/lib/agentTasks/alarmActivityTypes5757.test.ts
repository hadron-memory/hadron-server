/**
 * #5757 (cor:agt:050:20, :13) — ONE list of the alarm types whose episode ends on the holder's first activity.
 *
 * The mark writer (`markFirstActivityAfterAlarm`) and the episode reader (`endedAlarmEpisodeInstants`) both take it
 * from `ACTIVITY_ENDED_ALARM_TYPES`. Behaviour is unchanged, so the walk below is green before the refactor; its proof
 * is two mutants: the writer, or the reader, stops using the constant and omits one rule, and the walk goes red.
 * Also pins `touchLiveSession`'s `updateMany` typing (no cast): a `@ts-expect-error` that `tsc --noEmit` checks.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../integrations/db/client.js';
import { cleanDb } from '../../test/helpers.js';
import { generateId } from '../id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../workerSignature.js';
import { workerSlugBase } from '../workerSlug.js';
import { touchLiveSession } from '../sessionActivity.js';
import { ACTIVITY_ENDED_ALARM_TYPES, markFirstActivityAfterAlarm } from './activityMarks.js';
import { STALL_EVENT_TYPE, endedAlarmEpisodeInstants, alarmEpisodeKey } from './stall.js';

const HOUR = 3_600_000;
const ago = (h: number): Date => new Date(Date.now() - h * HOUR);

let appId: string;
let agentId: string;
let userId: string;
let leadId: string;

beforeEach(async () => {
  await cleanDb(db);
  const n = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'am-org', urn: `am-org-${n}.com` } });
  userId = (await db.user.create({ data: { id: generateId(), githubId: 57_571, githubUsername: `am-${n}`, handle: `am-${n}`, roles: ['READER'] } })).id;
  agentId = (await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Team Agent', urn: `am-agent-${n}` } as any })).id;
  appId = (await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team App', urn: `${org.urn}:team` } })).id;
  await db.appAgent.create({ data: { appId, agentId } });
  leadId = (await worker('Lead')).id;
});

const worker = (name: string) =>
  db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId, name, slug: workerSlugBase(name) } });

describe('#5757: every alarm type — the writer keeps a mark and the reader ends the episode exactly when the type is in the constant', () => {
  for (const [rule, type] of Object.entries(STALL_EVENT_TYPE)) {
    it(`${rule} (${type})`, async () => {
      const inList = (ACTIVITY_ENDED_ALARM_TYPES as readonly string[]).includes(type);
      const w = await worker('Iris');
      const sessionId = generateId();
      await db.session.create({ data: { id: sessionId, appId, userId, agentId, workerId: w.id, startedAt: ago(5), updatedAt: ago(2) } });
      const task = await db.agentTask.create({
        data: { appId, title: 'T', ownerWorkerId: leadId, assigneeWorkerId: w.id, assignedAt: ago(4), startedAt: ago(4), status: 'started', closeSessionWhenDone: false },
      });
      const episodeStart = ago(1.5);
      await db.agentTeamEvent.create({ data: { appId, taskId: task.id, type, severity: 'alarm', episodeStart, createdAt: ago(1), chain: [] } });

      // Writer: a delivery half an hour ago keeps its instant exactly when the type is in the list.
      const at = ago(0.5);
      await markFirstActivityAfterAlarm(db, sessionId, at);
      const marks = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM session_activity_marks WHERE session_id = ${sessionId}`;
      expect(Number(marks[0].n)).toBe(inList ? 1 : 0);

      // Reader: with a mark at that instant (written directly, so the reader is judged on its own), the episode ends
      // at it exactly when the type is in the list.
      if (!inList) await db.$executeRaw`INSERT INTO session_activity_marks (session_id, delivered_at) VALUES (${sessionId}, ${at.toISOString().replace('Z', '')}::timestamp)`;
      const alarm = { appId, taskId: task.id, type, episodeStart, raisedAt: ago(1) };
      const end = (await endedAlarmEpisodeInstants(db, [alarm], new Date())).get(alarmEpisodeKey(task.id, type, episodeStart));
      expect(end).toBeDefined();
      if (inList) expect(end!.getTime()).toBe(at.getTime());
      else expect(end!.getTime()).not.toBe(at.getTime());
    });
  }
});

describe('#5757: touchLiveSession types updateMany as the count payload', () => {
  it('a double whose updateMany resolves to a number is a type error (checked by tsc)', async () => {
    // @ts-expect-error updateMany must resolve to { count: number }, not a bare number
    const bad: Parameters<typeof touchLiveSession>[0] = { session: { updateMany: async () => 1 } };
    expect(bad).toBeDefined();
  });

  it('writes: a count of 1 answers the instant, 0 answers null', async () => {
    const mk = (count: number) => ({ session: { updateMany: async () => ({ count }) } });
    expect(await touchLiveSession(mk(1), 's')).toBeInstanceOf(Date);
    expect(await touchLiveSession(mk(0), 's')).toBeNull();
  });
});
