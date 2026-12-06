/**
 * Spec 041 — caller-held key derivation, verification, and request-scoped
 * unlock staging (D-2026-07-06-B).
 *
 * The server NEVER persists a data key. What IS stored on the Memory row is
 * derivation material and a verifier — parameters, not secrets:
 *   - kdfSalt / kdfParams: how to turn a passphrase into the 32-byte key
 *     (scrypt; params stored per memory so they can be raised later).
 *   - keyVerifier: `enc:v1:` encryption of a fixed check string under the
 *     data key. Every unlock verifies against it, so a wrong passphrase is
 *     a typed WRONG_KEY — never garbage plaintext leaking to the caller.
 *
 * Keys enter per request (the `x-hadron-memory-keys` header, staged into a
 * request-scoped AsyncLocalStorage store — see requestKeys.ts — invisible
 * to concurrent requests and gone with the request's async context) or per
 * live session (startAgentSession / the MCP unlock tool, via the global
 * sessionKeyCache). All existing encrypt/decrypt call sites consult
 * sessionKeyCache.getByMemoryId, which checks the request store first, so
 * staging is the ONLY integration point stateless surfaces need.
 */

import { scrypt as scryptCb, randomBytes, type ScryptOptions } from 'crypto';
import { Kind, getOperationAST, parse, type DocumentNode } from 'graphql';

// promisify() picks the options-less overload; wrap by hand.
function scrypt(
  password: string,
  salt: Buffer,
  keylen: number,
  options: ScryptOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(password, salt, keylen, options, (err, dk) => (err ? reject(err) : resolve(dk)));
  });
}
import type { PrismaClient } from '../../../generated/prisma/index.js';
import {
  parseDataKey,
  encryptString,
  decryptString,
  markCiphertext,
  stripCiphertextPrefix,
  isCiphertext,
  type EncryptionKey,
} from '../../../shared/lib/crypto.js';
import { hasRequestFirstEncryption, setRequestFirstEncryption, setRequestKey } from './requestKeys.js';
import { resolveMemoryRef } from './entityRef/memoryRef.js';
import { AmbiguousLegacyUrnError } from '../../../shared/lib/entityRef/errors.js';
import { MemoryNotFoundError } from './asset/gate.js';
import { UrnNotQualifiedError, UrnParseError } from '../../../shared/lib/urn.js';

const KEY_CHECK_PLAINTEXT = 'hadron-key-check:v1';

export interface KdfParams {
  alg: 'scrypt';
  N: number;
  r: number;
  p: number;
}

/** Default scrypt cost (interactive-grade; stored per memory, raisable later). */
export const DEFAULT_KDF_PARAMS: KdfParams = { alg: 'scrypt', N: 32768, r: 8, p: 1 };

/** Typed unlock failure — resolvers map `code` straight into GraphQL extensions. */
export class MemoryUnlockError extends Error {
  constructor(
    message: string,
    public readonly code: 'WRONG_KEY' | 'BAD_UNLOCK_INPUT' | 'NOT_ENCRYPTED' | 'NOT_FOUND' | 'UNAUTHENTICATED',
  ) {
    super(message);
    this.name = 'MemoryUnlockError';
  }
}

/**
 * #3450: the four errors `resolveMemoryRef` throws for a caller's ref, and nothing else. Both catches in
 * `stageRequestMemoryKeys` consume exactly these and give their own answer. Each is a client error with the ref in its
 * payload, so one left out would reach the caller typed: an ambiguous alias would be an oracle on memories the caller
 * doesn't own (cor:sec:040:04, property 1). Anything else is a fault and leaves for the redacted boundary.
 */
function isUnresolvableRef(err: unknown): boolean {
  return err instanceof MemoryNotFoundError || err instanceof AmbiguousLegacyUrnError ||
    err instanceof UrnNotQualifiedError || err instanceof UrnParseError;
}

const TEXT_POSTGRES_CANNOT_HOLD = /[\0\p{Cs}]/u;

