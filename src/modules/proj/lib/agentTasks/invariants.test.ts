import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
/**
 * #1705 — the database half of the agent-task contract
 * (prisma/agent-task-invariants.sql), tested at the database rather than
 * through the resolvers: the shape CHECK on agent_tasks (cor:agt:050:01) and
 * the append-only trigger on agent_team_events (cor:agt:050:11).
 */

import { readFileSync } from 'fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';

let app: { id: string };
let owner: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  owner = await db.user.create({ data: { id: generateId(), roles: ['READER'] }, select: { id: true } });
  app = await db.app.create({
    data: { id: generateId(), name: 'Inv', urn: `inv-${generateId().toLowerCase()}:team`, ownerUserId: owner.id },
    select: { id: true },
  });
});

async function expectCheckViolation(p: Promise<unknown>, pattern: RegExp) {
  await expect(p).rejects.toThrow(pattern);
}

const task = (data: Record<string, unknown> = {}) =>
  db.agentTask.create({ data: { appId: app.id, title: 'T', ownerUserId: owner.id, ...data } });

const event = (data: Record<string, unknown> = {}) =>
  db.agentTeamEvent.create({ data: { appId: app.id, type: 'task.created', ...data } });

describe('agent-task-invariants.sql', () => {
  // #1754 moved the pin to the latest agent-tasks migration: the file is the
  // source of truth. #3449 splits the event CHECK into its own migration.
  // A future task/append-only change must retarget its block below to the migration
  // carrying that change; this pin does not discover the latest migration automatically.
  it('migrations retain task/append-only invariants and the latest event CHECK matches bootstrap', () => {
    const source = readFileSync(new URL('../../../../../prisma/agent-task-invariants.sql', import.meta.url), 'utf8');
    const original = readFileSync(new URL('../../../../../prisma/migrations/20261012020000_agent_task_backlog_status/migration.sql', import.meta.url), 'utf8');
    const latest = readFileSync(new URL('../../../../../prisma/migrations/20261104180000_app_action_event_codes/migration.sql', import.meta.url), 'utf8');
    const start = source.indexOf('ALTER TABLE agent_team_events DROP CONSTRAINT');
    const end = source.indexOf('-- Append-only');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    expect(original).toContain(source.slice(source.indexOf('ALTER TABLE agent_tasks'), start).trim());
    expect(original.endsWith(source.slice(end))).toBe(true);
    expect(latest.trimEnd().endsWith(source.slice(start, end).trim())).toBe(true);
  });
});

describe('chk_agent_tasks_shape (cor:agt:050:01)', () => {
  it('admits a plain pending task', async () => {
    await expect(task()).resolves.toMatchObject({ status: 'pending' });
  });

  it('exactly one owner', async () => {
    await expectCheckViolation(task({ ownerUserId: null }), /chk_agent_tasks_shape/);
    const w = await workerRow();
    await expectCheckViolation(task({ ownerWorkerId: w }), /chk_agent_tasks_shape/);
  });

  it('at most one assignee, and an assignee carries its assignment time', async () => {
    const w = await workerRow();
    await expectCheckViolation(
      task({ assigneeWorkerId: w, assigneeUserId: owner.id, assignedAt: new Date() }),
      /chk_agent_tasks_shape/,
    );
    await expectCheckViolation(task({ assigneeUserId: owner.id }), /chk_agent_tasks_shape/);
  });

  it('the status vocabulary and per-status timestamps', async () => {
    await expectCheckViolation(task({ status: 'waiting' }), /chk_agent_tasks_shape/);
    await expectCheckViolation(task({ status: 'started' }), /chk_agent_tasks_shape/);
    await expectCheckViolation(task({ startedAt: new Date() }), /chk_agent_tasks_shape/);
    await expectCheckViolation(task({ status: 'cancelled' }), /chk_agent_tasks_shape/);
  });

  it('a result exists only on a finished task, and a finished task has an outcome', async () => {
    await expectCheckViolation(task({ resultOutcome: 'succeeded' }), /chk_agent_tasks_shape/);
    await expectCheckViolation(task({ resultSummary: 'text' }), /chk_agent_tasks_shape/);
    const now = new Date();
    await expectCheckViolation(
      task({ status: 'finished', assigneeUserId: owner.id, assignedAt: now, startedAt: now, finishedAt: now }),
      /chk_agent_tasks_shape/,
    );
    await expect(
      task({ status: 'finished', assigneeUserId: owner.id, assignedAt: now, startedAt: now, finishedAt: now, resultOutcome: 'succeeded' }),
    ).resolves.toMatchObject({ status: 'finished' });
  });

  it('a started or finished task has an assignee', async () => {
    const now = new Date();
    await expectCheckViolation(task({ status: 'started', startedAt: now }), /chk_agent_tasks_shape/);
  });

  it('#1754 (cor:agt:050:02): a backlog task has no assignee, no assignment and no timestamps', async () => {
    await expect(task({ status: 'backlog' })).resolves.toMatchObject({ status: 'backlog' });
    const w = await workerRow();
    await expectCheckViolation(task({ status: 'backlog', assigneeWorkerId: w, assignedAt: new Date() }), /chk_agent_tasks_shape/);
    await expectCheckViolation(task({ status: 'backlog', assigneeUserId: owner.id }), /chk_agent_tasks_shape/);
    await expectCheckViolation(task({ status: 'backlog', assignedAt: new Date() }), /chk_agent_tasks_shape/);
    await expectCheckViolation(task({ status: 'backlog', startedAt: new Date() }), /chk_agent_tasks_shape/);
  });
});

