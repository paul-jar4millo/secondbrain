# The model of you: decision and principle notes

SecondBrain models its owner with two kinds of Markdown notes
([ADR-0008](adr/0008-model-of-you.md)):

- A **decision** is a choice the owner made, with its reasons.
- A **principle** is a rule the owner applies across decisions.

They are ordinary notes in the vault. The session brief reads them, and from
v0.1.1 agents propose new ones for the owner to approve.

## How a note joins the model

A note is part of the model when its front matter says `type: decision` or
`type: principle`. The folder does not matter, so a note keeps its meaning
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
| `tags` | Yes | A list; it may be empty. |
| `updated` | Yes | The date of the last change, `YYYY-MM-DD`. |
| `supersedes` | No | The name of the note this one replaces. Set the old note to `superseded`. |

Other properties are allowed and kept, so vault conventions such as `policy`
still work. Reasons, rejected options and context go in the body as Markdown;
the schema does not constrain the body.

The schema starts small on purpose: an optional property can be added later
without touching existing notes, but a required one cannot be removed without
editing them.

## Validation

- **Strict on write.** `notes_write` rejects a decision or principle note
  that breaks the schema with `VALIDATION_ERROR`, and the message names each
  field. Nothing is committed.
- **Tolerant on read.** Notes edited outside the server, in any Markdown
  editor, can still be invalid. Readers such as the brief skip them instead of
  failing (from #66, which also reports them on `/status`).
- Front matter that is not valid YAML has no readable `type`, so the note is
  treated as outside the model.
