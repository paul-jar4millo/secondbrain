# Documentation

Pages are grouped by what you are trying to do, following
[Diátaxis](https://diataxis.fr): how-to guides for tasks, reference for
facts you look up, and explanation for why the system is built this way.

## How-to guides

| Page | Use it to |
| --- | --- |
| [Development](development.md) | Build and test locally, and run an agent against a synthetic vault |
| [Deploy](deploy.md) | Set up, upgrade, roll back, and back up the server and the agents sandbox |
| [Connect an AI agent](agents.md) | Install the skill and MCP connection in Claude Code, Codex, Cursor and other agents |
| [Import legacy data](import-legacy-data.md) | Move the legacy vault and finance data into a fresh install |

## Reference

| Page | Covers |
| --- | --- |
| [MCP server](mcp.md) | Credential roster, scopes, host and origin settings, finance and agent-run tools |
| [sb CLI](cli.md) | Commands, flags, and exit codes |
| [`.env.example`](../.env.example) | Every environment variable the server, worker, and Compose read |

## Explanation

| Page | Answers |
| --- | --- |
| [Architecture](architecture/README.md) | What the parts are and how they talk (C4 diagrams) |
| [Decision records](adr/README.md) | Why each expensive-to-reverse choice was made |
| [Threat model](threat-model.md) | What is protected, from whom, and which risks are accepted |
| [Postmortem of the previous version](previous-version-postmortem.md) | What failed before, with evidence, and which decision answers each failure |
| [Roadmap](roadmap.md) | What each version delivers and how it is judged done |
| [Engineering practices](engineering-practices.md) | How the project is run, and what is skipped for a one-person team |
