/**
 * #5757 (cor:agt:050:20, :13) — ONE list of the alarm types whose episode ends on the holder's first activity.
 *
 * The mark writer (`markFirstActivityAfterAlarm`) and the episode reader (`endedAlarmEpisodeInstants`) both take it
 * from `ACTIVITY_ENDED_ALARM_TYPES`. Behaviour is unchanged, so the walk below is green before the refactor; its proof
 * is two mutants: the writer, or the reader, stops using the constant and omits one rule, and the walk goes red.
 * Also pins `touchLiveSession`'s `updateMany` typing (no cast): a `@ts-expect-error` that `tsc --noEmit` checks.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { workerSlugBase } from '../../../platform/lib/workerSlug.js';
import { touchLiveSession } from '../../../platform/lib/sessionActivity.js';
import { ACTIVITY_ENDED_ALARM_TYPES, markFirstActivityAfterAlarm } from './activityMarks.js';
import { STALL_EVENT_TYPE, endedAlarmEpisodeInstants, alarmEpisodeKey } from './stall.js';

const HOUR = 3_600_000;
const ago = (h: number): Date => new Date(Date.now() - h * HOUR);

let appId: string;
let agentId: string;
let userId: string;
let leadId: string;

async function setUpApp(): Promise<void> {
  await cleanDb(db);
  const n = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'am-org', urn: `am-org-${n}.com` } });
  userId = (await db.user.create({ data: { id: generateId(), githubId: 57_571, githubUsername: `am-${n}`, handle: `am-${n}`, roles: ['READER'] } })).id;
  agentId = (await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Team Agent', urn: `am-agent-${n}` } as any })).id;
  appId = (await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team App', urn: `${org.urn}:team` } })).id;
  await db.appAgent.create({ data: { appId, agentId } });
  leadId = (await createWorker('Lead')).id;
}

const createWorker = (name: string) =>
  db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId, name, slug: workerSlugBase(name) } });

/** Pinned here, independently of the production constant: the alarm types whose episode ends on the holder's first activity (cor:agt:050:13, :20). */
const REQUIRED_ACTIVITY_ENDED = ['stall.no-progress', 'stall.owner-unreactive'];

describe('#5757: the production list names exactly the required types (independent pin)', () => {
  it('ACTIVITY_ENDED_ALARM_TYPES is exactly no-progress and owner-unreactive', () => {
    expect([...ACTIVITY_ENDED_ALARM_TYPES].sort()).toEqual([...REQUIRED_ACTIVITY_ENDED].sort());
  });
});

describe('#5757: every alarm type — the writer keeps a mark and the reader ends the episode exactly when the type is required', () => {
  beforeEach(setUpApp);
  for (const [rule, type] of Object.entries(STALL_EVENT_TYPE)) {
    it(`${rule} (${type})`, async () => {
      const inList = REQUIRED_ACTIVITY_ENDED.includes(type);
      const w = await createWorker('Iris');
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
      const marks = await db.$queryRaw<{ delivered_at: Date }[]>`SELECT delivered_at FROM session_activity_marks WHERE session_id = ${sessionId}`;
      expect(marks.length).toBe(inList ? 1 : 0);
      // The stored instant is the delivery's own (naive UTC), not another time.
      if (inList) expect(marks[0].delivered_at.getTime()).toBe(at.getTime());

      // Reader: with a mark at that instant (written directly, so the reader is judged on its own), the episode ends
      // at it exactly when the type is in the list.
      if (!inList) await db.$executeRaw`INSERT INTO session_activity_marks (session_id, delivered_at) VALUES (${sessionId}, ${at.toISOString().replace('Z', '')}::timestamp)`;
      const row = await db.agentTask.findUniqueOrThrow({ where: { id: task.id }, select: { updatedAt: true } });
      const alarm = { appId, taskId: task.id, type, episodeStart, raisedAt: ago(1) };
      const end = (await endedAlarmEpisodeInstants(db, [alarm], new Date())).get(alarmEpisodeKey(task.id, type, episodeStart));
      expect(end).toBeDefined();
      if (inList) expect(end!.getTime()).toBe(at.getTime());
      // Not ended by the mark: the fixed fallback, the task row's own last change.
      else expect(end!.getTime()).toBe(row.updatedAt!.getTime());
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
    const dbWithUpdateCount = (count: number) => ({ session: { updateMany: async () => ({ count }) } });
    expect(await touchLiveSession(dbWithUpdateCount(1), 's')).toBeInstanceOf(Date);
    expect(await touchLiveSession(dbWithUpdateCount(0), 's')).toBeNull();
  });

  it('a rejected update is logged and answers null (never a failure)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failing = { session: { updateMany: async () => { throw new Error('boom'); } } };
    expect(await touchLiveSession(failing, 's')).toBeNull();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