/**
 * #3450: a header ref resolved for {@link isUnresolvableRef}. Postgres text can't hold a NUL or a lone surrogate, so such
 * a ref can't name a memory, yet it passes the URN checks and the driver would refuse it as a fault. It is a malformed
 * ref, and it answers as one. Local to the header path: `resolveMemoryRef` is shared, and its other callers are not in
 * question here.
 */
async function resolveHeaderRef(db: PrismaClient, ref: string): Promise<{ id: string }> {
  if (TEXT_POSTGRES_CANNOT_HOLD.test(ref)) throw new MemoryNotFoundError(ref);
  return resolveMemoryRef(db, ref);
}

/** Fresh random KDF salt (base64, 16 bytes). */
export function generateKdfSalt(): string {
  return randomBytes(16).toString('base64');
}

/**
 * Parse a stored kdfParams JSON column; unknown algs fail loud. Types AND
 * ranges are validated (PR-514 review): the column is persisted JSON, so a
 * tampered/malformed row must become a typed error, not a scrypt crash —
 * and the upper bounds stop a hostile row turning derivation into a
 * memory/CPU bomb.
 */
export function parseKdfParams(raw: unknown): KdfParams {
  const p = raw as Partial<KdfParams> | null;
  const intIn = (v: unknown, min: number, max: number): v is number =>
    typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
  if (
    !p ||
    p.alg !== 'scrypt' ||
    !intIn(p.N, 2, 2 ** 22) ||
    (p.N & (p.N - 1)) !== 0 || // scrypt requires a power of two
    !intIn(p.r, 1, 32) ||
    !intIn(p.p, 1, 16)
  ) {
    throw new MemoryUnlockError('Memory has no usable KDF parameters.', 'BAD_UNLOCK_INPUT');
  }
  return { alg: 'scrypt', N: p.N, r: p.r, p: p.p };
}

/**
 * Derive the 32-byte data key from a passphrase + stored salt/params.
 * ASYNC on purpose (PR-514 review, Gemini high): scrypt at interactive
 * strength costs tens of ms — the sync variant would block the event loop
 * for every concurrent request on the process.
 */
export async function deriveDataKeyFromPassphrase(
  passphrase: string,
  saltB64: string,
  params: KdfParams,
): Promise<EncryptionKey> {
  const raw = (await scrypt(passphrase, Buffer.from(saltB64, 'base64'), 32, {
    N: params.N,
    r: params.r,
    p: params.p,
    // scrypt default maxmem (32MB) is exceeded at N=2^15 r=8; give headroom.
    maxmem: 128 * params.N * params.r * 2,
  })) as Buffer;
  return { raw };
}

/** Verifier stored on the Memory row — lets unlocks check the key without touching nodes. */
export function makeKeyVerifier(key: EncryptionKey): string {
  return markCiphertext(encryptString(KEY_CHECK_PLAINTEXT, key));
}

/** True iff `key` decrypts the stored verifier to the check string. */
export function verifyDataKey(verifier: string, key: EncryptionKey): boolean {
  if (!isCiphertext(verifier)) return false;
  try {
    return decryptString(stripCiphertextPrefix(verifier), key) === KEY_CHECK_PLAINTEXT;
  } catch {
    return false; // GCM auth failure = wrong key
  }
}

export interface SuppliedKeyInput {
  dataKey?: string | null;
  passphrase?: string | null;
}

/**
 * Resolve exactly-one-of dataKey/passphrase into a VERIFIED key for a
 * memory row. Verifier-less encrypted memories cannot be unlocked: a
 * supplied key has no durable proof of belonging to that memory (#1441).
 */
