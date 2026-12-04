---
type: principle
status: active
tags: [testing]
updated: 2026-03-12
principle: Test against real SQLite and real Git in temporary folders instead of mocking them
---

## Why

- Mocks drift from the real behavior; temp folders are cheap.
