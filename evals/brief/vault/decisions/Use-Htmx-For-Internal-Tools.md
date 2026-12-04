---
type: decision
status: active
tags: [frontend]
updated: 2026-11-05
decision: Build internal admin tools as server-rendered HTML with htmx, not a single-page app
---

## Why

- No build step and no client state to keep in sync.

## Rejected

- React SPA: a second codebase and an API for a few forms.