describe('agent_team_events — append-only (cor:agt:050:11)', () => {
  it('refuses an UPDATE of any column but the acknowledgement', async () => {
    const e = await event();
    await expectCheckViolation(
      db.agentTeamEvent.update({ where: { id: e.id }, data: { payload: { tampered: true } } }),
      /append-only/,
    );
    await expectCheckViolation(
      db.$executeRawUnsafe(`UPDATE agent_team_events SET type = 'task.finished' WHERE id = $1`, e.id),
      /append-only/,
    );
  });

  it('refuses a DELETE while the App exists', async () => {
    const e = await event();
    await expectCheckViolation(db.agentTeamEvent.delete({ where: { id: e.id } }), /append-only/);
    expect(await db.agentTeamEvent.count()).toBe(1);
  });

  it('refuses an INSERT that arrives acknowledged', async () => {
    await expectCheckViolation(
      event({ type: 'stall.not-started', severity: 'alarm', acknowledgedAt: new Date(), acknowledgedByUserId: owner.id }),
      /already acknowledged/,
    );
  });

  it('lets an alarm be acknowledged exactly once', async () => {
    const alarm = await event({ type: 'stall.not-started', severity: 'alarm', chain: [{ userId: owner.id }] });
    await db.agentTeamEvent.update({
      where: { id: alarm.id },
      data: { acknowledgedAt: new Date(), acknowledgedByUserId: owner.id },
    });
    await expectCheckViolation(
      db.agentTeamEvent.update({ where: { id: alarm.id }, data: { acknowledgedByUserId: null, acknowledgedByWorkerId: 'w' } }),
      /set once/,
    );
  });

  it('only an alarm carries a chain or an acknowledgement; an acknowledgement names who gave it', async () => {
    await expectCheckViolation(event({ chain: [] }), /chk_agent_team_events_shape/);
    const ordinary = await event();
    await expectCheckViolation(
      db.agentTeamEvent.update({ where: { id: ordinary.id }, data: { acknowledgedAt: new Date(), acknowledgedByUserId: owner.id } }),
      /chk_agent_team_events_shape/,
    );
    const alarm = await event({ type: 'stall.no-progress', severity: 'alarm' });
    await expectCheckViolation(
      db.agentTeamEvent.update({ where: { id: alarm.id }, data: { acknowledgedAt: new Date() } }),
      /chk_agent_team_events_shape/,
    );
  });

  it('holds the type shape and an object payload', async () => {
    await expectCheckViolation(event({ type: 'Task Created' }), /chk_agent_team_events_shape/);
    await expectCheckViolation(event({ payload: ['x'] }), /chk_agent_team_events_shape/);
  });

  it('goes with its App: an App hard delete cascades the stream (the one DELETE the trigger admits)', async () => {
    const t = await task();
    await event({ taskId: t.id });
    await event();
    await db.app.delete({ where: { id: app.id } });
    expect(await db.agentTeamEvent.count()).toBe(0);
    expect(await db.agentTask.count()).toBe(0);
  });
});

