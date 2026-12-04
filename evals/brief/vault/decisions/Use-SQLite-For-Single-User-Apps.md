---
type: decision
status: active
tags: [data]
updated: 2026-10-02
decision: Use SQLite, not PostgreSQL, for apps with one user
---

## Why

- One file to back up and no database server to run.

## Rejected

- PostgreSQL: operational cost with no benefit for one user.
