# Documentation

**Owner** means the one person a SecondBrain instance belongs to: it is
single-tenant, and anyone can run their own. The default vault layout and
settings are examples you can change.

Pages are grouped by what you are trying to do, following
[Diátaxis](https://diataxis.fr): how-to guides for tasks, reference for
facts you look up, and explanation for why the system is built this way.

## How-to guides

| Page | Use it to |
| --- | --- |
| [Development](development.md) | Build and test locally |
| [Deploy](deploy.md) | Set up, upgrade, and roll back the server; fix failures with the runbooks; back up and run a restore drill |
| [Connect an AI agent](agents.md) | Install the skill and MCP connection in any MCP agent |

## Reference

| Page | Covers |
| --- | --- |
| [MCP server](mcp.md) | Credential roster, scopes, host and origin settings, finance tools |
| [sb CLI](cli.md) | Commands, flags, and exit codes |
| [Decision and principle notes](model-of-you.md) | The front-matter schema of the model and how it is validated |
| [Usage metric and weekly check-in](usage-metric.md) | What counts as a used day, the weekly score, and what is stored |
| [`.env.example`](../.env.example) | Every environment variable the server, CLI, and Compose read |

## Explanation

| Page | Answers |
| --- | --- |
| [Architecture](architecture/README.md) | What the parts are and how they talk (C4 diagrams) |
| [Decision records](adr/README.md) | Why each expensive-to-reverse choice was made |
| [Threat model](threat-model.md) | What is protected, from whom, and which risks are accepted |
| [Postmortem of the previous version](previous-version-postmortem.md) | What failed before, with evidence, and which decision answers each failure |
| [Roadmap](roadmap.md) | What each version delivers and how it is judged done |
| [Engineering practices](engineering-practices.md) | How the project is run, and what is skipped for a one-person team |
