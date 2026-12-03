/**
 * #2519 — recorded tool-calling spike against z.ai (GLM). ENV-GATED: no call is
 * made unless GLM_SPIKE_API_KEY is set (spec 046 / acceptance 5: no test calls
 * z.ai by default). Four cases only, per the register row (Holger 2026-11-24):
 * single tool call, multi-step loop, a tool error, a malformed tool-call reply.
 *
 *   GLM_SPIKE_API_KEY=… GLM_SPIKE_ENDPOINT=https://api.z.ai/api/paas/v4 \
 *   GLM_SPIKE_MODEL=glm-4.6 pnpm -s vitest run src/lib/llm/glmToolSpike2519.test.ts
 *
 * The spike goes through the production path with the provider gate lifted by
 * an `openai-compatible` config carrying params.toolCalling (same wire code).
 */
import { describe, it, expect, vi } from 'vitest';
import { generateWithTools, ToolExecutionError } from './index.js';
import { encryptToken } from '../tokenCrypto.js';
import type { RunToolDef } from '../runner/tools/index.js';

const KEY = process.env.GLM_SPIKE_API_KEY;
const ENDPOINT = process.env.GLM_SPIKE_ENDPOINT ?? 'https://api.z.ai/api/paas/v4';
const MODEL = process.env.GLM_SPIKE_MODEL ?? 'glm-4.6';

const resolved = () =>
  ({
    ownerType: 'ORGANIZATION',
    config: {
      provider: 'openai-compatible', model: MODEL, apiKeyEncrypted: encryptToken(KEY!),
      endpoint: ENDPOINT, apiStyle: 'CHAT_COMPLETIONS', params: { toolCalling: true },
    },
  }) as never;
const ctx = () => ({ log: vi.fn(), db: {} as never, run: {} as never, principal: {} as never });
const tool = (name: string, execute: (a: never) => Promise<unknown>): RunToolDef => ({
  name, description: `Returns data for ${name}. Call it exactly once when asked.`,
  inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, cost: 0, execute: execute as never,
});

describe.skipIf(!KEY)('GLM tool-calling spike (real z.ai, env-gated)', () => {
  it('1. single tool call', async () => {
    const fn = vi.fn(async () => ({ value: 42 }));
    const out = await generateWithTools(resolved(), { prompt: 'Call lookup_a with q="x", then state the value.' }, [tool('lookup_a', fn)], { toolCtx: ctx() });
    expect(fn).toHaveBeenCalledTimes(1);
    console.log('SPIKE1', JSON.stringify({ text: out.text, tokensIn: out.tokensIn, tokensOut: out.tokensOut }));
  }, 90_000);
  it('2. multi-step loop', async () => {
    const a = vi.fn(async () => ({ next: 'call lookup_b' }));
    const b = vi.fn(async () => ({ value: 7 }));
    const out = await generateWithTools(resolved(), { prompt: 'Call lookup_a, then do what it says, then report the value.' }, [tool('lookup_a', a), tool('lookup_b', b)], { toolCtx: ctx() });
    expect(a).toHaveBeenCalled(); expect(b).toHaveBeenCalled();
    console.log('SPIKE2', JSON.stringify({ text: out.text }));
  }, 90_000);
  it('3. a tool error ends the run with ToolExecutionError', async () => {
    const err = await generateWithTools(resolved(), { prompt: 'Call lookup_a.' }, [tool('lookup_a', async () => { throw new Error('boom'); })], { toolCtx: ctx() }).catch((e) => e);
    console.log('SPIKE3', err?.constructor?.name, err?.message);
    expect(err).toBeInstanceOf(ToolExecutionError);
  }, 90_000);
  it('4. malformed tool-call reply is a loud error or a clean result, never a hang', async () => {
    // Model is told to call a tool that does not exist; the SDK must not hang or run anything.
    const fn = vi.fn(async () => ({ ok: 1 }));
    const r = await generateWithTools(resolved(), { prompt: 'Call the tool named does_not_exist with q=1.' }, [tool('lookup_a', fn)], { toolCtx: ctx() }).then((o) => ({ ok: o.text }), (e) => ({ err: `${e?.constructor?.name}: ${e?.message}` }));
    console.log('SPIKE4', JSON.stringify(r));
    expect(fn).not.toHaveBeenCalled();
  }, 90_000);
});
