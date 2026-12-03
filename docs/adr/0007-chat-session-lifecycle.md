# 0007. Keep long-lived ACP chat sessions with session/resume and SQLite replay fallback

- Status: Superseded by [ADR-0011](0011-remove-server-run-agents.md); the spike measurements below stay valid for any future ACP chat
- Date: 2026-11-26
- Edited: 2026-12-03 (default session cap, idle timeout and tuning values reworded as initial settings; the decision is unchanged)

## Context and problem

v0.1 introduces multi-turn phone chat with the `general` agent (epic E2,
issues #27–#29). Before designing the session manager (#28), a time-boxed
spike (#26) tested how the pinned ACP stack
(`@agentclientprotocol/claude-agent-acp@0.112.0` with
`@agentclientprotocol/sdk@2.12.0`) handles:

1. Repeated `session/prompt` calls on one live ACP session.
2. Restoring a conversation across an adapter or server restart via
   `session/resume` or `session/load`.
3. Startup latency and idle memory (RSS) inside the hardened `agents`
   container (`mem_limit: 2g`, `pids_limit: 256`, `compose.agents.yml`).
4. Interaction with the agents worker (`src/runner/worker.ts`), whose
   `runLauncher` currently allows at most one running agent process at a time.

Note: issue #26 referenced `docs/adr/0006-*.md`, which was already taken by
[ADR-0006](0006-governance-layer-not-notes-app.md). Per
[the ADR numbering rule](README.md), this record is numbered `0007`.

## Spike findings

Throwaway scripts were run outside `src/` against the pinned versions:
Linux container measurements inside `secondbrain-mcp-agents:local`
(`node:24-slim` on a Linux container host, using `/proc/<pid>/status` `VmRSS`), and
live multi-turn plus process-restart runs against Claude Code (`claude.ai`
auth) in disposable temp directories.

### Capabilities advertised in `initialize`

`@agentclientprotocol/claude-agent-acp@0.112.0` returns `protocolVersion: 1`,
`loadSession: true`, `mcpCapabilities: { http: true, sse: true, acp: true }`,
and `sessionCapabilities` including `resume`, `close`, `delete`, `list`,
`status`, `fork`, `options`, `title`, `additionalDirectories`, and
`systemPrompt: { mode: { override: {} } }` (`append` is supported as the
baseline mode; `content` must be an array of `ContentBlock`, e.g.,
`[{ type: "text", text }]`).

### Measurements

| Measurement | Environment | Result |
| --- | --- | --- |
| Cold `initialize` | Linux container (`node:24-slim`) | `373 ms` |
| Cold `session/new` (1st session) | Linux container (`node:24-slim`) | `459 ms` |
| Warm `session/new` (2nd session, same adapter) | Linux container (`node:24-slim`) | `272 ms` |
| Idle RSS: adapter only (0 sessions) | Linux container (`node:24-slim`) | `130 MiB` (`133,032 KiB`) |
| Idle RSS: 1 open session (adapter + 1 `claude`) | Linux container (`node:24-slim`) | `332 MiB` (`142,848 + 196,824 KiB`) |
| Idle RSS: 2 open sessions (1 adapter + 2 `claude`) | Linux container (`node:24-slim`) | `520 MiB` (`143,060 + 192,880 + 196,336 KiB`) |
| Idle RSS after `session/close` on session 2 | Linux container (`node:24-slim`) | `328 MiB` (2nd `claude` process reaped) |
| Live Turn 1 (`session/prompt`, cold session) | Windows, real Claude Code | `2,303 ms` TTFT / `2,349 ms` total (`end_turn`) |
| Live Turn 2 (same live `sessionId`) | Windows, real Claude Code | `2,460 ms` TTFT / `2,477 ms` total; retained `COBALT-42` |
| Restart + `session/resume` + Turn 3 | Windows, fresh adapter process | `774 ms` init + `1,598 ms` resume; `0` replay updates; Turn 3 `2,465 ms` TTFT; retained `COBALT-42` |
| Restart + `session/load` + Turn 4 | Windows, fresh adapter process | `764 ms` init + `1,630 ms` load; `14` replay updates; Turn 4 `2,339 ms` TTFT; retained `COBALT-42` |
| `session/close` latency | Windows, real Claude Code | `5 ms` |
| `session/resume` on unknown `sessionId` | Windows, fresh adapter process | JSON-RPC error `-32002` (`Resource not found`, `data.sessionId`) |

### Persistence and configuration details

- **Disk storage:** Claude Code persists session transcripts under
  `$CLAUDE_CONFIG_DIR/projects/<encoded-cwd>/<sessionId>.jsonl`. In the
  sandbox (`Dockerfile.agents` + `deploy/agents/providers/claude/compose.yml`),
  `CLAUDE_CONFIG_DIR` points to `/home/agent/.agent-logins/claude`, which is
  backed by the persistent named volume `agent-login-claude`. Transcripts
  therefore survive `server` and `agents` container restarts as long as that
  volume is preserved.
- **`session/resume` vs `session/load`:** `session/resume` restores context
  silently (`0` replay notifications), whereas `session/load` streams the full
  transcript back over `session/update` (`14` notifications after 3 turns).
  Because SQLite (`conversations` and `messages`) is already the source of
  truth for chat UI history and the ACP stream enforces a `256 KiB` message
  cap (`src/runner/acp.ts`), `session/resume` avoids redundant replay traffic.
- **Refreshing MCP tokens and system prompt:** inspecting
  `computeSessionFingerprint` in `claude-agent-acp@0.112.0` confirmed that
  changing `mcpServers` or `systemPrompt` on `session/resume` recreates the
  underlying query process with the new values while keeping the transcript.
  This lets the server refresh scoped MCP tokens or personal context on resume.
- **Single-process worker constraint:** `src/runner/worker.ts` (`runLauncher`)
  currently rejects a second concurrent `launch` while an earlier agent
  process is alive. One `claude-agent-acp` process natively multiplexes
  multiple ACP sessions (at `~190 MiB` marginal RSS per open session, saving
  the `130 MiB` adapter overhead per extra session).

## Decision drivers

- Stay comfortably below the draft chat latency SLO (TTFT p95 under `6 s` on
  a phone).
- Fit safely within `compose.agents.yml`'s `2 GiB` memory limit and `256` PIDs
  limit without OOM risk.
- Keep `src/runner/worker.ts` minimal in v0.1 (single `general` role, no
  background runs yet).
- Remain provider-agnostic (ADR-0002): never assume every future ACP adapter
  supports `session/resume`, and never lose a conversation if the login volume
  is wiped or recreated.

## Considered options

1. **Shared adapter process with long-lived sessions, idle `session/close`,
   `session/resume` on wake/restart, and SQLite replay fallback.**
   Keep one `claude-agent-acp` process alive while chat is active, reuse live
   `sessionId`s across turns via repeated `session/prompt`, evict idle
   sessions via `session/close` (e.g., after 15 minutes) and stop the adapter
   once all sessions are closed, restore with `session/resume` when advertised,
   and fall back to `session/new` + last N messages from SQLite on `-32002` or
   when the provider does not advertise resume.
2. **One adapter process per active conversation (1:1 process-to-session),
   with idle stop and `session/resume`.**
   Stronger process isolation per conversation, but blocked by `worker.ts`'s
   single-agent guard (requires modifying the hardened launcher now) and costs
   `~332 MiB` per active conversation instead of `~190 MiB` marginal.
3. **Ephemeral process per message with `session/resume` on every turn.**
   Zero idle RAM and no idle-timeout state machine, but pays spawn +
   `initialize` + `session/resume` latency (`~1–2.4 s`) on every user message,
   tightening headroom under the `6 s` TTFT SLO and tearing down warm MCP
   connections between rapid turns.
4. **Stateless SQLite replay on every message (no `session/resume`).**
   Works identically for every provider with no disk transcript dependency,
   but loses Claude Code's native context compaction, tool-use continuity, and
   prompt caching while adding token and latency overhead on every turn.

## Decision

Option 1 (proposed for E2 `#28`).

- **Live multi-turn:** keep one active ACP session per conversation on a
  shared `claude-agent-acp` process for the `general` role and send follow-up
  turns as repeated `session/prompt` requests on the same `sessionId`.
- **Bounded memory and idle eviction:** enforce a configurable cap on
  concurrently open sessions, sized to stay well inside the `2 GiB` limit, and
  close idle sessions with `session/close` after a configurable idle timeout
  (initial values are chosen when the session manager, #28, is built), evicting the
  least-recently-used idle session if the cap is reached. Once no sessions
  remain open, stop the adapter process so idle RAM returns to `0`.
- **Restart and post-eviction recovery:** persist `provider_session_id` on the
  conversation row in SQLite (#27). When a message arrives for a conversation
  without an open session, check `agentCapabilities.sessionCapabilities?.resume`
  and call `session/resume` (passing current `cwd`, `mcpServers`, and
  `systemPrompt`). Never call `session/load`, because SQLite already owns the
  rendered history.
- **Mandatory SQLite replay fallback:** if `session/resume` is not advertised
  by the provider, or fails with `-32002` (transcript missing after a volume
  wipe, expiry, or provider switch) or another unrecoverable resume error,
  start a fresh `session/new`, inject the last N messages (bounded by a
  character/token budget) from SQLite as conversation context, persist the new
  `provider_session_id`, and continue transparently.
- **Cancellation:** map chat cancel to `session/cancel` on the active
  `sessionId` without tearing down the rest of the shared adapter process.

## Consequences

- **Good:**
  - Warm turns incur zero process-spawn overhead (`~2.3–2.5 s` TTFT, well
    under the `6 s` SLO).
  - Resuming across idle eviction or server/container restarts preserves full
    Claude Code context without streaming duplicate history notifications.
  - Fits `worker.ts`'s existing single-process launcher in v0.1 without
    weakening sandbox isolation for the single `general` role.
  - Reclaiming idle child processes via `session/close` prevents unbounded RAM
    growth inside the `2 GiB` container.
  - The SQLite replay fallback guarantees conversations survive login-volume
    resets and keeps the architecture ready for v0.3 providers that lack
    `session/resume`.
- **Bad:**
  - Session manager (#28) must manage adapter lifecycle, per-session locks
    (one in-flight prompt per conversation), idle timers, and LRU eviction.
  - Transcript files in `agent-login-claude` grow over time (`~400 KiB` for a
    short session); `agent-login-claude` is not part of vault backups, so
    long-term retention still depends on SQLite and periodic cleanup (or
    `session/delete` when deleting a conversation).
  - Sharing one adapter process only works while all sessions share one role
    and credential boundary (`general` in v0.1–v0.2).
- **Revisit if:**
  - If background role agents are planned (parked in the roadmap), they need
    separate credentials or workspaces concurrently — at that point `worker.ts`
    should allow a bounded number of concurrent processes so
    each role or background run gets its own adapter process.
  - Memory growth during long active conversations causes OOM kills inside
    `2 GiB` even with the session cap, in which case lower the cap or raise the
    container memory limit.
  - A future `claude-agent-acp` upgrade breaks `session/resume` or changes
    transcript storage; the fallback keeps chat usable while the upgrade is
    reverted or adapted.
