/**
 * #5508 (hrn:node:hadronmemory.com:specs:cor:aut:030:01): the consent page tells the user what to do when the approval
 * will redirect to a loopback address the browser may not reach (the client runs on another computer). The line is
 * chosen ONLY from the registered redirect address the request already names, never from anything inferred about the
 * client's host, and it changes nothing the page submits: same form, same grant, same token semantics.
 */
import { describe, it, expect } from 'vitest';
import { parseHTML } from 'linkedom';
import { renderConsent } from './oauth.js';
import { LOOPBACK, NOT_LOOPBACK } from './loopbackRedirect5508.fixture.js';

const base = {
  clientName: 'Test Client',
  oauthScopes: ['mcp'] as const,
  resource: 'https://hadron.example/mcp',
  clientId: 'client-1',
  codeChallenge: 'a'.repeat(43),
  codeChallengeMethod: 'S256',
  state: 'state',
  csrfToken: 'csrf',
  grantProof: 'proof',
};
type Doc = ReturnType<typeof parseHTML>['document'];
const page = (redirectUri: string, codeDelivery?: 'redirect' | 'page') =>
  parseHTML(renderConsent({ ...base, redirectUri, ...(codeDelivery ? { codeDelivery } : {}) })).document;
const guidance = (doc: Doc) => doc.querySelector('#loopback-guidance');
const formFields = (doc: Doc) =>
  [...doc.querySelectorAll('form input, form button')].map((i) => `${i.getAttribute('name')}=${i.getAttribute('value')}`);


describe('#5508 consent page: guidance before a loopback redirect', () => {
  it.each(LOOPBACK)('(b) a loopback redirect target %s shows the guidance line, next to the return address', (uri) => {
    const doc = page(uri);
    const line = guidance(doc);
    expect(line).not.toBeNull();
    expect(line!.textContent).toContain('can’t be reached');
    expect(line!.textContent).toContain('paste it into the application');
    expect(line!.textContent).toContain('hadron auth login --no-browser');
    // It sits directly under "Returns to:", the only redirect-target text on the page.
    expect(line!.previousElementSibling?.textContent).toMatch(/^Returns to: /);
  });

  it.each(NOT_LOOPBACK)('(b) a non-loopback redirect target %s shows no guidance line', (uri) => {
    expect(guidance(page(uri))).toBeNull();
  });

  it('(b) a request that asked for the code page (code_delivery=page) shows no guidance: there is no redirect to fail', () => {
    expect(guidance(page('http://localhost:64061/callback', 'page'))).toBeNull();
    expect(guidance(page('http://localhost:64061/callback', 'redirect'))).not.toBeNull();
  });

  it('must hold: the guidance changes nothing the page submits (same hidden fields, same action, no code_delivery)', () => {
    const withLine = page('http://localhost:64061/callback');
    const html = withLine.documentElement.outerHTML;
    expect(html).not.toContain('code_delivery');
    expect(withLine.querySelector('form')?.getAttribute('action')).toBe('/oauth/authorize');
    expect(formFields(withLine)).toEqual([
      '_csrf=csrf', 'grant_proof=proof', 'client_id=client-1', 'redirect_uri=http://localhost:64061/callback',
      `code_challenge=${'a'.repeat(43)}`, 'code_challenge_method=S256', 'resource=https://hadron.example/mcp',
      'scope=mcp', 'state=state', 'decision=deny', 'decision=approve',
    ]);
    // Removing the one guidance paragraph leaves exactly the page a non-loopback target gets, apart from the
    // redirect values themselves.
    guidance(withLine)!.remove();
    const plain = page('https://client.example/callback');
    const norm = (doc: Doc) =>
      doc.documentElement.outerHTML
        .replaceAll('http://localhost:64061/callback', 'R').replaceAll('localhost:64061', 'A')
        .replaceAll('https://client.example/callback', 'R').replaceAll('client.example', 'A')
        .replace(/\n\s*\n/g, '\n');
    expect(norm(withLine)).toBe(norm(plain));
  });

  it('the guidance text carries no request value: the client name cannot inject into it', () => {
    const doc = parseHTML(renderConsent({ ...base, clientName: '<b>x</b>', redirectUri: 'http://localhost:1/callback' })).document;
    expect(guidance(doc)!.innerHTML).not.toContain('<b>');
  });
});
