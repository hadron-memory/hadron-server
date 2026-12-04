import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
/**
 * #2022 — prisma/stop-signal-invariants.sql is the single source for the stop-signal facts Prisma cannot model; the
 * migration carries a byte-identical copy and post-push.sql includes the file. Here, the facts no resolver path reaches:
 * the shape, the same-App target, the write-once end, the one open interval and the one open hold.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';

describe('stop-signal-invariants.sql (#2022)', () => {
  it('the migration carries a byte-identical copy, and post-push includes the file', () => {
    const source = readFileSync(new URL('../../../../../prisma/stop-signal-invariants.sql', import.meta.url), 'utf8');
    // #5325 amends the shared file's shape CHECK, so a later migration carries that block: the newest migration that contains the
    // CHECK's own first statement ends with the block verbatim (it carries the block only, never the file's trigger functions:
    // re-creating them would drop the search_path a later migration gave them). The first migration carries the original file.
    const dir = new URL('../../../../../prisma/migrations/', import.meta.url);
    const first = source.split('\n')[0]!;
    const start = source.indexOf('ALTER TABLE team_stop_signals DROP CONSTRAINT IF EXISTS chk_team_stop_signals_shape;');
    const block = source.slice(start, source.indexOf('\n);\n', start) + '\n);\n'.length);
    expect(block).toContain("'app'");
    const carrier = readdirSync(dir).sort().reverse().find((d) => { try { return readFileSync(new URL(`${d}/migration.sql`, dir), 'utf8').includes(block.split('\n')[0]!); } catch { return false; } });
    expect(carrier).toBe('20261127110000_stop_signal_app_scope');
    expect(readFileSync(new URL(`${carrier}/migration.sql`, dir), 'utf8').endsWith(block)).toBe(true);
    // The rest of the file (every trigger function, the same-App and write-once guards, the indexes) is still EXACTLY what the original
    // migration carries: the file and the original migration's tail differ only in the shape CHECK block (and the comment above it).
    // So an edit to a trigger in the shared file that no migration carries fails here, not silently at `migrate deploy`.
    const stripCheck = (text: string): string => {
      const from = text.indexOf('-- cor:agt:090:01 \u2014 a level and a scope');
      const upto = text.indexOf('\n);\n', text.indexOf('ADD CONSTRAINT chk_team_stop_signals_shape CHECK (', from)) + '\n);\n'.length;
      expect(from).toBeGreaterThan(-1);
      return text.slice(0, from) + text.slice(upto);
    };
    const original = readFileSync(new URL('../../../../../prisma/migrations/20261020030000_stop_signals/migration.sql', import.meta.url), 'utf8');
    const originalFile = original.slice(original.indexOf(first));
    expect(originalFile.length).toBeGreaterThan(1000);
    expect(stripCheck(source)).toBe(stripCheck(originalFile));
    expect(readFileSync(new URL('../../../../../prisma/post-push.sql', import.meta.url), 'utf8')).toContain('\\ir stop-signal-invariants.sql');
  });

  describe('constraints', () => {
    let appId: string;
    let otherAppId: string;
    let workerId: string;
    let foreignWorkerId: string;
    let userId: string;
    beforeEach(async () => {
      await cleanDb(db);
      const n = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
      const org = await db.organization.create({ data: { id: generateId(), name: 'si', urn: `si-${n}.com` } });
      userId = (await db.user.create({ data: { id: generateId(), githubId: 96_000 + Math.floor(Math.random() * 1e6), githubUsername: `si-${n}`, roles: ['READER'] } })).id;
      const agent = await db.agent.create({ data: { id: generateId(), name: 'A', organizationId: org.id, urn: `${org.urn}:a` } as never });
      appId = (await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'T', urn: `${org.urn}:t` } })).id;
      otherAppId = (await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'O', urn: `${org.urn}:o` } })).id;
      workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId: agent.id, name: 'W', slug: 'w' } })).id;
      foreignWorkerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: otherAppId, agentId: agent.id, name: 'Z', slug: 'z' } })).id;
    });
    const bad = (p: Promise<unknown>, re: RegExp) => expect(p).rejects.toThrow(re);
    const base = () => ({ id: generateId(), appId, level: 'pause', scope: 'worker', targetWorkerId: workerId, setAt: new Date(), setByUserId: userId });

    it('a closed level and scope, one target of the scope\'s kind, exactly one setter, an until after the set', async () => {
      await bad(db.teamStopSignal.create({ data: { ...base(), level: 'stop' } }), /chk_team_stop_signals_shape/);
      await bad(db.teamStopSignal.create({ data: { ...base(), scope: 'org' } }), /chk_team_stop_signals_shape/);
      await bad(db.teamStopSignal.create({ data: { ...base(), scope: 'host' } }), /chk_team_stop_signals_shape/);
      await bad(db.teamStopSignal.create({ data: { ...base(), setByUserId: null } }), /chk_team_stop_signals_shape/);
      await bad(db.teamStopSignal.create({ data: { ...base(), setByAppKeyId: 'k' } }), /chk_team_stop_signals_shape/);
      const now = new Date();
      await bad(db.teamStopSignal.create({ data: { ...base(), setAt: now, until: now } }), /chk_team_stop_signals_shape/);
      await expect(db.teamStopSignal.create({ data: base() })).resolves.toBeTruthy();
    });

    it('#5325: an app signal names no target at all; a worker or team signal still names one', async () => {
      const app = () => ({ ...base(), scope: 'app', targetWorkerId: null });
      await expect(db.teamStopSignal.create({ data: app() })).resolves.toBeTruthy();
      await bad(db.teamStopSignal.create({ data: { ...app(), targetWorkerId: workerId } }), /chk_team_stop_signals_shape/);
      await bad(db.teamStopSignal.create({ data: { ...app(), targetHostRegistrationId: 'h' } }), /chk_team_stop_signals_shape|foreign key/i);
      await bad(db.teamStopSignal.create({ data: { ...base(), scope: 'team', targetWorkerId: null } }), /chk_team_stop_signals_shape/);
      await bad(db.teamStopSignal.create({ data: { ...base(), scope: 'worker', targetWorkerId: null } }), /chk_team_stop_signals_shape/);
    });

    it('the target belongs to the signal\'s App', async () => {
      await bad(db.teamStopSignal.create({ data: { ...base(), targetWorkerId: foreignWorkerId } }), /is not in the signal's App/);
    });

    it('an end is complete and recorded once; nothing else changes', async () => {
      const s = await db.teamStopSignal.create({ data: base() });
      await bad(db.teamStopSignal.update({ where: { id: s.id }, data: { endedAt: new Date(), endKind: 'lifted' } }), /chk_team_stop_signals_shape/);
      await bad(db.teamStopSignal.update({ where: { id: s.id }, data: { level: 'halt' } }), /only a live signal's end may be recorded, once/);
      await db.teamStopSignal.update({ where: { id: s.id }, data: { endedAt: new Date(), endKind: 'lifted', endedByUserId: userId } });
      await bad(db.teamStopSignal.update({ where: { id: s.id }, data: { endedByUserId: 'someone-else' } }), /only a live signal's end may be recorded, once/);
      // An expiry ends exactly at its until, and names nobody.
      const until = new Date(Date.now() + 60_000);
      const e = await db.teamStopSignal.create({ data: { ...base(), until } });
      await bad(db.teamStopSignal.update({ where: { id: e.id }, data: { endedAt: new Date(), endKind: 'expired' } }), /chk_team_stop_signals_shape/);
      await expect(db.teamStopSignal.update({ where: { id: e.id }, data: { endedAt: until, endKind: 'expired' } })).resolves.toBeTruthy();
    });

    it('one open coverage interval per (signal, worker); one open stop hold per task', async () => {
      const s = await db.teamStopSignal.create({ data: base() });
      const iv = () => db.teamStopCoverage.create({ data: { id: generateId(), appId, signalId: s.id, workerId, enteredAt: new Date() } });
      await iv();
      await bad(iv(), /Unique constraint|team_stop_coverage_open_uniq/);
      const task = await db.agentTask.create({ data: { appId, title: 't', ownerUserId: userId } });
      const hold = () => db.agentTaskStopHold.create({ data: { id: generateId(), appId, taskId: task.id, startedAt: new Date() } });
      await hold();
      await bad(hold(), /Unique constraint|agent_task_stop_holds_open_uniq/);
    });
  });
});
