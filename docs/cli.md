# sb CLI reference

`sb` is the command-line client for the [MCP server](mcp.md).

## Setup

Set `SB_MCP_URL` to the full endpoint URL, such as
`http://127.0.0.1:8787/mcp`. Set `SB_MCP_TOKEN_FILE` to a file outside the
repository containing the original token. On POSIX, restrict access with
`chmod 600`. After `pnpm build`, run
`node dist/cli/main.js --help` or use the package's `sb` executable.

## Common commands

```sh
sb status
sb brief --tag engineering
sb brief --query database
sb --json notes read "daily/today.md"
sb notes write "daily/today.md" --hash "<hash>" --file ./today.md
sb notes sync resume
sb project create --title "Home inventory"
sb task list --status pending --due-before 2026-12-31
sb task create --title "Pay fiber" --recurrence monthly --recurrence-day 15
```

`--json` writes the tool result to stdout. Errors go to stderr.

| Exit code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | Command or tool error |
| `2` | Invalid usage |
| `3` | Configuration, connection, or authorization error |
| `4` | The server is busy; retry later |

Note writes read stdin by default. To create a note,
omit `--hash` or use `--hash null`.
For project and task updates, pass the current `revision` to `--revision`.
`--due-before` (`dueBefore`) is inclusive (`dueOn <= YYYY-MM-DD`) and sorts
matching tasks by due date then ID. Tasks accept
`--recurrence <daily|weekly|monthly|null>` and `--recurrence-day <1-31|null>`
(`--recurrence-day` is required for `monthly` and disallowed otherwise;
recurrence is informational only).
`sb brief` prints what an agent with the same token receives: active
principles, then decisions newest first, each with its note path, and any
decision or principle notes left out because their front matter is invalid.
`--tag` can repeat.
Use the owner token for `sb notes sync resume`, which prints the service
status after the retry.

## Finance commands

```sh
sb finance accounts --as-of 2026-11-23
sb finance movements --account 1 --from 2026-11-01 --to 2026-11-23
sb finance account create --name Checking --kind asset --currency MXN --idempotency-key checking
sb finance account create --name Equity --kind equity --currency MXN --idempotency-key equity
sb finance record --kind opening --debit-account-id 1 --credit-account-id 2 --currency MXN --amount 125.50 --effective-on 2026-11-23 --idempotency-key opening-checking
sb finance record --kind reversal --reverses-id 1 --effective-on 2026-11-23 --idempotency-key reverse-opening
sb finance account close 1 --idempotency-key close-checking
```