async function workerRow(): Promise<string> {
  const agent = await db.agent.create({
    data: { id: generateId(), name: 'A', urn: `a-${generateId().toLowerCase()}`, ownerUserId: owner.id },
    select: { id: true },
  });
  const w = await db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name: 'W', slug: 'w' },
    select: { id: true },
  });
  return w.id;
}

// ── #1706: prisma/agent-task-stall-invariants.sql ─────────────────────────

describe('agent-task-stall-invariants.sql (#1706)', () => {
  it('the latest stall-invariants migration carries a byte-identical copy of the invariants file', () => {
    const source = readFileSync(new URL('../../../../../prisma/agent-task-stall-invariants.sql', import.meta.url), 'utf8');
    const migration = readFileSync(
      new URL('../../../../../prisma/migrations/20261201160000_relaunch_stuck/migration.sql', import.meta.url),
      'utf8',
    );
    // #2200: the constraints are the migration's copy; the partial index below the marker is built by its own
    // CONCURRENTLY migration (one statement per file), so it is not part of this one.
    const [constraints, indexSection] = source.split('\n-- #2200: the escalation');
    expect(migration.endsWith(`${constraints}\n`)).toBe(true);
    const index = readFileSync(
      new URL('../../../../../prisma/migrations/20261023130100_alarm_schedule_open_due_idx/migration.sql', import.meta.url),
      'utf8',
    );
    const statement = (t: string) => t.slice(t.indexOf('CREATE INDEX')).replace(/CONCURRENTLY /, '').trim();
    expect(statement(indexSection)).toBe(statement(index));
    expect(index.match(/;/g)).toHaveLength(1);
  });

  it('#2200: a schedule row is woken or ended, never both', async () => {
    const t = await task();
    const a = await event({ taskId: t.id, type: 'stall.not-started', severity: 'alarm', chain: [{ userId: owner.id }], episodeStart: new Date('2026-10-09T10:00:00Z') });
    const dueAt = new Date('2026-10-09T10:15:00Z');
    await expectCheckViolation(
      db.agentTeamAlarmSchedule.create({ data: { eventId: a.id, chainIndex: 0, dueAt, wokenAt: dueAt, endedAt: dueAt } }),
      /chk_agent_team_alarm_schedule_shape/,
    );
    await expect(db.agentTeamAlarmSchedule.create({ data: { eventId: a.id, chainIndex: 0, dueAt, endedAt: dueAt } })).resolves.toBeTruthy();
    await expectCheckViolation(
      db.agentTeamAlarmSchedule.update({ where: { eventId_chainIndex: { eventId: a.id, chainIndex: 0 } }, data: { wokenAt: dueAt } }),
      /chk_agent_team_alarm_schedule_shape/,
    );
  });

  const alarm = (taskId: string, data: Record<string, unknown> = {}) =>
    event({ taskId, type: 'stall.not-started', severity: 'alarm', chain: [{ userId: owner.id }], episodeStart: new Date('2026-10-09T10:00:00Z'), ...data });

  it('cor:agt:050:13: one alarm per (task, rule, episode start), enforced by the unique key', async () => {
    const t = await task();
    await alarm(t.id);
    await expect(alarm(t.id)).rejects.toThrow(/Unique constraint/);
    // Another rule, or another episode, of the same task is a different key.
    await expect(alarm(t.id, { type: 'stall.no-progress' })).resolves.toBeTruthy();
    await expect(alarm(t.id, { episodeStart: new Date('2026-10-09T11:00:00Z') })).resolves.toBeTruthy();
    // Ordinary events carry no key, and never collide (NULLs are distinct).
    await event({ taskId: t.id });
    await event({ taskId: t.id });
  });

  it('only an alarm on a task, with its chain, carries an episode key', async () => {
    const t = await task();
    const ep = new Date('2026-10-09T10:00:00Z');
    await expectCheckViolation(event({ taskId: t.id, episodeStart: ep }), /chk_agent_team_events_episode/);
    await expectCheckViolation(event({ severity: 'alarm', chain: [], episodeStart: ep }), /chk_agent_team_events_episode/);
    await expectCheckViolation(event({ taskId: t.id, severity: 'alarm', episodeStart: ep }), /chk_agent_team_events_episode/);
  });

  it('the episode key is sealed like the rest of the event (append-only)', async () => {
    const t = await task();
    const a = await alarm(t.id);
    await expect(db.agentTeamEvent.update({ where: { id: a.id }, data: { episodeStart: new Date() } }))
      .rejects.toThrow(/append-only/);
  });

  it('agent_team_alarm_schedule: a chain index, woken no earlier than due; goes with its alarm on an App delete', async () => {
    const t = await task();
    const a = await alarm(t.id);
    const due = new Date('2026-10-09T10:15:00Z');
    await expectCheckViolation(db.agentTeamAlarmSchedule.create({ data: { eventId: a.id, chainIndex: -1, dueAt: due } }), /chk_agent_team_alarm_schedule_shape/);
    await expectCheckViolation(
      db.agentTeamAlarmSchedule.create({ data: { eventId: a.id, chainIndex: 0, dueAt: due, wokenAt: new Date('2026-10-09T10:14:00Z') } }),
      /chk_agent_team_alarm_schedule_shape/,
    );
    await db.agentTeamAlarmSchedule.create({ data: { eventId: a.id, chainIndex: 0, dueAt: due, wokenAt: due } });
    await db.app.delete({ where: { id: app.id } });
    expect(await db.agentTeamAlarmSchedule.count()).toBe(0);
  });

  it('worker_availability (cor:agt:060:02): a reason exactly when unavailable, from the closed set; no `held`', async () => {
    const w = await workerRow();
    const row = (data: Record<string, unknown>) =>
      db.workerAvailability.create({ data: { workerId: w, state: 'unavailable', reason: 'other', setAt: new Date(), setBy: 'holder', ...data } });
    await expectCheckViolation(row({ reason: null }), /chk_worker_availability_shape/);
    await expectCheckViolation(row({ reason: 'held' }), /chk_worker_availability_shape/);
    await expectCheckViolation(row({ state: 'available' }), /chk_worker_availability_shape/);
    await expectCheckViolation(row({ state: 'available', reason: null, until: new Date() }), /chk_worker_availability_shape/);
    await expectCheckViolation(row({ state: 'away' }), /chk_worker_availability_shape/);
    await expectCheckViolation(row({ setBy: 'coordinator' }), /chk_worker_availability_shape/);
    await expect(row({ reason: 'stalled', setBy: 'stall-rule' })).resolves.toBeTruthy();
  });

  it('worker_availability (#1766): `lapse` is a setter, for the record a passed until left available', async () => {
    const w = await workerRow();
    await expect(
      db.workerAvailability.create({ data: { workerId: w, state: 'available', setAt: new Date(), setBy: 'lapse' } }),
    ).resolves.toBeTruthy();
  });

  it('worker_availability (#1759): `reports-to` is a setter, for the stall mark the reports-to worker cleared', async () => {
    const w = await workerRow();
    await expect(
      db.workerAvailability.create({ data: { workerId: w, state: 'available', setAt: new Date(), setBy: 'reports-to' } }),
    ).resolves.toBeTruthy();
  });

  it('model_family_availability (cor:agt:060:03): a lowercase family token and the same state shape', async () => {
    const row = (data: Record<string, unknown>) =>
      db.modelFamilyAvailability.create({ data: { appId: app.id, family: 'claude', state: 'unavailable', reason: 'other', setAt: new Date(), ...data } });
    await expectCheckViolation(row({ family: 'Claude' }), /chk_model_family_availability_shape/);
    await expectCheckViolation(row({ reason: null }), /chk_model_family_availability_shape/);
    await expect(row({})).resolves.toBeTruthy();
  });

  it('agent_task_stall_schedule: 1 to 10080 minutes, or NULL for the default', async () => {
    const row = (data: Record<string, unknown>) => db.agentTaskStallSchedule.create({ data: { appId: app.id, ...data } });
    await expectCheckViolation(row({ notStartedMinutes: 0 }), /chk_agent_task_stall_schedule_range/);
    await expectCheckViolation(row({ assignmentMinutes: 10_081 }), /chk_agent_task_stall_schedule_range/);
    await expect(row({ noProgressMinutes: 90 })).resolves.toBeTruthy();
  });
});

