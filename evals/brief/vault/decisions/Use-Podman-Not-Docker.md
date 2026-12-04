---
type: decision
status: active
tags: [containers]
updated: 2026-07-11
decision: Run containers with rootless Podman, not Docker
supersedes: Use-Docker-For-Containers
---

## Why

- No root daemon; Quadlet files integrate with systemd.