export async function resolveSuppliedKey(
  memory: { kdfSalt: string | null; kdfParams: unknown; keyVerifier: string | null },
  input: SuppliedKeyInput,
): Promise<EncryptionKey> {
  const hasKey = !!input.dataKey;
  const hasPass = !!input.passphrase;
  if (hasKey === hasPass) {
    throw new MemoryUnlockError('Provide exactly one of dataKey or passphrase.', 'BAD_UNLOCK_INPUT');
  }
  if (!memory.keyVerifier) {
    throw new MemoryUnlockError('Encrypted memory has no stored key verifier for safe unlock.', 'BAD_UNLOCK_INPUT');
  }
  let key: EncryptionKey;
  if (hasKey) {
    try {
      key = parseDataKey(input.dataKey as string);
    } catch (e) {
      throw new MemoryUnlockError(String((e as Error).message), 'BAD_UNLOCK_INPUT');
    }
  } else {
    if (!memory.kdfSalt) {
      throw new MemoryUnlockError(
        'This memory was encrypted with a raw data key, not a passphrase.',
        'BAD_UNLOCK_INPUT',
      );
    }
    key = await deriveDataKeyFromPassphrase(
      input.passphrase as string,
      memory.kdfSalt,
      parseKdfParams(memory.kdfParams),
    );
  }
  if (!verifyDataKey(memory.keyVerifier, key)) {
    throw new MemoryUnlockError('Wrong passphrase or data key for this memory.', 'WRONG_KEY');
  }
  return key;
}

/** One entry of the `x-hadron-memory-keys` request header (JSON array). */
export interface RequestKeyEntry {
  /** Memory ref — PK or URN. */
  memory: string;
  dataKey?: string;
  passphrase?: string;
}

export const REQUEST_KEYS_HEADER = 'x-hadron-memory-keys';

/**
 * #1796: the memory ref of the one `encryptMemory` this GraphQL request runs, or null.
 *
 * The header is staged in Apollo's context, before the operation is parsed, so this reads the body
 * itself. It is called only for an owner's entry on a plaintext memory, so no other request pays for
 * the parse. It is deliberately narrow: a mutation whose ONLY root selection is an undirected
 * `encryptMemory`. Anything else (another root field, a fragment, a directive, a query, a batch, a
 * body that doesn't parse) is null, and the entry gets the header's ordinary NOT_ENCRYPTED.
 */
export function encryptMemoryTargetRef(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const { query, operationName, variables } = body as Record<string, unknown>;
  if (typeof query !== 'string') return null;
  let document: DocumentNode;
  try {
    document = parse(query, { noLocation: true });
  } catch {
    return null;
  }
  const operation = getOperationAST(document, typeof operationName === 'string' ? operationName : undefined);
  if (operation?.operation !== 'mutation') return null;
  const [field, ...rest] = operation.selectionSet.selections;
  if (rest.length > 0 || field?.kind !== Kind.FIELD || field.name.value !== 'encryptMemory' || field.directives?.length) {
    return null;
  }
  const value = field.arguments?.find((argument) => argument.name.value === 'memoryRef')?.value;
  if (value?.kind === Kind.STRING) return value.value;
  if (value?.kind !== Kind.VARIABLE) return null;
  const name = value.name.value;
  if (variables && typeof variables === 'object' && Object.hasOwn(variables, name)) {
    const supplied = (variables as Record<string, unknown>)[name];
    return typeof supplied === 'string' ? supplied : null;
  }
  // Omitted: the operation's own default is what the resolver will receive.
  const fallback = operation.variableDefinitions?.find((definition) => definition.variable.name.value === name)?.defaultValue;
  return fallback?.kind === Kind.STRING ? fallback.value : null;
}

/** The request facts staging needs beyond the header, for #1796's first-encryption entry. */
export interface StageRequestKeysOptions {
  /** The session is an impersonation: `userId` is then the TARGET, who owns nothing here. */
  impersonated?: boolean;
  /** Lazily, the ref `encryptMemory` runs on in this request. See {@link encryptMemoryTargetRef}. */
  encryptMemoryTarget?: () => string | null;
}