// ── #1707: prisma/agent-task-matching-invariants.sql ──────────────────────

describe('agent-task-matching-invariants.sql (#1707)', () => {
  it('the matching-invariants migrations (#1709, then the open-task limit) carry a byte-identical copy of the invariants file', () => {
    const source = readFileSync(new URL('../../../../../prisma/agent-task-matching-invariants.sql', import.meta.url), 'utf8');
    // The file up to the open-task-limit section is the #1709 migration's copy; the section is the open-task-limit
    // migration's copy. That migration re-creates nothing else: a CREATE OR REPLACE FUNCTION there would reset the
    // search_path the #5096 guard migrations pinned on this file's functions.
    const marker = "\n-- An Agent's open-task limit";
    const at = source.indexOf(marker);
    expect(at).toBeGreaterThan(-1);
    expect(source.lastIndexOf(marker)).toBe(at);
    const [head, section] = [source.slice(0, at), source.slice(at + 1)];
    const hostWorktrees = readFileSync(
      new URL('../../../../../prisma/migrations/20261014010000_host_registration_worktrees/migration.sql', import.meta.url),
      'utf8',
    );
    const openTaskLimit = readFileSync(
      new URL('../../../../../prisma/migrations/20261201100000_agent_open_task_limit/migration.sql', import.meta.url),
      'utf8',
    );
    expect(hostWorktrees.endsWith(head)).toBe(true);
    expect(openTaskLimit.endsWith(section)).toBe(true);
    expect(openTaskLimit).not.toMatch(/CREATE (OR REPLACE )?(FUNCTION|TRIGGER)/);
  });

  it('sessions.family (cor:agt:060:04): a lowercase family token, or NULL', async () => {
    await expectCheckViolation(db.session.create({ data: { id: generateId(), family: 'Claude' } }), /chk_sessions_family/);
    await expect(db.session.create({ data: { id: generateId(), family: 'glm' } })).resolves.toBeTruthy();
    await expect(db.session.create({ data: { id: generateId() } })).resolves.toBeTruthy();
  });

  const registration = (data: Record<string, unknown> = {}) =>
    db.hostRegistration.create({
      data: { appId: app.id, hostId: 'orca1', label: 'orca1', pollIntervalSeconds: 60, refreshedAt: new Date(), ...data },
    });

  it('host_registrations (cor:agt:070:01): a host token, a 1–128 character label, a 1–86400 s poll interval', async () => {
    await expectCheckViolation(registration({ hostId: 'has space' }), /chk_host_registrations_shape/);
    await expectCheckViolation(registration({ label: '' }), /chk_host_registrations_shape/);
    await expectCheckViolation(registration({ pollIntervalSeconds: 0 }), /chk_host_registrations_shape/);
    await expectCheckViolation(registration({ pollIntervalSeconds: 86_401 }), /chk_host_registrations_shape/);
    await expect(registration()).resolves.toBeTruthy();
    await expect(registration()).rejects.toThrow(/Unique constraint/);
  });

  it('host_registration_workers: a family token, and only a worker of the registration\'s own App', async () => {
    const agent = await db.agent.create({ data: { id: generateId(), name: 'A', urn: `inv-agent-${generateId().toLowerCase()}`, ownerUserId: owner.id } });
    const other = await db.app.create({
      data: { id: generateId(), name: 'Other', urn: `inv-${generateId().toLowerCase()}:team`, ownerUserId: owner.id },
    });
    const mine = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Kit', slug: 'kit' } });
    const theirs = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: other.id, agentId: agent.id, name: 'Zed', slug: 'zed' } });
    const r = await registration();
    await expectCheckViolation(
      db.hostRegistrationWorker.create({ data: { registrationId: r.id, workerId: mine.id, family: 'Codex' } }),
      /chk_host_registration_workers_family/,
    );
    await expectCheckViolation(
      db.hostRegistrationWorker.create({ data: { registrationId: r.id, workerId: theirs.id, family: 'codex' } }),
      /chk_host_registration_workers_same_app|not in the registration's App/,
    );
    await expect(db.hostRegistrationWorker.create({ data: { registrationId: r.id, workerId: mine.id, family: 'codex' } })).resolves.toBeTruthy();
    // Moving a row to another App's worker is refused the same way.
    await expectCheckViolation(
      db.hostRegistrationWorker.update({ where: { registrationId_workerId: { registrationId: r.id, workerId: mine.id } }, data: { workerId: theirs.id } }),
      /chk_host_registration_workers_same_app|not in the registration's App/,
    );
  });
});

