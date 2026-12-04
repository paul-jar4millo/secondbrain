# Development

How to build and test the server on your own machine. For the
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

## Brief evals

`pnpm eval:brief` checks whether the session brief makes an agent decide
more like its owner (#71). It calls a model, so it runs on demand and never
in `pnpm test` or CI.

- `evals/brief/vault/` is a synthetic fixture vault of decision and principle
  notes. The runner copies it into a temporary Git checkout and builds the
  connect-time MCP instructions with the product code, so a change to the
  brief changes what the eval measures.
- `evals/brief/tasks.ts` holds 10 tasks, each tied to the note that records
  the expected choice. The agent answers each task twice: without and with
  the instructions in its prompt.
- A grader with a fixed prompt (`evals/brief/grader-prompt.md`) reads the
  task, the recorded decision and the answer's `Choice:` line, and replies
  `MATCH` or `NO_MATCH`. It is not told the condition, and it never sees the
  reasons, which often say "as you decided" and would give the condition
  away.

Any agent CLI that reads a prompt and prints an answer works:

| Variable | Default | Meaning |
| --- | --- | --- |
| `SB_EVAL_AGENT_CMD` | `claude -p --model haiku --safe-mode --tools "" --strict-mcp-config --no-session-persistence` | Agent command. The prompt goes to stdin, or replaces `{prompt}` in an argument. No shell runs it. |
| `SB_EVAL_GRADER_CMD` | the same, with `--model sonnet` | Grader command, same rules. A stronger model than the agent's, so the grader does not share its blind spots. |
| `SB_EVAL_RUNS` | `1` | Runs per task and condition. |
| `SB_EVAL_CONCURRENCY` | `4` | Commands running at once. |
| `SB_EVAL_TIMEOUT_MS` | `180000` | Deadline per command. |

For example, `SB_EVAL_AGENT_CMD='codex exec -'`. On Windows, a CLI installed
as a `.cmd` shim needs `cmd /c` in front. Keep the agent isolated: no tools,
no MCP servers and no personal instructions, or the eval measures your setup
instead of the brief. Agents run in an empty temporary folder.

The report goes to stdout as a Markdown table; every answer and verdict is
saved under `.local/evals/` for review.
