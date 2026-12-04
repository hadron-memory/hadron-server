import { WORKER_SIGNATURE_DEFAULTS } from '../lib/workerSignature.js';
/**
 * #1026 — every MCP surface that prints a worker URN prints the link with it.
 *
 * The bug this pins shut: #1008 asks each worker to sign what it publishes with
 * a HYPERLINKED URN, and #881 gave node reads a ready-made `URL:` line so no
 * agent ever has to build one. Worker reads printed the URN alone, so the only
 * way to satisfy #1008 was to assemble `<origin>/app/u/<urn>` by hand — the one
 * thing every role-agent prompt on the team forbids. The prompts papered over
 * it with an explicit carve-out; this makes the carve-out unnecessary.
 *
 * The rule these surfaces now share is flat, which is what makes it testable as
 * one thing: WHEREVER A WORKER URN IS PRINTED, THE LINK IS PRINTED WITH IT.
 * Five surfaces — the cast receipt, the bind receipt, the roster, the single
 * read, and `hadron_whoami`.
 *
 * Also pinned: no configured portal origin ⇒ NO `URL:` line on any of them,
 * because a link to the wrong host is worse than no link; and the link is
 * always built from the URN the SAME output prints, so the two cannot disagree.
 *
 * Test harness: createTestableMcpServer drives the registered tool callbacks
 * without an HTTP transport, so this exercises the production closure.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { serveEveryAgent } from '../test/servedBootPrompt.js';
import { generateId } from '../../../shared/lib/id.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import { resolvers } from '../../../composition/api/graphql/schema/resolvers.js';
import type { AuthContext } from '../../auth/middleware/auth.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({
  syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }),
}));

const PORTAL = 'https://hadronmemory.com';

let org: { id: string; urn: string };
let user: { id: string };
let app: { id: string; urn: string };
let agent: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  process.env.FRONTEND_URL = PORTAL;
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({
    data: { id: generateId(), name: 'wpu-org', urn: `wpumcp-${suffix}.com` },
  });
  user = await db.user.create({
    data: { id: generateId(), githubId: 97710, githubUsername: `wpu-${suffix}`, roles: ['READER'] },
  });
  await db.orgMember.create({
    data: { id: generateId(), organizationId: org.id, userId: user.id, role: 'CONTRIBUTOR' },
  });
  agent = await db.agent.create({
    data: {
      id: generateId(), organizationId: org.id, urn: `${org.urn}:server`,
      name: 'Server Engineer', visibility: 'ORGANIZATION',
      personaRole: 'server-engineer',
    },
  });
  app = await db.app.create({
    data: { id: generateId(), organizationId: org.id, name: 'Team App', urn: `${org.urn}:team` },
  });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await serveEveryAgent(db); // #2712: binds are served the Agent's boot prompt
});

afterEach(() => {
  process.env.FRONTEND_URL = '';
});

function auth(): AuthContext {
  return { userId: user.id, appId: app.id, roles: ['READER'], clientId: `user:${user.id}` };
}

const castWorker = (name: string, slug: string) =>
  db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name, slug, role: 'server-engineer' },
  });

/** Every `URL:` value in a tool's output, in order. */
function urlLines(text: string): string[] {
  return [...text.matchAll(/^\s*URL: (.+)$/gm)].map((m) => m[1].trim());
}

/**
 * Every worker URN printed as an IDENTIFIER, in order — deliberately excluding
 * the `URL:` lines, whose value ends in a URN too. Counting those would make
 * `expectLinkForEveryUrn` compare the links against themselves and pass for any
 * output at all, which is the fixture-cannot-express-the-defect trap.
 */
function workerUrns(text: string): string[] {
  return text
    .split('\n')
    // #2969: the rendered signature/trailer lines carry the worker's link inside them (`](<origin>/app/u/<urn>)`), by
    // design; they are not identifiers, like the `URL:` lines. #3140: only that link span is dropped, so a worker URN
    // printed ELSEWHERE on the same line still counts as an identifier.
    .filter((line) => !/^\s*URL:/.test(line))
    .map((line) => line.replace(/\]\([^\s)]*\/app\/u\/hrn:worker:[^\s)]+\)/g, ']()'))
    .flatMap((line) => [...line.matchAll(/hrn:worker:[^\s)]+/g)].map((m) => m[0]));
}