// #2666: the forward-only migration and push path enforce the same AT0 rule.
describe('task-number SQL parity (#2666)', () => {
  it('the new migration carries the exact AT0 preflight and CHECK from current invariants', () => {
    const source = readFileSync(new URL('../../../../../prisma/agent-task-number-invariants.sql', import.meta.url), 'utf8');
    const zero = '-- #2666:' + source.split('-- #2666:')[1];
    const migration = readFileSync(new URL('../../../../../prisma/migrations/20261029010000_agent_task_zero_backlog/migration.sql', import.meta.url), 'utf8');
    expect(migration).toBe(zero);
  });
  it('post-push reuses the original numbering backfill before applying NOT NULL', () => {
    const original = readFileSync(new URL('../../../../../prisma/migrations/20261027100000_agent_task_number/migration.sql', import.meta.url), 'utf8');
    const start = original.indexOf('-- AT0,');
    const end = original.indexOf('-- #2553 (Task Management T12): the hierarchical task handle AT<n>(.<n>)* —');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const backfill = original.slice(start, end);
    expect(backfill).toContain('CREATE TEMP TABLE _agent_task_walk');
    expect(backfill).toContain('RAISE EXCEPTION');
    const pushBackfill = readFileSync(new URL('../../../../../prisma/agent-task-number-backfill.sql', import.meta.url), 'utf8');
    expect(pushBackfill).toContain(backfill);
    const push = readFileSync(new URL('../../../../../prisma/post-push.sql', import.meta.url), 'utf8');
    expect(push.indexOf('\\ir agent-task-number-backfill.sql')).toBeLessThan(push.indexOf('\\ir agent-task-number-invariants.sql'));
  });
});

