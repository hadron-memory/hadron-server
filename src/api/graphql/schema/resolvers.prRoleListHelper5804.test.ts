/**
 * #5804 item 1: `appProtocolRoleList(tx, appId, purpose)` is the one read of an App's DEFECT_LINK or REVIEW_WITHDRAW list.
 * It selects only that purpose's column and answers [] where the App has no row or the list was never set.
 * Red on main: the helper does not exist (each door reads its own column inline).
 */
import { describe, expect, it, vi } from 'vitest';
import { appProtocolRoleList } from './resolvers.prProtocol.js';

function fakeTx(row: Record<string, string[]> | null) {
  const findUnique = vi.fn(async () => row);
  return { tx: { agentTaskStallSchedule: { findUnique } } as never, findUnique };
}

describe('#5804 appProtocolRoleList', () => {
  it.each([
    ['DEFECT_LINK', 'defectLinkRoles'],
    ['REVIEW_WITHDRAW', 'reviewWithdrawRoles'],
  ] as const)('%s reads this App\'s row and selects only %s', async (purpose, column) => {
    const { tx, findUnique } = fakeTx({ [column]: ['triager'] });
    expect(await appProtocolRoleList(tx, 'app-1', purpose)).toEqual(['triager']);
    expect(findUnique).toHaveBeenCalledTimes(1);
    expect(findUnique).toHaveBeenCalledWith({ where: { appId: 'app-1' }, select: { [column]: true } });
  });

  it.each(['DEFECT_LINK', 'REVIEW_WITHDRAW'] as const)('%s is [] with no row, and [] where the column is absent or null', async (purpose) => {
    expect(await appProtocolRoleList(fakeTx(null).tx, 'app-1', purpose)).toEqual([]);
    expect(await appProtocolRoleList(fakeTx({}).tx, 'app-1', purpose)).toEqual([]);
    expect(await appProtocolRoleList(fakeTx({ defectLinkRoles: null, reviewWithdrawRoles: null } as never).tx, 'app-1', purpose)).toEqual([]); // defensive: the column is a non-null array today
  });
});
