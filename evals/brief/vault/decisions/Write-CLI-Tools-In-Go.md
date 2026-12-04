---
type: decision
status: active
tags: [cli, languages]
updated: 2026-09-14
decision: Write small command-line tools in Go, shipped as one static binary
---

## Why

- Copy one file to any machine; no interpreter or virtual environment.

## Rejected

- Python: needs a runtime and dependencies on every target machine.