// #4856: the end-conditions CHECK, one expression shared by post-push (validated) and the migrations, which add it NOT
// VALID and validate it alone so no scan of agent_tasks blocks writes (#2944, #5077 precedent).
describe('task end-conditions SQL parity (#4856)', () => {
  const read = (path: string) => readFileSync(new URL(`../../../../../prisma/${path}`, import.meta.url), 'utf8');
  const checkOf = (sql: string) => /ADD CONSTRAINT chk_agent_tasks_end_conditions CHECK \(([\s\S]*?)\n\)/.exec(sql)?.[1];
  it('the migration adds the invariants file\'s CHECK expression NOT VALID, and post-push includes the file', () => {
    const source = read('agent-task-end-conditions-invariants.sql');
    const migration = read('migrations/20261202190000_agent_task_end_conditions/migration.sql');
    expect(checkOf(source)).toBeTruthy();
    expect(checkOf(migration)).toBe(checkOf(source));
    expect(migration).toMatch(/\n\) NOT VALID;\n$/);
    expect(source).not.toContain('NOT VALID');
    expect(read('post-push.sql')).toContain('\\ir agent-task-end-conditions-invariants.sql');
  });
  it('the next migration validates it, alone', () => {
    const validate = read('migrations/20261202190100_agent_task_end_conditions_validate/migration.sql');
    expect(validate.split('\n').filter((l) => l.trim() && !l.startsWith('--'))).toEqual([
      'ALTER TABLE "agent_tasks" VALIDATE CONSTRAINT "chk_agent_tasks_end_conditions";',
    ]);
  });
});

