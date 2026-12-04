/**
 * Shared OAuth consent scaffolding for the tests that drive `/oauth/authorize` over real HTTP (#5585 item 9): the
 * authorize URL, the consent page fetch with its CSRF cookie and grant proof scraped, and the form POST. One copy, so
 * `oauthConsentDeletedUser5540.test.ts` and `billingOnlyPrincipal5097.test.ts` cannot drift apart.
 */
export interface ConsentParams {
  base: string;
  clientId: string;
  redirect: string;
  resource: string;
  state?: string;
  scope?: string;
  /** S256 challenge; default a fixed 43-character value. Set it when the test redeems the code. */
  challenge?: string;
  /** Send no `state` at all. */
  noState?: boolean;
}

const CHALLENGE = 'a'.repeat(43);
const challengeOf = (p: ConsentParams) => p.challenge ?? CHALLENGE;

export const authorizeUrl = (p: ConsentParams): string => `${p.base}/oauth/authorize?${new URLSearchParams({
  response_type: 'code', client_id: p.clientId, redirect_uri: p.redirect, code_challenge: challengeOf(p),
  code_challenge_method: 'S256', resource: p.resource, scope: p.scope ?? 'mcp', ...(p.noState ? {} : { state: p.state ?? '' }),
})}`;

/** The consent page for `cookie`, and a `post()` that submits its form (optionally with changed fields). */
export async function openConsent(p: ConsentParams, cookie: string) {
  const page = await fetch(authorizeUrl(p), { redirect: 'manual', headers: { cookie } });
  if (page.status !== 200) return { page, post: undefined };
  const html = await page.text();
  const csrfCookie = page.headers.getSetCookie().map((c) => c.match(/^_hadron_csrf=([^;]+)/)?.[1]).find(Boolean)!;
  const fields: Record<string, string> = {
    _csrf: html.match(/name="_csrf"\s+value="([^"]+)"/)![1], decision: 'approve', client_id: p.clientId, redirect_uri: p.redirect,
    code_challenge: challengeOf(p), code_challenge_method: 'S256', resource: p.resource, scope: p.scope ?? 'mcp',
    ...(p.noState ? {} : { state: p.state ?? '' }),
    grant_proof: html.match(/name="grant_proof"\s+value="([^"]+)"/)![1],
  };
  const post = (override: Record<string, string> = {}) => fetch(`${p.base}/oauth/authorize`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `${cookie}; _hadron_csrf=${csrfCookie}` },
    body: new URLSearchParams({ ...fields, ...override }).toString(),
  });
  return { page, post, html, fields };
}
