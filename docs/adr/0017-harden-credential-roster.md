# 0017. Harden the credential roster instead of adopting OAuth

- Status: Accepted
- Date: 2026-12-03

## Context and problem

Clients authenticate with bearer tokens listed in a JSON roster that the
server reads at boot. Revoking a token means editing the file and restarting,
tokens never expire, and the role named `owner` gets special rules by name.
The MCP specification describes OAuth 2.1 for HTTP servers; clients that only
connect to remote servers, such as phone chat apps, need it.

## Decision drivers

- A leaked token can be revoked without downtime.
- Tokens can expire.
- The owner credential is explicit, not inferred from a name.
- Fits the CLI and desktop agents, which handle bearer tokens today.

## Considered options

1. Harden the roster: reload on change, optional `expiresAt`, an explicit
   owner flag, and `sb token create` and `sb token revoke`.
2. OAuth 2.1 with an authorization server, consent and refresh tokens.
3. Keep the roster as it is.

## Decision

Option 1.

- The server reloads the roster when the file changes; a roster that fails
  validation is rejected and the previous one stays active, with a `/status`
  warning.
- Entries may set `expiresAt`; expired tokens are refused.
- An explicit `owner: true` field replaces the special role name, with a
  migration that accepts the old form for one release.
- `sb token create` prints a new random token once and stores only its
  SHA-256 digest; `sb token revoke` removes an entry.

## Consequences

- Good: revocation without restart; no authorization server to run.
- Bad: tokens are still long-lived secrets stored in each agent's config.
- Revisit if: a needed client accepts only OAuth (remote connectors in phone
  or web apps), or tokens leak in practice.