// #2651: the hand-back columns' CHECK, one source shared with its migration.
describe('task hand-back SQL parity (#2651)', () => {
  it('the hand-back migration carries a byte-identical copy of the invariants file', () => {
    const source = readFileSync(new URL('../../../../../prisma/agent-task-hand-back-invariants.sql', import.meta.url), 'utf8');
    const migration = readFileSync(new URL('../../../../../prisma/migrations/20261101090000_agent_task_hand_back/migration.sql', import.meta.url), 'utf8');
    expect(migration.endsWith(source)).toBe(true);
  });

  it('the CHECK refuses a code outside the set, text over 2,000 characters, empty text, and a partial row', async () => {
    const org = await db.organization.create({ data: { name: 'hb-sql', urn: `hb-sql-${Date.now()}.example` } });
    const app = await db.app.create({ data: { organizationId: org.id, name: 'A', urn: `${org.urn}:a` } });
    const u = await db.user.create({ data: { githubId: 2_651_900 + Math.floor(Math.random() * 1000), githubUsername: `hb-sql-${Date.now()}`, roles: ['READER'] } });
    const t = await db.agentTask.create({ data: { appId: app.id, title: 'T', ownerUserId: u.id } });
    const set = (data: Record<string, unknown>) => db.agentTask.update({ where: { id: t.id }, data });
    const now = new Date();
    await expect(set({ handBackReasonCode: 'bored', handedBackAt: now })).rejects.toThrow(/chk_agent_tasks_hand_back/);
    await expect(set({ handBackReasonCode: 'refused', handBackReasonText: 'x'.repeat(2001), handedBackAt: now })).rejects.toThrow(/chk_agent_tasks_hand_back/);
    await expect(set({ handBackReasonCode: 'refused', handBackReasonText: '', handedBackAt: now })).rejects.toThrow(/chk_agent_tasks_hand_back/);
    await expect(set({ handBackReasonCode: 'refused' })).rejects.toThrow(/chk_agent_tasks_hand_back/);
    await expect(set({ handBackReasonText: 'why', handedBackAt: now })).rejects.toThrow(/chk_agent_tasks_hand_back/);
    await set({ handBackReasonCode: 'refused', handBackReasonText: 'y'.repeat(2000), handedBackAt: now });
  });
});

// #6054: the rejection columns use the same closed reason vocabulary as hand-back.
describe('task rejection SQL parity (#6054)', () => {
  it('the migration ends with the canonical invariant', () => {
    const source = readFileSync(new URL('../../../../../prisma/agent-task-rejection-invariants.sql', import.meta.url), 'utf8');
    const migration = readFileSync(new URL('../../../../../prisma/migrations/20261207120000_agent_task_rejection/migration.sql', import.meta.url), 'utf8');
    expect(migration.endsWith(source)).toBe(true);
  });
  it('rejects invalid codes, text and partial records', async () => {
    const org = await db.organization.create({ data: { name: 'reject-sql', urn: `reject-sql-${Date.now()}.example` } });
    const app = await db.app.create({ data: { organizationId: org.id, name: 'A', urn: `${org.urn}:a` } });
    const u = await db.user.create({ data: { githubId: 7_000_000 + Math.floor(Math.random() * 1_000_000), roles: ['READER'] } });
    const t = await db.agentTask.create({ data: { appId: app.id, title: 'T', ownerUserId: u.id } });
    const set = (data: Record<string, unknown>) => db.agentTask.update({ where: { id: t.id }, data });
    const now = new Date();
    await expect(set({ rejectionReasonCode: 'bored', rejectedAt: now })).rejects.toThrow(/chk_agent_tasks_rejection/);
    await expect(set({ rejectionReasonCode: 'refused', rejectionReasonText: '', rejectedAt: now })).rejects.toThrow(/chk_agent_tasks_rejection/);
    await expect(set({ rejectionReasonCode: 'refused', rejectionReasonText: 'x'.repeat(2001), rejectedAt: now })).rejects.toThrow(/chk_agent_tasks_rejection/);
    await expect(set({ rejectionReasonCode: 'refused' })).rejects.toThrow(/chk_agent_tasks_rejection/);
    await set({ rejectionReasonCode: 'refused', rejectionReasonText: 'x'.repeat(2000), rejectedAt: now });
  });
});

// #2649: the references column's CHECK, one source shared with its migration.
describe('task references SQL parity (#2649)', () => {
  it('the references migration carries a byte-identical copy of the invariants file', () => {
    const source = readFileSync(new URL('../../../../../prisma/agent-task-references-invariants.sql', import.meta.url), 'utf8');
    const migration = readFileSync(new URL('../../../../../prisma/migrations/20261101120000_agent_task_references/migration.sql', import.meta.url), 'utf8');
    expect(migration.endsWith(source)).toBe(true);
  });
});

// #3125 S2: the external id's CHECK and partial unique index, one source shared with its migration.
describe('task external id SQL parity (#3125 S2)', () => {
  it('the newest external id migration (#4217) carries a byte-identical copy of the invariants file', () => {
    const source = readFileSync(new URL('../../../../../prisma/agent-task-external-id-invariants.sql', import.meta.url), 'utf8');
    const migration = readFileSync(new URL('../../../../../prisma/migrations/20261117400000_agent_task_external_id_active/migration.sql', import.meta.url), 'utf8');
    expect(migration.endsWith(source)).toBe(true);
  });
});
