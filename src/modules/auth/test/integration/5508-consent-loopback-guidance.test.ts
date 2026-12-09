/**
 * #5508 (hrn:node:hadronmemory.com:specs:cor:aut:030:01): the consent page the server serves at GET /oauth/authorize
 * carries the loopback guidance line exactly when the request's registered redirect is a loopback address and the
 * request did not ask for the code page. The approval itself is unchanged: it still redirects with code and state.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { parseHTML } from 'linkedom';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { signJwt } from '../../auth/jwt.js';
import { generateId } from '../../../../shared/lib/id.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../composition/test/startServerFixture.js';

let server: Server;
let baseUrl: string;
let cookie: string;
const LOOPBACK = 'http://localhost:64061/callback';
const WEB = 'https://client.example/callback';
const RESOURCE = 'https://hadron.example/mcp';
const CLIENT = `dcr_${'e'.repeat(32)}`;

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });
beforeEach(async () => {
  await cleanDb(db);
  await db.oAuthClient.create({ data: { clientId: CLIENT, clientName: 'Loopback Client', redirectUris: [LOOPBACK, WEB] } });
  const user = await db.user.create({ data: { id: generateId(), handle: 'loopback5508', githubUsername: 'loopback5508', roles: ['CONTRIBUTOR'] } });
  cookie = `hadron_token=${await signJwt({ sub: user.id, roles: ['CONTRIBUTOR'] })}`;
});

const challenge = () => createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url');
async function consentPage(redirectUri: string, extra: Record<string, string> = {}) {
  const p = new URLSearchParams({
    response_type: 'code', client_id: CLIENT, redirect_uri: redirectUri, code_challenge: challenge(),
    code_challenge_method: 'S256', resource: RESOURCE, state: 'st8', ...extra,
  });
  const res = await fetch(`${baseUrl}/oauth/authorize?${p}`, { redirect: 'manual', headers: { cookie } });
  expect(res.status).toBe(200);
  return { res, html: await res.text() };
}

describe('#5508 consent page served by GET /oauth/authorize', () => {
  it('a loopback redirect gets the guidance line, and the approval still redirects there with code and state', async () => {
    const { res, html } = await consentPage(LOOPBACK);
    const doc = parseHTML(html).document;
    expect(doc.querySelector('#loopback-guidance')?.textContent).toContain('hadron auth login --no-browser');
    const fields: Record<string, string> = { decision: 'approve' };
    for (const input of doc.querySelectorAll('form input[type="hidden"]')) fields[input.getAttribute('name')!] = input.getAttribute('value') ?? '';
    expect(Object.keys(fields)).not.toContain('code_delivery');
    const csrf = res.headers.get('set-cookie')!.match(/_hadron_csrf=([^;]+)/)![1];
    const post = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `${cookie}; _hadron_csrf=${csrf}` },
      body: new URLSearchParams(fields).toString(),
    });
    expect(post.status).toBe(302);
    const u = new URL(post.headers.get('location')!);
    expect(`${u.origin}${u.pathname}`).toBe(LOOPBACK);
    expect(u.searchParams.get('code')).toMatch(/^[0-9a-f]{64}$/);
    expect(u.searchParams.get('state')).toBe('st8');
  });

  it('a web redirect gets no guidance line', async () => {
    expect(parseHTML((await consentPage(WEB)).html).document.querySelector('#loopback-guidance')).toBeNull();
  });

  it('a loopback redirect that asked for the code page gets no guidance line', async () => {
    const { html } = await consentPage(LOOPBACK, { code_delivery: 'page' });
    expect(html).toContain('name="code_delivery"');
    expect(parseHTML(html).document.querySelector('#loopback-guidance')).toBeNull();
  });
});
