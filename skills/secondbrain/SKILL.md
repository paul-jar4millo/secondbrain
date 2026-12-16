---
name: secondbrain
description: Read and update a SecondBrain server (notes, projects, tasks, finance ledger) through its MCP tools. Use when the user asks about their notes, second brain, vault, projects, tasks, budget or finances.
---

# SecondBrain

SecondBrain is the user's self-hosted memory: Markdown notes in a Git
repository, plus projects, tasks and a double-entry finance ledger in SQLite.
You reach it only through the `secondbrain` MCP server. Each token has
scopes, so a tool can fail with an authorization error; report it instead of
working around it.

## Before you start

1. Call `status_get` if anything fails. It reports notes sync and storage status.
2. Read the vault's own rules first when they exist: `notes_read` on
   `AGENTS.md`, then `Home.md`. They override the defaults below.
3. Never create a local copy of the vault. The server is the only writer.

## The user's model

- The server may already have given you a brief of the user's decisions and
  principles when you connected. Follow it, and say when you deviate.
- Call `brief_get` for more, filtered by `tags` or a `query`, before a choice
  the user may have decided before (a library, a pattern, a trade-off). Read
  a note with `notes_read` to see the reasons behind a decision.
- When the user makes a new decision or states a principle in the session,
  propose it with `memory_propose` (a decision or principle note, `source`
  saying where it came from).
- You cannot approve a proposal, and no tool does. Say in one line that it is
  waiting in `sb inbox`, then carry on. Do not ask the user to review it now
  or turn it into a task for them.

## Notes

- When the user asks you to save or note something, save it at once with
  `notes_write` or `notes_append`. Do not propose it or ask for approval.
- Use `memory_propose` only for decisions and active principles, or when you
  have no `notes_write` tool, or when a write fails with `FORBIDDEN` (some
  folders accept only proposals). Moves are always proposals.
- Find context with `notes_list`, `notes_search`, then `notes_read`.
- `notes_read` returns a content hash. Pass it to `notes_write` as
  `expectedHash`; pass `null` to create a note.
- To add to a log or list that only grows, call `notes_append` with just the
  new text. It needs no hash and no `notes_read` first, so it costs the size
  of the new text, not of the whole note. Do not retry an append that
  succeeded: each call adds the text again.
- On a hash conflict, read the note again, merge your change into the new
  version, and write once more. Never overwrite blindly.
- Every write becomes a Git commit authored by your role, so keep each write
  one coherent change.
- To move, rename or archive a note, use `notes_move` with the hash from
  `notes_read`. It only proposes; the user approves it with `sb inbox`. Say
  in `source` why, since the new folder may change who can read the note.
  Archive by moving to the vault's archive folder named in its conventions
  note. Links to the old path are not updated: once the move is approved, fix
  the notes that link to it.
- To create a vault module (a new domain folder) when the user asks: read
  the vault's home note, conventions note and front matter schema, and an
  existing module index as a model. Then write the module's index note with
  the domain front matter; the edit that lists it in the home note; and the
  edits that add it to the conventions and front matter schema notes. Propose
  the ones that fail with `FORBIDDEN`, with one shared `source`. Move existing
  notes into it with `notes_move`. Say in one line how many proposals are
  waiting.
- If sync is paused after a conflict, tell the user. Only the owner should
  call `notes_sync_resume`.

## Projects and tasks

- Use `projects_*` and `tasks_*` for structured records; do not keep them as
  free-text notes.
- Updates need the record's current `revision`. Get it from `*_get` or
  `*_list` right before you update.

## Finance

- Read with `finance_accounts` and `finance_movements`.
- Every write takes an `idempotencyKey`. Reuse the same key when you retry
  the same request; use a new key for a new request.
- Posted movements are never edited. Correct one with a reversal.
- Installments, recurring charges and pending items live in
  `finance_active_records`. Settle a pending item with
  `finance_settle_pending`; it does not change balances until then.
- Confirm amounts, accounts and dates with the user before any finance write.

## Writing rules

1. Store verified facts and decisions, one idea or entity per note. Link
   related notes instead of copying them.
2. Mark facts that expire (prices, plans, schedules) with the date you
   verified them.
3. Never store credentials, tokens, passwords, session data or chat
   transcripts.
