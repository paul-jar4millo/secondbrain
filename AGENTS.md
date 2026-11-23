# Repository rules

These rules apply to every contributor, human or agent. If the checkout has a
`.local/` directory, read the notes in it before planning a change.

## Direction

- The owner decides on scope, stack and dependencies. Propose options with
  their costs.
- One pull request per feature or fix.

## Branches and pull requests

- `main` is always usable. Nobody pushes to `main` directly; every change
  arrives through a pull request.
- Branch names: `<type>/<short-description>` with a Conventional Commits type,
  for example `feat/notes-git-sync` or `fix/queue-limit`.
- A pull request does one thing, says what and why in a few lines, and
  states how it was tested.
- For each substantive finding during PR work, post a PR comment describing the finding and its impact. Mark it resolved with the fix and verification, or open with the remaining work.
- Merge with squash; the pull request title becomes the commit, so it must be
  a valid Conventional Commit.
- Delete the branch after merging.

## Commits: Conventional Commits 1.0.0

Format: `<type>(<optional-scope>)!: <description>`

- Types: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`,
  `build`, `ci`, `chore`, `revert`.
- Scope: lowercase, optional, the area touched (`mcp`, `server`, `runner`,
  `cli`, `bot`, `data`, `sandbox`).
- `!` marks a breaking change; explain it in a `BREAKING CHANGE:` footer.
- Description: imperative mood, lowercase start, no final period, subject at
  most 72 characters. A blank line separates subject and body.
- No AI attribution trailers (`Co-Authored-By` an AI, "Generated with…").

The `commit-msg` hook in `.githooks/` enforces this, and CI checks every
commit of a pull request. Enable the hook once per clone:

```sh
git config core.hooksPath .githooks
```

## Code

- TypeScript everywhere, Node 24, pnpm, one package. New dependencies are
  justified in the pull request.
- Identifiers, file names, comments and docs are in English.
- Tests use temporary folders with synthetic data. Never touch the real vault
  or a real database to verify code.
- An error the owner should see never lives only in a log.

## Secrets and data

- Never commit secrets, `.env` files, databases, vault content, agent logins
  or personal notes. `.env.example` lists variable names only.
- Host-specific values live outside the repository.

## Documentation

- An ADR (`docs/adr/`) only for decisions that are expensive to reverse.
