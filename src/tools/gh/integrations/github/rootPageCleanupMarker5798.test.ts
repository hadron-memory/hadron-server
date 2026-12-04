/**
 * #5798 item 2: the sync's repo-wins cleanup marks its transaction (`hadron.repo_wins_cleanup`) so the root-page
 * capture trigger ignores the cleanup's own hard deletes (#5640 scope guard 2). The marker must end with the cleanup:
 * a root-page deletion made LATER in the same transaction is a deletion the flag records. Vera's FIT condition (a):
 * the cleanup's own deletion of the root page still stamps nothing.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbNode, createDbOrgAndGraph } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { runRepoWinsCleanup } from './syncGraphFromGithub.js';

vi.mock('./writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

let memoryId: string;
let rootId: string;
let otherId: string;

beforeEach(async () => {
  await cleanDb(db);
  const { graph } = await createDbOrgAndGraph(db, { orgName: 'o5798c', graphName: 'm5798c' });
  memoryId = graph.id;
  rootId = (await createDbNode(db, { id: generateId(), loc: 'm5798c', memoryId, name: 'root' })).id;
  otherId = (await createDbNode(db, { id: generateId(), loc: 'docs:a', memoryId, name: 'a' })).id;
});

const flagOf = async () =>
  (await db.memory.findUniqueOrThrow({ where: { id: memoryId }, select: { rootPageRemovedAt: true } })).rootPageRemovedAt;

describe('#5798 item 2: the repo-wins cleanup marker ends with the cleanup', () => {
  it('a root-page deletion later in the same transaction stamps the flag', async () => {
    await db.$transaction(async (tx) => {
      await runRepoWinsCleanup(tx, { id: otherId });
      await tx.node.update({ where: { id: rootId }, data: { deletedAt: new Date() } });
    });
    expect(await flagOf()).not.toBeNull();
  });

  it("the cleanup's own deletion of the root page stamps nothing (condition a)", async () => {
    await db.$transaction(async (tx) => {
      await runRepoWinsCleanup(tx, { id: rootId });
    });
    expect(await flagOf()).toBeNull();
  });
});
