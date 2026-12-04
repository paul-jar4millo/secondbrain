---
type: decision
status: active
tags: [data]
updated: 2026-06-20
decision: Use UUIDv7 primary keys, not auto-increment integers or UUIDv4
---

## Why

- Ids can be made offline and still sort by creation time.
