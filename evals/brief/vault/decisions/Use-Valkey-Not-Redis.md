---
type: decision
status: active
tags: [data, caching]
updated: 2026-10-02
decision: Use Valkey, not Redis, as the in-memory cache and queue store
---

## Why

- BSD-licensed fork with the same protocol, so clients work unchanged.

## Rejected

- Redis: license changes make its future terms unpredictable.
