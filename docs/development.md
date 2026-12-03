# Development

How to build, test and run the server on your own machine. For the
production setup, see [deploy](deploy.md).

## Requirements

- Node.js 24 LTS
- pnpm 10

## Build and check

Enable the repository commit-message hook once per clone:

```sh
git config core.hooksPath .githooks
```

Install dependencies and run checks:

```sh
pnpm install
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

## Run an agent locally

In production, delegated runs start inside the separate `agents` container over
the private Unix control socket (`SB_RUNNER_SOCKET`), where profiles name a
`provider` (the one whose overlay is enabled) instead of a local `agentCommand`. See
[Agents sandbox](deploy.md#agents-sandbox) for the combined
Compose setup.

For local development with a synthetic vault (without `SB_RUNNER_SOCKET`), set
`SB_RUNNER_PROFILES_FILE` to an external JSON file keyed by role ID and set
`SB_MCP_URL` to the server's `/mcp` endpoint as seen by the agent. Include its
hostname in `SB_ALLOWED_HOSTS` when needed. For local development,
`http://127.0.0.1:8787/mcp` works with the defaults.

```json
{
  "research": {
    "agentCommand": "claude-agent-acp",
    "agentRef": "@agentclientprotocol/claude-agent-acp@0.112.0",
    "args": [],
    "cwd": "/absolute/path/to/workspace",
    "tokenFile": "/absolute/path/to/research.token",
    "permission": "reject"
  }
}
```

Pin the ACP executable separately and record that pin in `agentRef`. Each
`tokenFile` contains the bearer token for the matching server credential in
`SB_MCP_CREDENTIALS_FILE`. Keep credentials and profiles outside the repository.
The runner passes the role token to ACP as an HTTP MCP header and uses the
agent's CLI login for model access. An optional `model` selects a model
advertised through ACP session configuration. Restart the server to reload
profiles and tokens.

The default `reject` mode selects a one-time rejection when offered. Use
`allow` inside an enforced sandbox to select one-time approval when offered.
ACP client-side terminal and filesystem access are disabled. The agent's own
native sandbox and the container enforce what the agent can access directly.
