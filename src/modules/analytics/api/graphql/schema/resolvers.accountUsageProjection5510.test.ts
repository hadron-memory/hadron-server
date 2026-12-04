/**
 * #5510 (F6, Charles) — Query.accountUsageProjection reflects the #5507 rules end to end: a jump is used and not burned, and a fall
 * restarts the series. The arithmetic is pinned in `src/modules/analytics/lib/accountUsage/projection5507.test.ts` and `projection5510.test.ts`; the
 * resolver path (history read, parse, project) had only the confidence downgrade covered.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { JUMP_MIN_RISE_PCT } from '../../../lib/accountUsage/projection.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const Q = resolvers.Query as any;
afterAll(async () => { await cleanDb(db); });
const MIN = 60_000;
const HOUR = 60 * MIN;
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] });

let app: { id: string };
let teamMemoryId: string;
let member: { id: string };

beforeAll(() => undefined);
/**
 * #5675 item 2: every unique value of the fixture (the organization's urn, the member's githubId and username) comes from this
 * one per-run counter, never from Math.random, so no two fixtures in a run can share a githubId (P2002, as in #3216 and #5364).
 * Each run has its own database clone, so a counter per run is enough.
 */
let fixtureSeq = 5_510_000;
/** The fixture: an organization, its member, a team App and its shared memory. */
async function buildAccountFixture() {
  const n = ++fixtureSeq;
  const org = await db.organization.create({ data: { id: generateId(), name: 'AU', urn: `au5510-${n}.example` } });
  const member = await db.user.create({ data: { id: generateId(), githubId: 700_000 + n, githubUsername: `au5510-${n}`, roles: ['READER'] } });
  const agentId = (await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team`, visibility: 'ORGANIZATION' } })).id;
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true } });
  await db.appAgent.create({ data: { appId: app.id, agentId } });
  await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
  const teamMemoryId = (await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agentId } })).id;
  return { app, member, teamMemoryId };
}
beforeEach(async () => {
  await cleanDb(db);
  ({ app, member, teamMemoryId } = await buildAccountFixture());
});

async function snapshot(label: string, minutesAgo: number, sevenPct: number, resetsInHours = 100) {
  const observedAt = new Date(Date.now() - minutesAgo * MIN);
  const id = generateId();
  await db.node.create({
    data: {
      id, memoryId: teamMemoryId, name: `u-${id.slice(-6)}`, loc: `account-usage:${id}`, nodeType: 'info', objectType: 'account-usage', createdAt: observedAt,
      properties: {
        schemaVersion: 1, label, family: 'claude', host: 'h', observedAt: observedAt.toISOString(), sevenDayPct: sevenPct,
        sevenDayResetsAt: new Date(Date.now() + resetsInHours * HOUR).toISOString(), workers: ['Anne', 'Rook'], workersConfigured: true,
      },
    },
  });
}
const seven = (r: any) => r.windows.find((w: any) => w.window === 'SEVEN_DAY');
const proj = (account: string) => Q.accountUsageProjection({}, { appRef: app.id, account }, ctx(member.id));
/** 0.5%/h for ten hours ending at `endPct`, 15-minute samples. */
const steady = (m: number, endPct = 25) => endPct - (0.5 * m) / 60;

describe('#5510 accountUsageProjection reflects the #5507 rules', () => {
  it('a jump is used and not burned: the share includes it, the burn stays 0.5 %/h, no run-out time', async () => {
    for (let m = 600; m >= 0; m -= 15) await snapshot('jumped', m, steady(m) + (m <= 10 ? JUMP_MIN_RISE_PCT : 0));
    const w = seven(await proj('jumped'));
    // the newest sample is 0 minutes ago; the +15 lands on the 0-minute sample (the 10-minute bound includes only m = 0 on this grid)
    expect(w).toMatchObject({ status: 'PROJECTED', usedPct: 25 + JUMP_MIN_RISE_PCT, runsOutAt: null });
    expect(w.burn.lowPctPerHour).toBeCloseTo(0.5, 2);
    expect(w.burn.highPctPerHour).toBeCloseTo(0.5, 2);
  });

  it('a fall restarts the series: three snapshots after it are INSUFFICIENT_DATA, however long the history before', async () => {
    for (let m = 600; m >= 0; m -= 15) await snapshot('fell', m, m > 30 ? steady(m, 40) : steady(m, 40) - 10);
    expect(seven(await proj('fell'))).toMatchObject({ status: 'INSUFFICIENT_DATA', reason: 'TOO_FEW_SNAPSHOTS', usedPct: 30, lowPctAtReset: null, runsOutAt: null });
  });
});

describe('#5675 item 2: the fixture never repeats a githubId within a run', () => {
  it('two fixtures built from the same draw still get distinct githubIds (Math.random stubbed)', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      const a = await buildAccountFixture();
      const b = await buildAccountFixture();
      const ids = await db.user.findMany({ where: { id: { in: [a.member.id, b.member.id] } }, select: { githubId: true } });
      expect(new Set(ids.map((u) => u.githubId)).size).toBe(2);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
