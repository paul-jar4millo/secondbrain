# Connect an AI agent

How to give any coding agent the SecondBrain skill and MCP connection.

The two parts use open standards, so they work across agents:

- **The skill** ([`skills/secondbrain/SKILL.md`](../skills/secondbrain/SKILL.md))
  follows the [Agent Skills](https://agentskills.io) format. It tells the agent
  how to use the tools safely: hashes before note writes, revisions before
  updates, idempotency keys for finance.
- **The MCP connection** is the server's Streamable HTTP endpoint with a
  bearer token, which every MCP client supports.

## Before you start

You need a running server (see [deploy](deploy.md) or
[development](development.md)) and a token from its credential roster (see
[MCP reference](mcp.md#connect-a-client)). Give each agent its own role with
only the scopes it needs; a `reader` role is enough to try it out. A
`notes:read` role reads **every** note unless its roster entry lists
`notesExclude` prefixes, so keep health, finance and identity folders out of
agents that do not need them ([note path rules](mcp.md#note-path-rules)).
Never give an agent the owner token.

Set two environment variables where the agent runs:

```sh
export SB_MCP_URL="https://<server-host>/mcp"
export SB_MCP_TOKEN="<the role's bearer token>"
```

The host must be listed in the server's `SB_ALLOWED_HOSTS`. Use `https://`
for another host ([reaching a server install](deploy.md#reaching-a-server-install));
plain `http://` sends the token unencrypted, so keep it for
`http://127.0.0.1:8787/mcp` on the server itself or through an SSH tunnel.
`sb` and `sb mcp` refuse plain `http://` to any other host.

## Install with the shared installers

Install the skill with the [`skills`](https://github.com/vercel-labs/skills)
CLI, which detects the agents on your machine and copies the skill into each
one's skills folder:

```sh
npx skills add paul-jar4millo/secondbrain -g
```

Add the MCP server with [`add-mcp`](https://github.com/neon-solutions/add-mcp),
which writes the right config file for each agent:

```sh
npx add-mcp "$SB_MCP_URL" --name secondbrain -g \
  --header "Authorization: Bearer $SB_MCP_TOKEN"
```

This writes the token into each agent's MCP config file. Keep those files
private, and revoke the role's token on the server if one leaks.

## Manual setup

If you prefer not to run an installer:

1. Copy `skills/secondbrain/` into the agent's skills folder (for example
   `~/.claude/skills/` for Claude Code or `~/.agents/skills/` for Codex).
2. Add an HTTP MCP server to the agent's config. Most clients accept this
   shape:

```json
{
  "mcpServers": {
    "secondbrain": {
      "type": "http",
      "url": "https://<server-host>/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

## Over stdio with `sb mcp`

Many agents start local MCP servers over stdio and handle them better than a
remote HTTP endpoint with headers. `sb mcp` is that local server: it forwards
everything to SecondBrain, including the session brief
([CLI reference](cli.md#connect-an-agent-over-stdio-sb-mcp)).

1. Create a role for the agent in the server's roster and save its token in
   a file only you can read (for example `~/.config/sb/coding.token`,
   `chmod 600`). Never use the owner token here.
2. Add a stdio MCP server to the agent's config:

```json
{
  "mcpServers": {
    "secondbrain": {
      "command": "sb",
      "args": ["mcp", "--token-file", "/home/you/.config/sb/coding.token"],
      "env": { "SB_MCP_URL": "http://127.0.0.1:8787/mcp" }
    }
  }
}
```

**Server on another host.** Run `sb mcp` on that host over SSH, so the
server stays bound to `127.0.0.1` there and the token never leaves it:

```json
{
  "mcpServers": {
    "secondbrain": {
      "command": "ssh",
      "args": [
        "my-server",
        "env", "SB_MCP_URL=http://127.0.0.1:8787/mcp",
        "sb", "mcp", "--token-file", "/home/you/.config/sb/coding.token"
      ]
    }
  }
}
```

Alternatively, keep `sb mcp` local and point `SB_MCP_URL` at an SSH tunnel
or another edge you run ([deploy](deploy.md#reaching-a-server-install)).

## Optional: agent-specific packages

Some agents have their own package format. These are conveniences; the
steps above give the same result.

### Claude Code plugin

The repository is also a Claude Code plugin marketplace. One command installs
the skill and the MCP connection together (Claude Code 2.1.275 or later):

```text
/plugin install secondbrain --marketplace paul-jar4millo/secondbrain
```

On older versions, add the marketplace first:

```text
/plugin marketplace add paul-jar4millo/secondbrain
/plugin install secondbrain@secondbrain
```

The plugin reads `SB_MCP_URL` and `SB_MCP_TOKEN` from the environment, so the
token is not written to any file. Restart Claude Code after setting them.

## Check that it works

Ask the agent to "check my SecondBrain status". It should call `status_get`
and report notes sync and storage status. An authorization error means the token is
wrong or lacks `status:read`.
