/**
 * #5508: is a registered redirect address a loopback address (RFC 8252 section 7.3: the client listens on the user's
 * own computer)? The consent page uses it to add one guidance line before such a redirect: a browser on ANOTHER
 * computer cannot reach that listener and halts at "can't be reached".
 *
 * The input is ONLY the already-validated registered redirect URI the request names, the same input as
 * `redirectAnchor`. It reads nothing about the client's host (no probe, no user agent, no timing): the code page is
 * chosen by the request alone (hrn:node:hadronmemory.com:specs:cor:aut:030:01), and this only decides whether a
 * sentence of help is shown.
 *
 * Loopback: an http or https URL whose host is exactly `localhost` (case-insensitive, as the URL parser folds it),
 * an IPv4 address in 127.0.0.0/8, or `[::1]`. Lookalikes (`localhost.example`, `127.0.0.1.nip.io`, subdomains of
 * `localhost`), custom schemes and anything unparseable are not.
 */
export function isLoopbackRedirect(registeredRedirectUri: string): boolean {
  let url: URL;
  try {
    url = new URL(registeredRedirectUri);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const host = url.hostname;
  if (host === 'localhost' || host === '[::1]') return true;
  // The WHATWG parser canonicalizes an IPv4 host to dotted-decimal, so a host matching this shape is an address,
  // never a name; a name such as 127.0.0.1.nip.io keeps its extra labels and fails the match.
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return v4 !== null && v4[1] === '127';
}
