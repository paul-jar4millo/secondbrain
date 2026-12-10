# 0020. Move notes only through proposals, as one Git rename

- Status: Proposed
- Date: 2026-12-09

## Context and problem

Agents can read and write notes and propose changes to one note
(`memory_propose`), but they cannot move, rename or archive a note, and
they cannot set up a new vault module (a folder with its index note,
registered in the vault's home and convention notes). On 25 Nov 2026,
creating a `learning` domain and moving three notes into it needed a
manual pull request with `git mv` on the notes repository.

A move is not just a write. [ADR-0012](0012-path-effects.md) puts
permissions on path prefixes, so moving a note changes who can read and
write it: a note moved from a `propose` folder to a `write` folder can then
be edited freely, and a note moved into a folder another token reads is
disclosed to that token.

## Decision drivers

- A move is a permission change, so it must be reviewed like one (ADR-0012).
- Keep the history of the note: `git log --follow` must find it after the
  move.
- The server stays vault-neutral ([ADR-0013](0013-single-tenant-product.md),
  [ADR-0019](0019-public-edge-for-hosted-clients.md)): one owner's folder
  layout (`Home.md`, `05-archive/`, `99-meta/`) must not be code.
- Reuse the proposal flow (#62): approval stays outside MCP, with the same
  pending cap, audit columns and crash recovery.

## Considered options

| Option | What | Cost | Risk |
| --- | --- | --- | --- |
| 1. `notes_move` creates a move proposal | New proposal kind `move` with the source path; approval commits a rename | Medium: one column, one store method, inbox display | Old code cannot apply a `move` row (see Consequences) |
| 2. Direct `notes_move` with `notes:write` on both paths | The tool moves at once when both paths allow writes | Small | Moves skip review; an agent can move a note out of a `propose` folder and then edit it |
| 3. General change sets (several operations per proposal) | One proposal holds writes, moves and deletes, applied in one commit | Large: new table, new diff view, new recovery | Ceremony for one owner; bigger approval units are harder to read |
| 4. Do nothing | The owner keeps using `git mv` and a pull request | None | Agents keep asking the owner for manual Git work |

## Decision

Option 1, plus module creation as a documented sequence of ordinary
proposals.

- **`notes_move`** (`memory:propose` scope) records a proposal of kind
  `move`: `from_path` is the source, `path` the destination, `markdown` and
  `base_revision` the source's current content and hash. Nothing changes
  until the owner approves it with `sb inbox`. The pending cap applies.
- **One rename commit, content unchanged.** Approval runs `git mv` and
  commits only that, so Git's rename detection pairs the two paths at 100 %
  similarity and `git log --follow` keeps the history. Front matter and
  links are not rewritten in the same commit; the owner cannot edit a move
  on approval.
- **Checks.** The source must be visible to the caller and match
  `expectedHash`. A destination the caller can see must not exist. A
  destination the caller cannot see (an archive folder hidden from agents)
  is not checked at proposal time, so the tool does not reveal hidden notes;
  approval fails with `CONFLICT` if it exists then. Renames that change only
  letter case are refused, because case-insensitive file systems (Windows,
  macOS) cannot do them safely.
- **Archive** is a move to the vault's archive folder. The server has no
  archive flag: the folder is the owner's convention, read from the vault.
- **Module creation** is not a tool. The agent proposes the module's index
  note and each edit to the vault's home and convention notes with
  `memory_propose`, following the steps in the SecondBrain skill. Each
  proposal is reviewed on its own diff.
- **Proof of application (T20).** A commit counts as applying a move only if
  the server committed it, the proposer authored it, the destination holds
  the source content, and the source is gone.

## Consequences

- Good: agents can reorganize the vault, and every move is reviewed as the
  permission change it is.
- Good: history survives a move, and a crash during approval is recovered
  like any write (both paths are restored).
- Bad: links to the old path or file name break. Rewriting wikilinks is out
  of scope; the owner or a later proposal fixes them.
- Bad: a new module is four or more proposals, approved one by one.
- Rollback: migration 0014 works with v0.1.1 code, which only inserts
  `note`, `decision` and `principle` rows with no `from_path`. v0.1.1 shows
  a pending move as a stale new note at the destination and refuses to
  approve it (the base hash is the source's), so nothing is copied; reject
  pending moves before rolling back.
- Revisit if: owners regularly approve related proposals together (then
  option 3), or broken links after moves become a common complaint (then
  rewrite links in a follow-up commit).
