---
type: decision
status: active
tags: [repository]
updated: 2026-04-17
decision: Keep a project with an API and a web front end in one package, without monorepo tooling such as Turborepo or Nx
---

## Why

- One lockfile, one build; split only when a second team appears.
