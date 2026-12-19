/**
 * #7003: the two `[host-key]` log lines name a fixed error class and, for a known Prisma request error, its code. Never the
 * message, `meta`, another property or the error object. Each case throws an error carrying a marker everywhere an error
 * can carry text, and asserts the marker appears nowhere in what was logged. No database: the failing client is a stub.
 */
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { HostKeyMcpCheckFailedError, recordHostKeyUseApart, refuseHostKeyOnMcp } from './hostKey.js';

const MARKER = 'SECRET-MARKER-7003';
const key = { appKeyId: 'k', appId: 'a' };

const markedError = () => Object.assign(new Error(`boom ${MARKER}`), { meta: { query: MARKER }, extra: MARKER });
const markedPrismaError = () => new Prisma.PrismaClientKnownRequestError(`boom ${MARKER}`, { code: 'P2002', clientVersion: 'x', meta: { target: MARKER } });
/** Every lookup the host-key paths make fails with `thrown`. */
const failingDb = (thrown: unknown) => new Proxy({}, { get: () => ({ findFirst: async () => { throw thrown; }, findMany: async () => { throw thrown; }, findUnique: async () => { throw thrown; }, create: async () => { throw thrown; } }) }) as unknown as PrismaClient;

const logged = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);
const text = (spy: ReturnType<typeof logged>) => spy.mock.calls.map((args) => args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: 6 }))).join(' ')).join('\n');
afterEach(() => vi.restoreAllMocks());

describe('#7003 host-key log lines carry no error detail', () => {
  it('the MCP host-key check (line 100): refuses as before, logs the class only', async () => {
    const spy = logged();
    await expect(refuseHostKeyOnMcp(failingDb(markedError()), key)).rejects.toBeInstanceOf(HostKeyMcpCheckFailedError);
    const out = text(spy);
    expect(out).not.toContain(MARKER);
    expect(out).toContain('[host-key] the MCP host-key check failed; the call is refused: Error');
    expect(spy.mock.calls.every((args) => args.every((a) => typeof a === 'string'))).toBe(true);
  });

  it('the MCP host-key check: a known Prisma request error logs its class and code, not its message or meta', async () => {
    const spy = logged();
    await expect(refuseHostKeyOnMcp(failingDb(markedPrismaError()), key)).rejects.toBeInstanceOf(HostKeyMcpCheckFailedError);
    const out = text(spy);
    expect(out).not.toContain(MARKER);
    expect(out).toContain('the call is refused: PrismaClientKnownRequestError P2002');
  });

  it('recording a use (line 207): never throws, logs the action and the class only', async () => {
    const spy = logged();
    await expect(recordHostKeyUseApart(failingDb(markedError()), key, 'read')).resolves.toBeUndefined();
    const out = text(spy);
    expect(out).not.toContain(MARKER);
    expect(out).toContain('[host-key] recording a use failed: read Error');
    expect(spy.mock.calls.every((args) => args.every((a) => typeof a === 'string'))).toBe(true);
  });

  it('recording a use: a known Prisma request error logs its code; a value that is not an Error logs NonError', async () => {
    const spy = logged();
    await recordHostKeyUseApart(failingDb(markedPrismaError()), key, 'read');
    await recordHostKeyUseApart(failingDb({ message: MARKER }), key, 'read');
    const out = text(spy);
    expect(out).not.toContain(MARKER);
    expect(out).toContain('recording a use failed: read PrismaClientKnownRequestError P2002');
    expect(out).toContain('recording a use failed: read NonError');
  });

  it('a Prisma error whose code is not the P and four digits shape logs no code', async () => {
    const spy = logged();
    const odd = new Prisma.PrismaClientKnownRequestError('x', { code: `P2002 ${MARKER}`, clientVersion: 'x' });
    await recordHostKeyUseApart(failingDb(odd), key, 'read');
    expect(text(spy)).not.toContain(MARKER);
  });
});
