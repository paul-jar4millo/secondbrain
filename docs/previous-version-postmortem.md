# Postmortem of the previous version

This repository replaced a previous version of the system. This page
records what failed there, with the evidence found by reviewing its code and
its fix history, and which decision here answers each failure. The ADRs cite
it as "the previous project".

The format is a blameless postmortem: it names mechanisms, not people.

## What failed

| Area | Evidence | Mechanism |
| --- | --- | --- |
| Agent orchestration | The area with the most fixes; one engine file of 1,782 lines | Flows, stages and review rounds were hard-coded in an engine, so every new pattern meant editing it. |
| Provider adapters | A hand-written adapter per provider (Claude, Codex) plus a custom TOML parser | Each provider release could break its adapter; adding a provider meant writing one. |
| Notes sync | Recorded as a sync failure of the previous design | A push-only sync on a timer, with a JavaScript Git implementation, never pulled remote changes before writing. |
| Phone access to notes | Second-largest pain | A desktop Markdown editor on the phone needs a full local copy of the vault and multi-device sync. |
| Deployment | 6 of 17 fixes | A Proxmox LXC with Podman Quadlet, a native launcher, nine systemd units, a self-hosted CI runner and host-rename migrations. None of it ran on another host. |
| Repository layout | Most changes touched several packages | Five workspaces mixed `.mjs`, JSDoc and `.ts`. |
| 3D interface | 9.1 k lines and the source of most UI fixes | A 3D scene with `.glb` assets was the default entry point, with modals over it. |
| Failure visibility | Vault failures were invisible until noticed by hand | Errors lived only in logs; nothing reported sync or agent health. |
| Search | One request per note in the search path | The MCP search issued one HTTP request per note (N+1). |
| Pace | 54 commits merged in one day; a whole multi-agent phase merged in another | Changes were merged faster than they could be reviewed and explained. |

## What this repository does instead

| Failure | Answer here |
| --- | --- |
| Hard-coded orchestration | No orchestration at all: the server starts no agents, and the owner's own agents use it over MCP ([ADR-0011](adr/0011-remove-server-run-agents.md)). |
| Per-provider adapters | None in the core: any MCP agent connects as it is; per-agent extras are optional ([ADR-0010](adr/0010-provider-neutral-agents.md)). |
| Push-only sync | Native `git`: one commit per write with the agent as author, fetch and rebase, and a conflict pauses sync and shows on `/status` ([ADR-0001](adr/0001-hybrid-storage.md)). |
| Phone access to notes | No synced vault on the phone. The phone reaches the server's web app through the deployer's edge, with a login session ([ADR-0009](adr/0009-localhost-first-exposure.md)). |
| Host-specific deployment | One Compose file that runs on any Linux host, images from CI, and a manual pull to deploy ([deploy](deploy.md)). |
| Mixed workspaces | One TypeScript package; split only when it hurts. |
| 3D interface | Not planned. |
| Invisible failures | `/status` and `status_get` cover sync, data and agents, for monitors, agents and the CLI. An error the owner should see never lives only in a log. |
| N+1 search | Search reads the local checkout in one process, with no request per note. |
| Pace | One pull request per feature, reviewed before merge ([AGENTS.md](../AGENTS.md)). Merge pace itself is not limited: many small pull requests in one day are an accepted risk, watched through the roadmap's WIP limit and the "Rework pattern" signal. |

## Do not reintroduce

- A flow or review engine with hard-coded stages.
- A native adapter for a provider that has an ACP adapter.
- Push-only or timer-only notes sync.
- Host-specific deployment units or a self-hosted CI runner.
- A 3D scene as the default entry point.
