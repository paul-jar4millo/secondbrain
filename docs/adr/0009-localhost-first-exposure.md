# 0009. Bind to localhost and leave network exposure to the deployer

- Status: Accepted
- Date: 2026-12-03
- Edited: 2026-12-03 ("laptop" restated as "the owner's own computer"; the decision is unchanged)
- Supersedes: [ADR-0003](0003-private-pwa-over-tailnet.md)

## Context and problem

ADR-0003 served the web app on a private VPN and took the user's identity
from headers the VPN adds. That ties every install to one VPN product, and it
makes the network the only authentication: an install placed behind a public
reverse proxy would have none.

The project runs on the owner's own computer and on servers. The two cases
need different exposure: nothing on a personal computer; SSH, a reverse proxy, a VPN or
a tunnel on a server, chosen by whoever runs it. The application cannot know
which one is in front of it.

## Decision drivers

- Secure by default on a personal computer, with no extra software.
- The same build and configuration on a personal computer and on a server.
- Authentication does not depend on the network in front of the server.
- No dependency on one network vendor.
- One maintainer can keep it patched.

## Considered options

1. Bind to `127.0.0.1`; the deployer chooses the exposure; the web app
   authenticates by owner token and, optionally, by a trusted proxy header.
2. Keep the private VPN with identity headers as the only supported exposure
   (ADR-0003).
3. Bind to `127.0.0.1`; built-in passkey (WebAuthn) login only.
4. Bind to `127.0.0.1`; trust a reverse-proxy identity header only.

## Decision

Option 1.

- **Bind.** The server listens on `127.0.0.1` by default. A deployer may bind
  another address (`SB_BIND_ADDR`) when their own reverse proxy runs on a
  different host. The project ships no VPN, tunnel or proxy configuration.
- **MCP and the CLI** keep scoped bearer tokens per role.
- **Web app login.** The owner pastes the owner token once; the server
  exchanges it for a session cookie (`HttpOnly`, `Secure` outside localhost,
  `SameSite=Strict`) with an idle and an absolute expiry. State-changing
  routes also check `Origin` and a CSRF token.
- **Trusted proxy header (opt-in).** A deployer whose proxy already
  authenticates users can set a header name and the proxy addresses allowed to
  send it. The header is ignored from any other address, and the setting is
  off by default.
- **HTTPS** is the deployer's job outside localhost. The web app needs a
  secure context for its service worker, which `localhost` already is.

## Consequences

- Good: a local install exposes nothing; a server install works behind any
  proxy, VPN or tunnel; authentication holds even if the network is open.
- Good: the deployment docs describe a generic Linux host and no vendor.
- Bad: the server owns login, sessions and CSRF protection, which is
  security-critical code to test and maintain.
- Bad: the owner token becomes a login secret for the browser, so it must be
  rotatable and every session revocable.
- Revisit if: passkeys are wanted for phone login (they can be added on top of
  sessions), or more than one person needs an account.
