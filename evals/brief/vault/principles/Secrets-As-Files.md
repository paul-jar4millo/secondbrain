---
type: principle
status: active
tags: [security]
updated: 2026-02-03
principle: Pass secrets to services as mounted files, never as environment variables
---

## Why

- Environment variables leak into process listings, crash dumps and child processes.