/**
 * #3450: refuses an entry whose passphrase would reach scrypt without being a string. Only the header's JSON can carry
 * one; the other callers of {@link resolveSuppliedKey} take a typed string. scrypt's TypeError repeats a number or boolean
 * verbatim, and a fault goes to the log whole, so the header stops it first and gives the answer this input has always
 * had. Every refusal `resolveSuppliedKey` makes before deriving keeps its BAD_UNLOCK_INPUT: those it makes on the input
 * and the row fall out here, and stored KDF parameters it can't use refuse in `parseKdfParams`, as they do there.
 */
function refuseNonStringPassphrase(
  entry: RequestKeyEntry,
  memory: { kdfSalt: string | null; kdfParams: unknown; keyVerifier: string | null },
): void {
  const passphrase: unknown = entry.passphrase;
  if (!passphrase || typeof passphrase === 'string' || entry.dataKey || !memory.keyVerifier || !memory.kdfSalt) return;
  parseKdfParams(memory.kdfParams);
  throw new MemoryUnlockError('Memory not found.', 'NOT_FOUND');
}

/**
 * Validate a first-encryption entry: exactly one of dataKey or passphrase, as the argument demands,
 * and a well-formed key. Nothing is derived here. The operation's own gates run first (spec: only the
 * strict owner), and the derivation is deliberately expensive.
 */
function firstEncryptionEntry(entry: RequestKeyEntry): { dataKey: string } | { passphrase: string } {
  const { dataKey, passphrase } = entry;
  const exactlyOne = new MemoryUnlockError('Provide exactly one of dataKey or passphrase.', 'BAD_UNLOCK_INPUT');
  if ((dataKey !== undefined && typeof dataKey !== 'string') || (passphrase !== undefined && typeof passphrase !== 'string')) {
    throw exactlyOne;
  }
  if (!!dataKey === !!passphrase) throw exactlyOne;
  if (passphrase) return { passphrase };
  try {
    parseDataKey(dataKey as string);
  } catch (e) {
    throw new MemoryUnlockError(String((e as Error).message), 'BAD_UNLOCK_INPUT');
  }
  return { dataKey: dataKey as string };
}

/**
 * Stage per-request unlock keys from the raw header value into the CURRENT
 * request's AsyncLocalStorage store (src/lib/requestKeys.ts) — never the
 * global cache, so concurrent requests can't observe them and an aborted
 * response leaves nothing behind (PR-514 review, Codex P1 ×2): the store is
 * garbage-collected with the request's async context, finished or not.
 * Must run inside requestKeyStorage.run(...) (the /graphql middleware
 * establishes it). Throws MemoryUnlockError on malformed input / wrong
 * keys — surfacing at context time, before any resolver runs.
 */
// Worst-case work bounds for a hostile header (PR-514 review, Copilot):
// each entry costs DB lookups + a scrypt derivation.
const MAX_HEADER_BYTES = 16 * 1024;
const MAX_HEADER_ENTRIES = 8;

