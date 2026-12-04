/**
 * #5789 (hrn:node:hadronmemory.com:specs:cor:urn:030:01): an organization rename racing a single Agent URN rename keeps
 * one alias per rewritten identifier, no more and no fewer, whichever commits first.
 *
 * The lock order is organization -> memories -> agents -> apps, each set in id order: the cascade holds the organization
 * row FOR UPDATE and locks its agents before capturing their aliases; `updateAgent` holds the organization row FOR SHARE
 * before its memory and agent locks and composes the new URN from the root it read under that lock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { propagateOrgUrnRename } from '../../../auth/lib/org/propagateOrgUrnRename.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { aliasesOf, pauseAfter, raceUnderPause, type Pause } from '../../../../shared/test/integration/orgRenameRaceHarness.js';

vi.mock('../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const M = resolvers.Mutation as any;
const OLD = 'race-org';
const NEW = 'race-new';

let orgId: string;
let agentId: string;
let ctx: Context;
let pause: Pause | undefined;

beforeEach(async () => {
  vi.restoreAllMocks();
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Race', urn: OLD } });
  orgId = org.id;
  const admin = await db.user.create({ data: { githubId: 5_789_001, githubUsername: `race-${generateId()}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: admin.id, role: 'ADMIN' } });
  ctx = { db, userId: admin.id, roles: ['READER'] };
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: orgId, name: 'Agent', urn: `${OLD}:agent` } });
  agentId = agent.id;
});

afterEach(() => { pause?.release(); pause?.restore(); pause = undefined; });

const renameOrg = () => M.updateOrganization({}, { ref: orgId, urn: NEW }, ctx);
const renameAgent = () => M.updateAgent({}, { ref: agentId, urn: 'changed' }, ctx);
const agentUrn = async () => (await db.agent.findUniqueOrThrow({ where: { id: agentId } })).urn;

describe('#5789 organization rename racing an Agent rename', () => {
  it('single rename first: the cascade aliases the URN the single rename wrote', async () => {
    // Hold the Agent rename open, its writes not yet committed, just after it locked the agent row.
    pause = pauseAfter('SELECT urn FROM agents WHERE id');
    const settled = await raceUnderPause(pause, renameAgent, renameOrg);
    expect(settled.map((s) => s.status)).toEqual(['fulfilled', 'fulfilled']);

    expect(await agentUrn()).toBe(`${NEW}:changed`);
    expect(await aliasesOf('AGENT', agentId)).toEqual([
      `${OLD}:agent -> ${OLD}:changed`, // the single rename
      `${OLD}:changed -> ${NEW}:changed`, // the cascade, of the URN the single rename committed
    ]);
  }, 60_000);

  it('cascade first: the waiting Agent rename composes its URN from the renamed organization', async () => {
    // Hold the organization rename open after its last cascade write.
    pause = pauseAfter('UPDATE apps');
    const settled = await raceUnderPause(pause, renameOrg, renameAgent);
    expect(settled.map((s) => s.status)).toEqual(['fulfilled', 'fulfilled']);

    // On main the single rename composed `race-org:changed` from the root it read before waiting.
    expect(await agentUrn()).toBe(`${NEW}:changed`);
    expect(await aliasesOf('AGENT', agentId)).toEqual([
      `${NEW}:agent -> ${NEW}:changed`, // the single rename
      `${OLD}:agent -> ${NEW}:agent`, // the cascade
    ]);
  }, 60_000);

  it('the cascade has locked the agent row before it writes the agent alias', async () => {
    let refusal: unknown;
    let fired = false;
    await db.$transaction(async (tx) => {
      const probing = new Proxy(tx, {
        get(target, property) {
          if (property !== '$executeRaw') return Reflect.get(target, property);
          return async (strings: TemplateStringsArray, ...values: unknown[]) => {
            if (!fired && strings.join('?').includes(`'AGENT'::`)) {
              fired = true;
              refusal = await db.$queryRaw`SELECT id FROM agents WHERE id = ${agentId} FOR UPDATE NOWAIT`
                .then(() => null, (e: Error) => e.message);
            }
            return target.$executeRaw(strings, ...values);
          };
        },
      });
      await propagateOrgUrnRename(probing, orgId, OLD, NEW);
    }, { timeout: 30_000 });
    expect(fired).toBe(true);
    // 55P03 lock_not_available: a concurrent writer of this row waits until the cascade commits.
    expect(String(refusal)).toContain('55P03');
    expect(await agentUrn()).toBe(`${NEW}:agent`);
  }, 60_000);

  it('bounded-time control: both renames commit, neither waiting past the lock timeout', async () => {
    pause = pauseAfter('UPDATE apps');
    // Every harnessed transaction runs under RACE_LOCK_TIMEOUT, so a lock cycle or an unbounded wait rejects one of
    // them with 55P03; the harness's own rendezvous are bounded separately (RACE_HARNESS_DEADLINE_MS).
    const settled = await raceUnderPause(pause, renameOrg, renameAgent);
    expect(settled.map((s) => s.status)).toEqual(['fulfilled', 'fulfilled']);
    expect((await db.organization.findUniqueOrThrow({ where: { id: orgId } })).urn).toBe(NEW);
  }, 60_000);
});
