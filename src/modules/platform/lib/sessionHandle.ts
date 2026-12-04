/**
 * #5857 (H1 of plans:mcp-scale) — the friendly handle of a session.
 *
 * A chat on a sessionless `/mcp` connection names its session in a `session` argument (or the `X-Hadron-Session`
 * header). The id works, but it is long and a context loss drops it, so the server also mints a short handle in the
 * call that OPENS the session and shows it back (cor:dmo:070:05: the id stays caller-generated; the handle is the
 * server's). The form is not pinned (ruling 2 of the 2026-11-20 sessionless decision): callers treat it as opaque.
 *
 * Never a credential: it resolves only as (user, handle) among that user's own OPEN sessions, so it names nothing a
 * person could not already name by id, and a request carrying no user (a pure App key) cannot use it.
 * A client never chooses it, so uniqueness is the server's: a per-user advisory lock serializes minting, and the
 * partial unique index `sessions_user_handle_open_uniq` is the backstop.
 */
import { randomInt } from 'node:crypto';
import type { Prisma } from '../../../generated/prisma/index.js';

const ADJECTIVES = [
  'amber', 'brisk', 'calm', 'dusty', 'eager', 'faint', 'gentle', 'hazel', 'ivory', 'jolly', 'keen', 'lucid', 'mellow',
  'nimble', 'opal', 'plain', 'quiet', 'rapid', 'sunny', 'tidy', 'umber', 'vivid', 'witty', 'young', 'zesty', 'bold',
  'crisp', 'deft', 'fond', 'glad', 'hardy', 'lively',
];
const NOUNS = [
  'heron', 'otter', 'falcon', 'maple', 'cedar', 'comet', 'harbor', 'meadow', 'pebble', 'ripple', 'summit', 'thistle',
  'willow', 'badger', 'cricket', 'dolphin', 'ember', 'fjord', 'glacier', 'hollow', 'island', 'juniper', 'kestrel',
  'lantern', 'marten', 'nettle', 'orchard', 'puffin', 'quartz', 'raven', 'spruce', 'tundra',
];

/** The retry budget: how many random candidates are tried before minting refuses loudly. A collision needs a candidate that is already one of this user's open handles, so only a user with a very large number of open sessions gets near it. */
const MAX_ATTEMPTS = 25;

/** The normal form a handle is stored and looked up in. */
export function normalizeSessionHandle(raw: string): string {
  return raw.trim().toLowerCase();
}

function candidate(): string {
  return `${ADJECTIVES[randomInt(ADJECTIVES.length)]}-${NOUNS[randomInt(NOUNS.length)]}-${randomInt(10, 100)}`;
}

/**
 * Mint a handle for `userId`, free among that user's open sessions. Must run in the transaction that creates the
 * session: the advisory lock lives until it ends, so two openings of one user's sessions cannot both pick one name.
 */
export async function mintSessionHandle(tx: Prisma.TransactionClient, userId: string): Promise<string> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`session-handle:${userId}`}))`;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const handle = candidate();
    const taken = await tx.session.findFirst({
      where: { userId, handle, endedAt: null, deletedAt: null },
      select: { id: true },
    });
    if (!taken) return handle;
  }
  throw new Error('could not mint a free session handle');
}