export async function stageRequestMemoryKeys(
  db: PrismaClient,
  headerValue: string | string[] | undefined,
  userId: string | null | undefined,
  options: StageRequestKeysOptions = {},
): Promise<void> {
  if (!headerValue) return;
  // Unlock requires an authenticated USER (PR-514 review, Copilot): without
  // this, the header is an unauthenticated probing oracle (existence /
  // encryption state / passphrase guesses, each burning a scrypt).
  if (!userId) {
    throw new MemoryUnlockError(
      `${REQUEST_KEYS_HEADER} requires an authenticated user.`,
      'UNAUTHENTICATED',
    );
  }
  if (Array.isArray(headerValue)) {
    throw new MemoryUnlockError(
      `Multiple ${REQUEST_KEYS_HEADER} headers are not allowed.`,
      'BAD_UNLOCK_INPUT',
    );
  }
  if (headerValue.length > MAX_HEADER_BYTES) {
    throw new MemoryUnlockError(`${REQUEST_KEYS_HEADER} header too large.`, 'BAD_UNLOCK_INPUT');
  }
  let entries: RequestKeyEntry[];
  try {
    const parsed = JSON.parse(headerValue);
    if (!Array.isArray(parsed)) throw new Error('not an array');
    entries = parsed as RequestKeyEntry[];
  } catch {
    throw new MemoryUnlockError(
      `Malformed ${REQUEST_KEYS_HEADER} header — expected a JSON array of {memory, dataKey|passphrase}.`,
      'BAD_UNLOCK_INPUT',
    );
  }
  if (entries.length > MAX_HEADER_ENTRIES) {
    throw new MemoryUnlockError(
      `At most ${MAX_HEADER_ENTRIES} unlock entries per request.`,
      'BAD_UNLOCK_INPUT',
    );
  }
  // Lazy and remembered: only an owner's entry that could be a first encryption pays for the parse.
  let encryptMemoryTargetId: string | null | undefined;
  const targetedByEncryptMemory = async (memoryId: string): Promise<boolean> => {
    if (encryptMemoryTargetId === undefined) {
      const ref = options.encryptMemoryTarget?.() ?? null;
      encryptMemoryTargetId = ref === null ? null : (await resolveHeaderRef(db, ref).catch((err: unknown) => {
        if (isUnresolvableRef(err)) return null;
        throw err;
      }))?.id ?? null;
    }
    return encryptMemoryTargetId === memoryId;
  };
  for (const entry of entries) {
    if (!entry || typeof entry.memory !== 'string') {
      throw new MemoryUnlockError('Each header entry needs a memory ref.', 'BAD_UNLOCK_INPUT');
    }
    // Owner-only, with a uniform NOT_FOUND for nonexistent / unowned /
    // unresolvable refs — no existence or encryption-state oracle for
    // memories the caller doesn't own (PR-514 review, Copilot). Only the
    // OWNER's own memories can be header-unlocked: private memories are
    // owner-only by class, and Tier-2.5 personal memories unlock via their
    // App session, never this header.
    let memory: {
      isEncrypted: boolean;
      userId: string | null;
      kdfSalt: string | null;
      kdfParams: unknown;
      keyVerifier: string | null;
    } | null = null;
    try {
      const { id: memoryId } = await resolveHeaderRef(db, entry.memory);
      memory = await db.memory.findUnique({
        where: { id: memoryId },
        select: {
          id: true,
          isEncrypted: true,
          userId: true,
          kdfSalt: true,
          kdfParams: true,
          keyVerifier: true,
        },
      });
      // #1796: an impersonation's target owns nothing, on any operation: it is a support view that
      // reads no personal or private memory, so the header has no use here. Falling through gives
      // the missing-memory answer before the encryption state, or a verdict on a guessed key, can
      // show (cor:sec:040:04). This reads no operation, so no shape of a request can get around it.
      if (memory && memory.userId === userId && !options.impersonated) {
        if (!memory.isEncrypted) {
          // #1796 (ruling 0145): a first encryption's secret establishes the verifier, so there is
          // nothing to verify it against. It waits for encryptMemory, whose gates still decide, and
          // only on that operation for this memory: every other request answers as it always has.
          if (!await targetedByEncryptMemory(memoryId)) {
            throw new MemoryUnlockError('Memory is not encrypted.', 'NOT_ENCRYPTED');
          }
          if (hasRequestFirstEncryption(memoryId)) {
            throw new MemoryUnlockError('Provide exactly one of dataKey or passphrase.', 'BAD_UNLOCK_INPUT');
          }
          setRequestFirstEncryption(memoryId, firstEncryptionEntry(entry));
          continue;
        }
        refuseNonStringPassphrase(entry, memory);
        // Verified before staging; partial staging on a later failure is
        // harmless — the store is request-local and dies with the request.
        setRequestKey(
          (memory as unknown as { id: string }).id,
          await resolveSuppliedKey(memory, entry),
        );
        continue;
      }
    } catch (err) {
      if (err instanceof MemoryUnlockError || !isUnresolvableRef(err)) throw err;
      // Unresolvable ref falls through to the uniform NOT_FOUND below.
    }
    throw new MemoryUnlockError('Memory not found.', 'NOT_FOUND');
  }
}
