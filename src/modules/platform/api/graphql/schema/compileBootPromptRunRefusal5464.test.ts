/**
 * #5464 sec10 P3-1 (Riana, delta at d12c154d) — the worker session's compile gate refuses a run BY NAME.
 *
 * The shared memory write gate refuses a run too, which is why the explicit arm in `assertSessionMayWrite` survived every
 * door pin. Here the shared gate is replaced by one that admits everyone, so only the session gate's own checks stand: a
 * run is refused, and a person's session is not.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../../core/api/graphql/schema/resolvers.helpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../core/api/graphql/schema/resolvers.helpers.js')>()),
  requireMemoryWriteAccess: vi.fn().mockResolvedValue(undefined),
}));

const { assertSessionMayWriteForTest } = await import('./compileBootPrompt.js');
const ctxOf = (extra: Record<string, unknown> = {}) => ({ userId: 'u-holder', roles: [], ...extra }) as never;
const codeOf = (p: Promise<unknown>) => p.then(() => 'ADMITTED', (e: { extensions?: { code?: string } }) => e.extensions?.code ?? String(e));

describe('#5464 the session compile gate refuses a run by name', () => {
  it('a run with a person behind it is refused even where the memory write gate would admit it', async () => {
    expect(await codeOf(assertSessionMayWriteForTest(ctxOf({ clientId: 'run:some-run' }), 'mem-1'))).toBe('BOOT_PROMPT_COMPILE_NOT_PERMITTED');
  });

  it('a person\'s session is admitted by the same stand-in gate, so the refusal above is the run arm and nothing else', async () => {
    expect(await codeOf(assertSessionMayWriteForTest(ctxOf(), 'mem-1'))).toBe('ADMITTED');
  });
});