/**
 * The property under test, asserted the same way on every surface: the output
 * printed at least one worker URN, and each one is accompanied by its own link.
 * Comparing DERIVED-from-the-printed-URN rather than to a literal is the point
 * — it is what makes "the link and the identifier cannot disagree" the thing
 * being checked, rather than "the link looks about right".
 */
function expectLinkForEveryUrn(out: string): void {
  const urns = workerUrns(out);
  expect(urns.length).toBeGreaterThan(0);
  expect(urlLines(out)).toEqual(urns.map((u) => `${PORTAL}/app/u/${u}`));
}

describe('#3140 — the workerUrns oracle drops only the link span', () => {
  const link = (urn: string) => `[Anna, engineer](${PORTAL}/app/u/${urn})`;
  it('a line holding only the link span yields no identifier', () => {
    expect(workerUrns(`— ${link('hrn:worker:o:t:anna')} · model`)).toEqual([]);
  });
  it('a bare URN on the same line as a link span is still counted, alone', () => {
    expect(workerUrns(`— ${link('hrn:worker:o:t:anna')} see hrn:worker:o:t:berta`)).toEqual(['hrn:worker:o:t:berta']);
  });
  it('a URL: line is still excluded and a bare URN line is still counted', () => {
    expect(workerUrns(`URL: ${PORTAL}/app/u/hrn:worker:o:t:anna\nhrn:worker:o:t:berta`)).toEqual(['hrn:worker:o:t:berta']);
  });
});

describe('#1026 — a worker URN never appears without its link', () => {
  // #3082: hadron_get_worker / list_workers / cast_worker / start_session no longer register over MCP. The worker link
  // they carried is Worker.portalUrl, pinned in resolvers.workerPortalUrl.test.ts; the bind itself is refused over MCP
  // (server.mcpTeamCut3082.test.ts).

  it('hadron_whoami — the post-compaction recovery read', async () => {
    const worker = await castWorker('Dara', 'dara');
    await db.session.create({
      data: { id: generateId(), workerId: worker.id, appId: app.id, userId: user.id },
    });
    const out = await createTestableMcpServer(auth()).callToolText('hadron_whoami', {});
    expect(out).toContain(`hrn:worker:${org.urn}:team:dara`);
    expectLinkForEveryUrn(out);
  });
});

describe('#1026 — no portal origin means no link, never a guess', () => {
  beforeEach(() => {
    process.env.FRONTEND_URL = '';
  });

  it('omits the URL line on every surface while keeping the URN', async () => {
    const worker = await castWorker('Dara', 'dara');
    await db.session.create({
      data: { id: generateId(), workerId: worker.id, appId: app.id, userId: user.id },
    });
    const srv = createTestableMcpServer(auth());
    for (const [tool, args] of [
      ['hadron_whoami', {}],
    ] as const) {
      const out = await srv.callToolText(tool, args as never);
      expect(urlLines(out), `${tool} emitted a link with no portal configured`).toEqual([]);
      // The identifier survives — losing the link must not cost the caller the
      // URN, which is the part that is still usable as a workerRef.
      expect(out, `${tool} dropped the URN`).toContain(`hrn:worker:${org.urn}:team:dara`);
    }
  });

  it('omits it on a malformed FRONTEND_URL too (parse, do not pattern-match)', async () => {
    process.env.FRONTEND_URL = 'https://host:abc';
    const worker = await castWorker('Dara', 'dara');
    // hadron_get_worker is off over MCP (#3082): the same rule, read at the resolver it delegated to.
    expect(await resolvers.Worker.portalUrl(worker as never, {}, { db, userId: user.id, roles: ['READER'] } as never)).toBeNull();
    expect(await resolvers.Worker.urn(worker as never, {}, { db, userId: user.id, roles: ['READER'] } as never)).toContain(
      `hrn:worker:${org.urn}:team:dara`,
    );
  });
});
