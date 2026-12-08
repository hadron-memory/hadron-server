/**
 * #4528 — the App key URN, `hrn:appkey:<root>:<app-slug>:<key-id>`
 * (hrn:node:hadronmemory.com:specs:cor:urn:010:01, App key row, Decided: Holger's answer A, 2026-11-26).
 *
 * An App key has NO `urn` column: the URN is computed on read from the App's CURRENT urn plus the key's id, through
 * urn-lib's `composeAppKeyUrnV2` (0.0.26, which also fixes the type's arity at two segments; reached through urnEmit's `emitAppKeyUrnV2`, which reads the App urn as `App.urn` does). The leaf is the id,
 * never the label (free text, renameable) and never the preview or hash (derived from the secret), so the URN is
 * 1:1 with the row and carries nothing secret. Nothing in the server spells the appkey URN prefix itself.
 *
 * The parse half resolves the App BY REFERENCE (`resolveAppRef`, which walks the App's rename alias map), exactly as
 * a grant or worker URN does, so an App rename never breaks a key URN; the key is then the LIVE row whose id is the
 * leaf AND whose App is the resolved one. This module answers IDENTITY only, never authorization: the one caller
 * (`resolveUrn`'s `appkey` arm) applies the key-list gate afterwards and conceals every miss as the same null.
 */
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { composeUrnV2, parseUrnV2, UrnNotQualifiedError, UrnParseError } from '../../../../shared/lib/urn.js';
import { emitAppKeyUrnV2 } from '../../../../shared/lib/urnEmit.js';
import { AppKeyNotFoundError, AppNotFoundError } from '../../../../shared/lib/entityRef/errors.js';
import { resolveAppRef } from './appRef.js';

/**
 * Compose `hrn:appkey:<root>:<app-slug>:<key-id>` from the App's stored bare urn and the key's id, through urnEmit's
 * {@link emitAppKeyUrnV2}: the stored urn is read as `App.urn` reads it, and `composeAppKeyUrnV2` refuses an empty root
 * or slug and a slug or id outside the atom grammar. Throws on an App urn that is not one root and one slug.
 */
export function composeAppKeyUrn(appUrn: string, keyId: string): string {
  return emitAppKeyUrnV2(appUrn, keyId);
}

/**
 * Parse an App key URN's grammar, pure, no database. Throws {@link UrnNotQualifiedError} for a malformed URN, a wrong
 * arity (parseUrnV2 enforces the fixed two segments) or another type.
 */
export function parseAppKeyUrn(ref: string): { root: string; appSlug: string; keyId: string } {
  const trimmed = (ref ?? '').trim();
  let p: ReturnType<typeof parseUrnV2>;
  try {
    p = parseUrnV2(trimmed);
  } catch (err) {
    throw new UrnNotQualifiedError(trimmed, err instanceof UrnParseError ? err : undefined);
  }
  if (p.type !== 'appkey') throw new UrnNotQualifiedError(trimmed);
  return { root: p.root, appSlug: p.segments[0]!, keyId: p.segments[1]! };
}

/**
 * Resolve an App key URN to its live key and App. Throws {@link AppKeyNotFoundError} when the App does not resolve or
 * the leaf names no live key of THAT App (another App's key id under this slug names nothing), and
 * {@link UrnNotQualifiedError} for a malformed one. Identity only: the caller gates.
 */
export async function resolveAppKeyUrn(
  db: Pick<PrismaClient, 'app' | 'appKey' | 'urnAlias'>,
  ref: string,
): Promise<{ id: string; appId: string }> {
  const { root, appSlug, keyId } = parseAppKeyUrn(ref);
  let appId: string;
  try {
    ({ id: appId } = await resolveAppRef(db, composeUrnV2('app', root, appSlug)));
  } catch (err) {
    if (err instanceof AppNotFoundError) throw new AppKeyNotFoundError(ref);
    throw err;
  }
  // The App scope is part of the lookup, not a check after it: a key of another App never matches.
  const row = await db.appKey.findFirst({ where: { id: keyId, appId, revokedAt: null }, select: { id: true, appId: true } });
  if (!row) throw new AppKeyNotFoundError(ref);
  return row;
}
