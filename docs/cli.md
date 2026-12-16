# sb CLI reference

`sb` is the owner's command-line client for the [MCP server](mcp.md). It has
only what the owner does: check health, answer the weekly check-in, read the
brief, decide proposals, import decisions and connect agents. Notes, projects,
tasks and finance are reached through the MCP tools.

## Setup

Set `SB_MCP_URL` to the full endpoint URL, such as
`http://127.0.0.1:8787/mcp`. Plain `http://` works only to this machine
(`localhost`, `127.0.0.0/8` or `::1`), so the token never crosses a network
unencrypted; for another host use `https://`, or an SSH tunnel and
`http://127.0.0.1`. Set `SB_MCP_TOKEN_FILE` to a file outside the
repository containing the original token. On POSIX, restrict access with
`chmod 600`. After `pnpm build`, run
`node dist/cli/main.js --help` or use the package's `sb` executable.

## Common commands

```sh
sb status
sb checkin
sb brief --tag engineering
sb brief --query database
sb notes sync resume
sb inbox review
```

`--json` writes the tool result to stdout. Errors go to stderr.

| Exit code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | Command or tool error |
| `2` | Invalid usage |
| `3` | Configuration, connection, or authorization error |
| `4` | The server is busy; retry later |

`sb brief` prints what an agent with the same token receives: active
principles, then decisions newest first, each with its note path, and any
decision or principle notes left out because their front matter is invalid.
`--tag` can repeat.
Use the owner token for `sb notes sync resume`, which prints the service
status after the retry.
`sb status` ends with the [usage metric](usage-metric.md): days on which
agents used the memory, days with a session brief, how many notes the brief
holds (`EMPTY` when none), and the latest weekly check-in. `sb checkin` asks "Did my agents decide my way this week?" on
stderr and reads a 1 to 5 answer from stdin; `--score <1-5>` skips the
question. It needs the owner's `checkin:write` scope.

## Review proposals: `sb inbox`

Agents propose decisions and other notes with `memory_propose`; nothing
changes until you decide in the inbox. It needs the owner token with the
`memory:approve` scope listed in the roster.

```sh
sb inbox                                  # pending proposals, each with a diff
sb inbox review                           # decide them one by one
sb inbox show 3f2a                        # one proposal, any status
sb inbox approve 3f2a                     # apply it as proposed
sb inbox approve 3f2a --file ./edited.md  # apply your edited version
sb inbox reject 3f2a --reason "Not a decision I made"
sb inbox --status rejected                # decided proposals, with reasons
```

The inbox shows what the agent wrote, raw (threat model T19). Invisible and
direction-changing characters appear as `<U+XXXX>`, and a `HIDDEN CONTENT`
line flags HTML comments, HTML tags and link definitions that a rendered
note would hide. `sb inbox show` prints the whole proposed text. The
`source` line is the agent's own claim; nothing checks it.

`sb inbox review` shows each pending proposal with its diff and asks whether
to approve, reject (with a reason), skip or quit. To approve, type `a` and
the first characters of its ID, such as `a 3f2a`, so an answer typed before
the proposal is on screen cannot approve it. A `STALE` one can only be
rejected or skipped. If the input ends, nothing more is decided. It exits `1`
when a decision was refused, for example because the note changed meanwhile.
There is no "approve all" on purpose: approving without reading would remove
the protection ([threat model](threat-model.md), T21). It reads
one answer per line, so it also works over SSH without a terminal.

An ID can be shortened to a unique prefix of 4 or more characters. A
proposal marked `STALE` was made against an older version of the note;
approving it fails with `CONFLICT`, so reject it or ask the agent for a new
one. A rejected proposal stays in the inbox history with its reason.

A move (`notes_move`) shows as `move  <from> -> <to>` with no diff: the
content does not change. Approving it commits one rename, so the note keeps
its history. The new folder's path rules apply from then on, so review a
move like a permission change. A move cannot be approved with `--file`.

## Import decisions and rules: `sb model import`

```sh
sb model import docs/adr --dry-run
sb model import docs/adr AGENTS.md ~/.claude/projects/app/memory
sb model import docs/adr --folder 01-core/decisions
```

`sb model import <path...>` reads Markdown files, and folders recursively,
and sends one `memory_propose` per item it finds. Nothing reaches the vault
until the owner approves each proposal (`sb inbox`).

| Source | Becomes |
| --- | --- |
| An ADR in [MADR](https://adr.github.io/madr/) form | A decision named by its title. Decision drivers become `## Why`; the options not chosen become `## Rejected`; context, decision and consequences are kept. `Accepted` maps to `active`, `Superseded by` to `superseded`, `Deprecated` or `Rejected` to `archived`, `Deferred` to `pending`, and anything else to `draft`. A `Supersedes:` link fills `supersedes`. |
| A rule list, such as `AGENTS.md` or `CLAUDE.md` | One principle per top-level list item, or a decision when the rule names a choice (`X, not Y`, `instead of`, `rather than`). Inline `**Why:**` and `**How to apply:**` and nested items fill those sections. Items under three words and task checkboxes are skipped. |
| A Claude-style memory file (front matter with `type`) | `feedback` becomes a principle and `project` a decision, with the `**Why:**` and `**How to apply:**` lines; `user` and `reference` memories are skipped. |

`README.md` and `MEMORY.md` files are indexes and are skipped. Every note
passes the [decision and principle schema](model-of-you.md#schema) and
records its file in `imported-from`. Imported text is untrusted: read each
proposal before you approve it.

- **Re-runs create no duplicates.** Each proposal's `source` is the file
  name plus a hash of the item's text. Before proposing, the command asks
  `memory_proposals_find` which of those sources this token already
  proposed, in any status, and skips them. A rule edited in place gets a new
  hash and is proposed again. The file name is the repository folder and the
  path inside it, or `~/...` outside a repository, so it does not depend on
  the working directory.
- **Existing notes stay as they are.** A target note that already exists is
  reported as `skipped: note exists`.
- `--folder <folder>` sets the vault folder for the new notes (default
  `model/imported`). A token with `notesPropose` rules must be allowed to
  propose there.
- `--dry-run` prints the plan and connects to nothing.
- It needs `memory:propose`. It exits `1` when an item fails validation or
  names a path the token cannot see, after trying the rest; an authorization
  or connection error stops it with `3`.

## Connect an agent over stdio: `sb mcp`

`sb mcp --token-file <path>` runs a stdio MCP server that forwards every
message to the server's HTTP endpoint (`SB_MCP_URL`), so an agent that starts
local MCP servers can use SecondBrain, and the brief in the `initialize`
response reaches it ([ADR-0018](adr/0018-stdio-proxy.md)).

- `--token-file` is required and names a file with **that agent's role
  token**. `sb mcp` never reads `SB_MCP_TOKEN_FILE`, which usually holds the
  owner's token: an agent running as the owner would bypass the rule that
  only the owner changes the model.
- Stdout carries the protocol; diagnostics go to stderr. It exits with `0`
  when the agent closes stdin, `2` on bad arguments and `3` on a
  configuration error.
- If the server cannot be reached, each request gets a JSON-RPC error, so
  the agent never waits forever.

See [Connect an AI agent](agents.md#over-stdio-with-sb-mcp) for client
configuration, including a server reached over SSH.
