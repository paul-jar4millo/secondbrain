# 0015. Classify notes by label, with a configurable folder map as default

- Status: Accepted
- Date: 2026-12-03
- Supersedes: the "domain comes from the folder" rule of [ADR-0012](0012-path-effects.md); path effects and the enforcement point stay

## Context and problem

ADR-0012 takes a note's domain from its folder, with a `domain/` tag only as
an override, and its prefixes are the default layout of one vault. Two
problems follow: moving a note silently changes who may read it, and a
single-tenant product ([ADR-0013](0013-single-tenant-product.md)) cannot
hard-code one person's layout. The usual pattern in access control is to label
the object itself and use its location only as a default.

## Decision drivers

- Access does not change when a note moves, unless its label says so.
- Works for vaults with any folder layout.
- Notes without labels still get a safe classification.
- One mechanism, enforced at the existing point.

## Considered options

1. Front-matter label wins; a configurable folder-prefix map is the default.
2. Folder prefixes only, moved into configuration.
3. Labels only; unlabeled notes are denied to agents.

## Decision

Option 1.

- A note's domain comes from its front-matter label when present.
- Otherwise it comes from a folder-prefix map in configuration. The default
  map ships with the default vault layout as an example.
- A note with neither is `unclassified`; agent credentials deny it unless
  their rules include it.
- Credential rules from ADR-0012 refer to domains, and path prefixes remain
  available for folders that need them.

## Consequences

- Good: moving a labeled note does not change who reads it; any layout
  works.
- Bad: front matter must be parsed on list and search, which the derived
  notes index caches.
- Bad: a wrong label is now a permission change, so label edits by agents go
  through proposals like other changes to the model.
- Revisit if: the injection evals show that domains are too coarse.
