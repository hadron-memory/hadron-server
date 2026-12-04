import { createHash, createHmac } from 'node:crypto';
import { GraphQLError } from 'graphql';
import type { Prisma, PrismaClient, RateLimitPolicy, RateLimitManifest } from '../../../../generated/prisma/index.js';
import { DEFAULTS, RATE_CLASSES, RateConfigurationError, readRateKeys, keyFingerprint, seedLimits, type FieldClass } from './config.js';
import type { RateIdentity } from './identity.js';
import { generateId } from '../../../../shared/lib/id.js';

export { RateConfigurationError } from './config.js';
export type { FieldClass } from './config.js';
export type RateTx = Prisma.TransactionClient;
// PostgreSQL two-int lock space is disjoint from the one-bigint subject lock space.
const RETENTION_MS = 86400_000;
const MAX_COUNT = 9223372036854775807n;
/** Only availability failures are policy-outage decisions; schema/programming faults are never exhaustion. */
function storeUnavailable(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e=error as {code?:unknown;errorCode?:unknown;meta?:{code?:unknown}};
  const code=String(e.code ?? e.errorCode ?? '');
  if (['P1001','P1002','P1008','P1017','P2024'].includes(code)) return true;
  // Only pool-acquisition expiry, not arbitrary use of a closed/invalid tx.
  if (code==='P2028' && e.meta && 'error' in e.meta &&
    typeof e.meta.error==='string' && e.meta.error.startsWith('Unable to start a transaction')) return true;
  const sqlState=String(e.meta?.code ?? '');
  return code==='P2010' && (sqlState.startsWith('08') || ['53300','57P01','57P02','57P03'].includes(sqlState));
}
function unknownMode(fieldClass: FieldClass): RateDecision {
  observe(fieldClass,'store','UNKNOWN');
  if (fieldClass === 'CREDENTIALS' || fieldClass === 'OUTBOUND') {
    // Holger #1793: unreadable policy refuses fail-closed classes even during LOG_ONLY; never use a cached mode.
    throw new RateLimited(fieldClass, DEFAULTS[fieldClass].windowSeconds);
  }
  return { admitted: true, retryAfterSeconds: 0, fieldClass };
}
export async function configFence(tx: RateTx, exclusive = false) {
  if (exclusive) await tx.$executeRaw`SELECT pg_advisory_xact_lock(1793, 0)`;
  else await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(1793, 0)`;
}
/** One actual-key numeric order, including aliases/absent buckets; never includes a window. */
function lockKey(key: string): bigint { return createHash('sha256').update('rate-limit:subject:'+key).digest().readBigInt64BE(); }
async function subjectLocks(tx: RateTx, keys: string[]) {
  const ordered = [...new Set(keys.map(k => lockKey(k)))].sort((a,b) => a < b ? -1 : a > b ? 1 : 0);
  for (const key of ordered) await tx.$executeRaw`SELECT pg_advisory_xact_lock(${key}::bigint)`;
}
function validateManifest(manifest: RateLimitManifest | null) {
  const ring = readRateKeys();
  if (!manifest || manifest.keyIds.length < 1 || manifest.keyIds.length > 2 || new Set(manifest.keyIds).size !== manifest.keyIds.length) throw new RateConfigurationError();
  const fingerprints = manifest.fingerprints as Record<string, string>;
  for (const id of manifest.keyIds) {
    const key = ring.keys.get(id);
    if (!key || fingerprints[id] !== keyFingerprint(key)) throw new RateConfigurationError();
  }
  return { manifest, keys: ring.keys };
}
export function validatePolicy(p: RateLimitPolicy): RateLimitPolicy {
  if (!RATE_CLASSES.includes(p.fieldClass as FieldClass) || !['LOG_ONLY','ENFORCING'].includes(p.enforcementMode) ||
    p.windowSeconds !== DEFAULTS[p.fieldClass as FieldClass].windowSeconds || p.retentionSeconds !== 86400 ||
    [p.principalLimit,p.keyLimit,p.ipLimit,p.version].some(n => !Number.isSafeInteger(n) || n < 1 || n > 2147483647)) throw new RateConfigurationError();
  return p;
}
/** Boot/first admin use only. Env seeds missing rows, never overwrites DB state; invalid configured keys refuse readiness. */
export async function seedRateConfig(tx: RateTx) {
  await configFence(tx, true);
  const ring = readRateKeys();
  const manifest = await tx.rateLimitManifest.findUnique({ where: { id: 'global' } });
  if (!manifest && (await tx.rateLimitPolicy.count() || await tx.rateLimitBucket.count() || await tx.rateLimitPolicyAudit.count())) throw new RateConfigurationError();
  if (!manifest) await tx.rateLimitManifest.create({ data: { id: 'global', keyIds: [ring.current], fingerprints: { [ring.current]: keyFingerprint(ring.keys.get(ring.current)!) } } });
  for (const fieldClass of RATE_CLASSES) {
    const exists = await tx.rateLimitPolicy.findUnique({ where: { fieldClass } });
    if (!exists && manifest) throw new RateConfigurationError();
    if (!exists) await tx.rateLimitPolicy.create({ data: { fieldClass, ...seedLimits(fieldClass) } });
    else validatePolicy(exists);
  }
  if (await tx.rateLimitPolicy.count() !== RATE_CLASSES.length) throw new RateConfigurationError();
  validateManifest(await tx.rateLimitManifest.findUnique({ where: { id: 'global' } }));
}
export async function assertRateReadiness(db: PrismaClient) {
  readRateKeys();
  await db.$transaction(seedRateConfig);
}
/** Read-only health/readiness validation, including a manifest changed by a live overlap transition. */
export async function checkRateConfiguration(db: PrismaClient): Promise<void> {
  readRateKeys();
  try {
    await db.$transaction(async tx => {
      await configFence(tx);
      validateManifest(await tx.rateLimitManifest.findUnique({ where: { id: 'global' } }));
      const policies=await tx.rateLimitPolicy.findMany();
      if (policies.length !== RATE_CLASSES.length) throw new RateConfigurationError();
      for (const p of policies) validatePolicy(p);
    });
  } catch(error) {
    // A transient policy-store read error does not take fail-open callers out of service (R209).
    // The health route independently checks the ordinary application DB pool.
    if (!storeUnavailable(error)) throw error;
  }
}
export class RateLimited extends GraphQLError {
  constructor(fieldClass: EnforcedClass, retryAfterSeconds: number) {
    super('Too many requests.', { extensions: { code: 'RATE_LIMITED', fieldClass, retryAfterSeconds } });
  }
}
/**
 * #5486 (cor:api:090:01): the regex-search throttle. Its bucket rows live in the shared table under this class
 * name; it has NO policy row (a new policy class would change what every older instance's readiness check counts), so
 * its numbers are constants here (Holger 2026-11-28: 10 per minute per caller, plus one in flight) read per call.
 */
export const REGEX_SEARCH_CLASS = 'REGEX_SEARCH' as const;
/**
 * #1418 (Holger's ruling 6, 2026-11-11): the server-owned chat turn and judge, 10 each per minute per user and App, in
 * the same constant-window buckets as the regex throttle (no policy row, for the same reason).
 */
export const CHAT_TURN_CLASS = 'CHAT_TURN' as const;
export const CHAT_JUDGE_CLASS = 'CHAT_JUDGE' as const;
type ConstantWindowClass = typeof REGEX_SEARCH_CLASS | typeof CHAT_TURN_CLASS | typeof CHAT_JUDGE_CLASS;
export type EnforcedClass = FieldClass | ConstantWindowClass;
export const REGEX_SEARCH_WINDOW_SECONDS = 60;
export const REGEX_SEARCH_PER_WINDOW = 10;
export const CHAT_TURN_WINDOW_SECONDS = 60;
export const CHAT_TURN_PER_WINDOW = 10;
/** Privacy-bounded metrics only. No subject, token, proof, IP or request text can enter here. */
function observe(fieldClass: EnforcedClass, dimension: 'principal'|'key'|'ip'|'store', mode: string) {
  console.info('rate-limit-observation', { fieldClass, dimension, mode });
}
/** A disconnected caller transaction cannot be repaired by a savepoint. Keep
 * the deciding failure rather than replacing it with the rollback's error. */
async function restoreSavepoint(tx: RateTx, name: 'rate_limit_policy'|'rate_limit_admission', original: unknown) {
  try {
    await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${name}`);
    await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${name}`);
  } catch {
    throw original;
  }
}
/** Policy read failures are separate from malformed configuration; rollback restores a usable caller transaction. */
async function policySnapshot(tx: RateTx, fieldClass: FieldClass) {
  await tx.$executeRawUnsafe('SAVEPOINT rate_limit_policy');
  try {
    if (!await tx.rateLimitManifest.findUnique({ where: { id: 'global' } })) await seedRateConfig(tx);
    await configFence(tx);
    const p=await tx.rateLimitPolicy.findUnique({ where: { fieldClass } });
    if (!p) throw new RateConfigurationError();
    validatePolicy(p);
    const {manifest,keys}=validateManifest(await tx.rateLimitManifest.findUnique({ where: { id: 'global' } }));
    await tx.$executeRawUnsafe('RELEASE SAVEPOINT rate_limit_policy');
    return {p,manifest,keys};
  } catch(error) {
    await restoreSavepoint(tx,'rate_limit_policy',error);
    if (storeUnavailable(error)) return null;
    throw error;
  }
}
function validateIdentity(identity: RateIdentity) {
  if (!identity.principal && !identity.ip) throw new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
  if (identity.internal && (!identity.principal?.startsWith('APP:') || identity.key || identity.ip)) throw new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
}
export interface RateDecision { admitted: boolean; retryAfterSeconds: number; fieldClass: FieldClass }
/** Caller supplies the transaction: consent proof and counters share commit/rollback. */
export async function admitRateInTx(tx: RateTx, fieldClass: FieldClass, identity: RateIdentity): Promise<RateDecision> {
  readRateKeys(); // Configuration/readiness failures are never a store-outage fail-open path.
  validateIdentity(identity);
  const snapshot=await policySnapshot(tx,fieldClass);
  if (!snapshot) return unknownMode(fieldClass);
  const {p,manifest,keys}=snapshot;
  const closed = fieldClass === 'CREDENTIALS' || fieldClass === 'OUTBOUND';
  if (!identity.ip && !identity.internal) {
    observe(fieldClass, 'ip', p.enforcementMode);
    if (closed && p.enforcementMode === 'ENFORCING') throw new RateLimited(fieldClass, p.windowSeconds);
  }
  const dimensions: Array<{ dim: 'principal'|'key'|'ip'; subject: string; limit: number }> = [];
  if (identity.principal) dimensions.push({ dim: 'principal', subject: identity.principal, limit: p.principalLimit });
  if (identity.key) dimensions.push({ dim: 'key', subject: identity.key, limit: p.keyLimit });
  if (identity.ip) dimensions.push({ dim: 'ip', subject: identity.ip, limit: p.ipLimit });
  const aliases = dimensions.map(d => ({ ...d, aliases: manifest.keyIds.map(id => `${id}:${createHmac('sha256', keys.get(id)!).update(JSON.stringify(['v1',fieldClass,d.dim,d.subject])).digest('hex')}`) }));
  // A savepoint contains an aborted SQL statement before a fail-open decision; no partial counter writes survive.
  await tx.$executeRawUnsafe('SAVEPOINT rate_limit_admission');
  try {
    await subjectLocks(tx, aliases.flatMap(d => d.aliases.map(s => `${fieldClass}:${d.dim}:${s}`)));
    const [{ now }] = await tx.$queryRaw<Array<{now: Date}>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
    const windowStart = new Date(Math.floor(now.getTime() / (p.windowSeconds * 1000)) * p.windowSeconds * 1000);
    const retry = Math.max(1, Math.ceil((windowStart.getTime() + p.windowSeconds*1000 - now.getTime()) / 1000));
    const counts: Array<{ dim: typeof aliases[number]; used: bigint }> = [];
    let over = false;
    for (const d of aliases) {
      const rows = await tx.rateLimitBucket.findMany({ where: { fieldClass, dimension: d.dim, subject: { in: d.aliases }, windowStart }, select: { used: true } });
      const used = rows.reduce((m,r) => r.used > m ? r.used : m, 0n);
      counts.push({ dim: d, used });
      if (used >= BigInt(d.limit)) { over = true; observe(fieldClass, d.dim, p.enforcementMode); }
    }
    if (over && p.enforcementMode === 'ENFORCING') throw new RateLimited(fieldClass, retry);
    for (const { dim: d, used } of counts) for (const subject of d.aliases) {
      if (used >= MAX_COUNT) throw new RateConfigurationError();
      await tx.rateLimitBucket.upsert({ where: { fieldClass_dimension_subject_windowStart: { fieldClass, dimension: d.dim, subject, windowStart } },
        create: { id: generateId(), fieldClass, dimension: d.dim, subject, windowStart, used: used+1n, expiresAt: new Date(windowStart.getTime()+p.windowSeconds*1000+RETENTION_MS) }, update: { used: used+1n } });
    }
    await tx.$executeRawUnsafe('RELEASE SAVEPOINT rate_limit_admission');
    return { admitted: true, retryAfterSeconds: over ? retry : 0, fieldClass };
  } catch (error) {
    await restoreSavepoint(tx,'rate_limit_admission',error);
    if (error instanceof RateLimited || error instanceof RateConfigurationError || !storeUnavailable(error)) throw error;
    observe(fieldClass, 'store', p.enforcementMode);
    if (p.enforcementMode === 'ENFORCING' && closed) throw new RateLimited(fieldClass, p.windowSeconds);
    return { admitted: true, retryAfterSeconds: 0, fieldClass };
  }
}
export async function admitRate(db: PrismaClient, fieldClass: FieldClass, identity: RateIdentity) {
  readRateKeys();
  validateIdentity(identity);
  if (!RATE_CLASSES.includes(fieldClass)) throw new RateConfigurationError();
  try { return await db.$transaction(tx => admitRateInTx(tx, fieldClass, identity)); }
  catch (error) {
    if (!storeUnavailable(error)) throw error;
    return unknownMode(fieldClass);
  }
}
// A GraphQL operation shares one Context across sibling aliases. Queue BEFORE
// opening admission transactions, so one wide operation cannot occupy the pool
// with connections all waiting on its own principal. Every alias still charges.
const operationAdmissions=new WeakMap<object,Promise<void>>();
export async function admitOperationRate(operation: object, db: PrismaClient, fieldClass: FieldClass, identity: RateIdentity) {
  const previous=operationAdmissions.get(operation) ?? Promise.resolve();
  let release!:()=>void;
  const done=new Promise<void>(r=>release=r);
  operationAdmissions.set(operation,done);
  await previous;
  try {return await admitRate(db,fieldClass,identity);}
  finally {release();if(operationAdmissions.get(operation)===done)operationAdmissions.delete(operation);}
}
/** Cleanup uses the same config→subject order and checks expiry after waits; never refreshes a refusal. */
export async function cleanupRateBuckets(db: PrismaClient, take = 200) {
  return db.$transaction(async tx => {
    await configFence(tx);
    // One fleet-wide cleanup batch owns candidate selection at a time, so
    // processes do not select the same rows before waiting on subject locks.
    const [{ acquired }] = await tx.$queryRaw<Array<{acquired:boolean}>>`SELECT pg_try_advisory_xact_lock(1793, 1) AS acquired`;
    if (!acquired) return {count:0};
    const candidates = await tx.rateLimitBucket.findMany({ where: { expiresAt: { lt: new Date() } }, take: Math.min(200,Math.max(1,take)), orderBy: { expiresAt: 'asc' } });
    await subjectLocks(tx,candidates.map(r => `${r.fieldClass}:${r.dimension}:${r.subject}`));
    const [{now}] = await tx.$queryRaw<Array<{now:Date}>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
    return tx.rateLimitBucket.deleteMany({ where: { id: { in: candidates.map(r => r.id) }, expiresAt: { lt: now } } });
  });
}

/**
 * #5486: admit one regex statement for the caller: a fixed 60 s window of at most REGEX_SEARCH_PER_WINDOW per
 * PRINCIPAL (a second credential of the same person shares the count; an identity with no principal is counted by its
 * IP). A refused attempt is not counted. Same keyed, aliased, locked buckets as admitRateInTx. An unavailable store
 * admits (a read class, as FAN_OUT_READS); a bad keyring or manifest refuses like every other admission.
 */
export async function admitRegexSearchRate(db: PrismaClient, identity: RateIdentity): Promise<void> {
  await admitConstantWindow(db, REGEX_SEARCH_CLASS, REGEX_SEARCH_PER_WINDOW, REGEX_SEARCH_WINDOW_SECONDS, identity);
}

/**
 * #1418: admit one server-owned chat turn (`CHAT_TURN`) or judge (`CHAT_JUDGE`) for a signed-in user in one App: at most
 * {@link CHAT_TURN_PER_WINDOW} per {@link CHAT_TURN_WINDOW_SECONDS} s, counted per (user, App), never per anything the
 * request carries (cor:api:260:02). A refused attempt is not counted; refused with `RATE_LIMITED` and `retryAfterSeconds`.
 */
export async function admitChatTurnRate(
  db: PrismaClient,
  kind: typeof CHAT_TURN_CLASS | typeof CHAT_JUDGE_CLASS,
  who: { userId: string; appId: string | null },
): Promise<void> {
  const identity: RateIdentity = { principal: `USER:${who.userId}|APP:${who.appId ?? '-'}`, internal: false };
  await admitConstantWindow(db, kind, CHAT_TURN_PER_WINDOW, CHAT_TURN_WINDOW_SECONDS, identity);
}

/** The constant-window admission the regex throttle and the chat turn share: keyed, aliased, locked buckets. */
async function admitConstantWindow(db: PrismaClient, fieldClass: ConstantWindowClass, perWindow: number, windowSeconds: number, identity: RateIdentity): Promise<void> {
  readRateKeys();
  validateIdentity(identity);
  const dim = identity.principal ? 'principal' as const : 'ip' as const;
  const subject = identity.principal ?? identity.ip!;
  try {
    await db.$transaction(async tx => {
      const manifest = await tx.rateLimitManifest.findUnique({ where: { id: 'global' } });
      if (!manifest) await seedRateConfig(tx);
      await configFence(tx);
      const { manifest: m, keys } = validateManifest(await tx.rateLimitManifest.findUnique({ where: { id: 'global' } }));
      const aliases = m.keyIds.map(id => `${id}:${createHmac('sha256', keys.get(id)!).update(JSON.stringify(['v1',fieldClass,dim,subject])).digest('hex')}`);
      await subjectLocks(tx, aliases.map(s => `${fieldClass}:${dim}:${s}`));
      const [{ now }] = await tx.$queryRaw<Array<{now: Date}>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
      const windowMs = windowSeconds * 1000;
      const windowStart = new Date(Math.floor(now.getTime() / windowMs) * windowMs);
      const retry = Math.max(1, Math.ceil((windowStart.getTime() + windowMs - now.getTime()) / 1000));
      const rows = await tx.rateLimitBucket.findMany({ where: { fieldClass: fieldClass, dimension: dim, subject: { in: aliases }, windowStart }, select: { used: true } });
      const used = rows.reduce((mx, r) => r.used > mx ? r.used : mx, 0n);
      if (used >= BigInt(perWindow)) { observe(fieldClass, dim, 'ENFORCING'); throw new RateLimited(fieldClass, retry); }
      for (const subj of aliases) await tx.rateLimitBucket.upsert({
        where: { fieldClass_dimension_subject_windowStart: { fieldClass: fieldClass, dimension: dim, subject: subj, windowStart } },
        create: { id: generateId(), fieldClass: fieldClass, dimension: dim, subject: subj, windowStart, used: used + 1n, expiresAt: new Date(windowStart.getTime() + windowMs + RETENTION_MS) },
        update: { used: used + 1n } });
    });
  } catch (error) {
    if (error instanceof RateLimited || error instanceof RateConfigurationError || !storeUnavailable(error)) throw error;
    observe(fieldClass, 'store', 'ENFORCING');
  }
}

/**
 * #5486, #5498 (cor:api:090:01): one regex statement in flight per caller, across the FLEET. A second concurrent attempt
 * is refused (not queued) with the same RATE_LIMITED code; the wait it names is the statement budget, the longest the
 * first can still run, because provider.regexSearch applies `SET LOCAL statement_timeout` of regexSearchTimeoutMs() to
 * its own transaction (#415 slice 1).
 *
 * The slot is decided by `takeSlot`, which `run` must hand to the provider: a transaction-scoped advisory lock
 * (`pg_try_advisory_xact_lock`) taken inside regexSearch's own transaction before the statement, so it is released at
 * commit, rollback and a statement-timeout cancel, never left on a pooled connection's session. Its key is
 * {@link regexSlotKey}: the identity the 10-per-60s window counts (the principal; the client address when there is
 * none), never anything from the request. The in-memory set is only an early refusal within this process, so a
 * same-process second attempt is refused before it spends the window; the lock decides.
 */
const regexInFlight = new Set<string>();
/** The caller's slot key text: the window's identity, class-prefixed so it cannot meet another lock class's key. */
export function regexSlotKey(identity: RateIdentity): string {
  return `regex-search:${identity.principal ?? `ip:${identity.ip ?? ''}`}`;
}
/** Takes the caller's fleet-wide slot in `tx` or refuses; given to `run` by {@link withRegexSearchSlot}. */
export type RegexSlot = (tx: Prisma.TransactionClient) => Promise<void>;
export async function withRegexSearchSlot<T>(db: PrismaClient, identity: RateIdentity, budgetMs: number, run: (takeSlot: RegexSlot) => Promise<T>): Promise<T> {
  const key = regexSlotKey(identity);
  const refusal = () => new RateLimited(REGEX_SEARCH_CLASS, Math.max(1, Math.ceil(budgetMs / 1000)));
  if (regexInFlight.has(key)) throw refusal();
  regexInFlight.add(key);
  try {
    await admitRegexSearchRate(db, identity);
    // hashtextextended: a 64-bit key, so a collision with another caller (which would refuse them) is negligible.
    return await run(async (tx) => {
      const [{ taken }] = await tx.$queryRaw<Array<{ taken: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS taken`;
      if (!taken) throw refusal();
    });
  } finally { regexInFlight.delete(key); }
}
