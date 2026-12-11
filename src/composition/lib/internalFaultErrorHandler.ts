/**
 * Express's final error handler (#1789, cor:api:260:01), the last thing the server mounts.
 *
 * It lives in the composition because it is where three modules' answers meet: `platform`'s superseded-session
 * refusal, `auth`'s store-busy fault, and the generic envelope of `shared/lib/internalFault.ts` for everything else.
 * `shared` imports no module (#6153, Q4), so the handler that knows the typed faults cannot sit beside the envelope.
 */
import type { NextFunction, Request, Response } from 'express';
import { respondSessionSuperseded } from '../../modules/platform/lib/sessionSuperseded.js';
import { respondAuthStoreBusy } from '../../modules/auth/lib/authStoreBusy.js';
import { respondInternalFault } from '../../shared/lib/internalFault.js';

/**
 * Express's final error handler. A client-class status (body-parser's 400/413, ...) is a framework refusal and keeps
 * today's handling until it is ruled on; only a fault is genericized.
 */
export function internalFaultErrorHandler(err: unknown, _req: Request, res: Response, next: NextFunction): void {
  if (respondSessionSuperseded(res, err)) return;
  // #4471: a typed retryable store-busy fault from the auth middleware is not genericized — the
  // caller must see AUTH_STORE_BUSY to back off and resend the same key, not read the generic
  // envelope as "bad key". The same carve-out shape respondSessionSuperseded established.
  if (respondAuthStoreBusy(res, err)) return;
  const e = err as { status?: unknown; statusCode?: unknown } | null;
  const status = e?.status ?? e?.statusCode;
  if (res.headersSent || (typeof status === 'number' && status >= 400 && status < 500)) {
    next(err);
    return;
  }
  respondInternalFault(res, 'express', err);
}
