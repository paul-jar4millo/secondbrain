# The model of you: decision and principle notes

SecondBrain models its owner with two kinds of Markdown notes
([ADR-0008](adr/0008-model-of-you.md)):

- A **decision** is a choice the owner made, with its reasons.
- A **principle** is a rule the owner applies across decisions.

They are ordinary notes in the vault. The session brief reads them, and from
v0.1.1 agents propose new ones for the owner to approve.

## How a note joins the model

A note is part of the model when its front matter says `type: decision` or
`type: principle` (case and surrounding spaces are ignored). Front matter must
start on the first line of the note, as in other Markdown tools. The folder does not matter, so a note keeps its meaning
when you move it. Every other note is ignored by the model.

## Schema

```markdown
---
type: decision
status: active
tags: [engineering]
updated: 2026-12-03
decision: Use SQLite, not PostgreSQL, for one-user apps
supersedes: Use-PostgreSQL-Everywhere
---

## Why

- One file to back up and no database server to run.

## Rejected

- PostgreSQL: operational cost with no benefit for one user.
```

| Property | Required | Rule |
| --- | --- | --- |
| `type` | Yes | `decision` or `principle` |
| `decision` or `principle` | Yes, the one matching `type` | One line, at most 300 characters. The brief shows this line. |
| `status` | Yes | `active`, `draft`, `pending`, `archived` or `superseded`. The brief uses `active` notes only. |
| `tags` | Yes | A list; it may be empty (`tags: []` or `tags:`). Numbers are read as text. |
| `updated` | Yes | The date of the last change, `YYYY-MM-DD`. |
| `supersedes` | No | The name of the note this one replaces. Set the old note to `superseded`. |

Other properties are allowed and kept, so vault conventions such as `policy`
still work. Reasons, rejected options and context go in the body as Markdown;
the schema does not constrain the body.

The schema starts small on purpose: an optional property can be added later
without touching existing notes, but a required one cannot be removed without
editing them.

## The session brief

Agents receive the model in two ways ([ADR-0014](adr/0014-brief-in-mcp-instructions.md)):

- **At connect time.** The MCP `initialize` response carries short usage
  instructions, which tell agents to search the notes without being asked
  when a task touches the owner's life, work, projects or past decisions,
  and a brief of about 400 tokens: active principles first,
  then active decisions, newest first, until the budget is full. MCP clients
  that support server instructions put it in the model's context, with no
  tool call.
- **On demand.** `brief_get` (or `sb brief`) returns up to about 800 tokens,
  with each note's path, filtered by `tags` or a text `query`.

The brief is built only through the caller's notes view, so it never holds
a note the token may not read; a token without `notes:read` gets no brief at
all. The handshake does not say which repository or task the agent works on,
so the connect-time brief is the same for every session of a token.

If the notes cannot be read, the session still starts, with the usage
instructions only, and `/status` reports `model` degraded.

## Who can change the model

An active decision or principle reaches every agent session, so only the
owner can create, change or retire one. Another credential with
`notes:write` gets `FORBIDDEN`; it may write a note with `status: draft` or
`status: pending`, and the owner makes it `active`. From v0.1.1, agents
propose changes instead (#62).

## Validation

- **Strict on write.** `notes_write` rejects a decision or principle note
  that breaks the schema with `VALIDATION_ERROR`, and the message names each
  field. Nothing is committed.
- **Tolerant on read.** Notes edited outside the server, in any Markdown
  editor, can still be invalid. Readers such as the brief skip them instead of
  failing (from #66, which also reports them on `/status`).
- Front matter that is not valid YAML (for example, a duplicated key) makes a
  note that declares `type: decision` or `type: principle` invalid; any other
  note with broken front matter is outside the model.
