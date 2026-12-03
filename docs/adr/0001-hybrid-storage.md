# 0001. Keep notes in Git and structured data in SQLite

- Status: Accepted (recorded retroactively; decided 2026-11-22)
- Date: 2026-11-25
- Edited: 2026-12-03 (push alerts removed from the wording; the decision is unchanged)

## Context and problem

The system stores two kinds of data: free-form notes that people read and
edit, and structured records (tasks, projects, finance, conversations,
measurements) that need queries and transactions. Several agents write
concurrently, and every change must be attributable and reversible.

## Decision drivers

- Notes stay readable and editable without the application.
- Real queries and atomic transactions for structured data.
- Every agent write is attributable and can be reverted.
- Each datum has exactly one home, so nothing drifts.

## Considered options

1. Hybrid: Markdown notes in a private Git repository, structured data in SQLite.
2. Everything in Markdown with front matter.
3. Everything in SQLite with a Markdown export.
4. PostgreSQL or libSQL/Turso.

## Decision

Option 1. Notes are files in Git with one commit per write and the acting
agent as author; sync is fetch and rebase, and a conflict stops sync and
reports on `/status`. Structured data lives in one SQLite file accessed through Drizzle.
New structured data (conversations, measurements, proposals, audit) goes to
SQLite; the owner's profile is a note.

## Consequences

- Good: notes survive the application; history and blame come from Git;
  SQLite gives transactions with no server to run.
- Bad: two stores to back up and restore together; no cross-store
  transaction, so writes that touch both need an explicit order and a
  revision check.
- Revisit if: more than one host must write concurrently, or SQLite write
  contention becomes measurable.
