# Finishing an OAuth login on a host with no browser

Governing rule: `cor:aut:030:01`, "A code-entry completion for a host with no browser"
(Decided by Holger 2026-11-25 on hadron-server#5125, built in the server by #5177). This page is
the parameter documentation that rule lists as "Not built, stated" (hadron-server#5508).

## The problem

A client that signs in through `/oauth/authorize` usually registers a **loopback** redirect address,
such as `http://localhost:64061/callback` or `http://127.0.0.1:8765/callback`, and listens on it.
After consent the browser is sent there. When the client runs on another computer (over SSH, in a
container, on a server), the browser cannot reach that listener and shows "This site can't be
reached". The login looks broken, although the address bar holds the authorization code.

## `code_delivery=page`

A client that can accept a pasted code asks for it on the authorize request:

```
GET /oauth/authorize?response_type=code&client_id=…&redirect_uri=…&code_challenge=…
    &code_challenge_method=S256&resource=…&state=…&code_delivery=page
```

| `code_delivery` | What happens after consent |
|---|---|
| absent or empty | Today's redirect to `redirect_uri` with `code` and `state`. |
| `page` | No redirect. The page shows a code `<handle>.<secret>` (16 and 64 hex characters) for the user to type into the client. |
| anything else, or repeated | `invalid_request` redirect, no code issued. |

What does not change with `page`:

- The code is the ordinary authorization grant: single-use, about 10 minutes, hashed at rest, and
  useless without the client's PKCE verifier. Redeem it at `/oauth/token` exactly like a redirected
  code, with the same `client_id`, `redirect_uri`, `resource` and `code_verifier`.
- Sign-in and consent are the same, and the code is shown only after consent.
- Wrong, expired and used codes all get one 400 `invalid_grant`, "code is unknown". A pending login
  allows 5 wrong entries and is then dead.
- The consented form's signature covers the choice, so adding or dropping the parameter after
  consent is refused.

**The server never decides this for the client.** It does not probe the loopback address, read the
user agent or guess from timing. The code page appears only when the request asks for it. A client
that cannot accept a pasted code should not ask, because the user would have nowhere to type it.

## The consent page's loopback line

When the approval will redirect to a loopback address (host `localhost`, an address in
`127.0.0.0/8`, or `[::1]`, over http or https) and the request did not ask for the code page, the
consent page shows one line under "Returns to:". It says what to do if the next page can't be
reached: copy the full address from the address bar into the client if it asks for one, or, for the
Hadron CLI, use `hadron auth login --no-browser`. The line is chosen from the registered redirect
address alone, and the redirect, the code and its lifetime are unchanged (hadron-server#5508).

## Clients

| Client | Redirect it registers | Can it send `code_delivery=page`? | What a user on a headless host does |
|---|---|---|---|
| Hadron CLI (`hadron auth login`) | `http://127.0.0.1:<random port>/callback` | **Yes.** It sends it with `--no-browser`, and by itself when no browser can be opened (hadron-cli `internal/auth/code_entry.go`, `LoginOptions.CodeEntry` in `internal/auth/strategy.go`, built by hadron-cli#3191). | Run `hadron auth login --no-browser`, open the printed address on any device, type the code shown back into the terminal. |
| Claude Code (remote MCP server, `claude mcp add --transport http …`) | `http://localhost:<random port>/callback` | **No.** Its documented OAuth settings are the metadata URL, scopes, client id and callback port; it adds no authorize parameters. | Paste the **full callback URL** from the browser's address bar into Claude Code's prompt, or run `claude mcp login <name>` (or `--no-browser`) in an interactive terminal, which prints the authorization address and asks for that URL. (Claude Code's MCP documentation, https://code.claude.com/docs/en/mcp, read 2026-11-29.) |

The screenshot on hadron-server#5508 shows `localhost:<port>/callback?code=…` with a random port and
names no client. That is Claude Code's documented form, not the Hadron CLI's (which uses
`127.0.0.1`). It is therefore most likely Claude Code, and its user completes the login by pasting
the address-bar URL into Claude Code, which the consent page's loopback line now says.
