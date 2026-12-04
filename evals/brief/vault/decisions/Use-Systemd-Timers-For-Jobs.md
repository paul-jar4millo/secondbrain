---
type: decision
status: active
tags: [homelab, operations]
updated: 2026-05-08
decision: Schedule recurring jobs on Linux servers with systemd timers, not cron
---

## Why

- Logs in the journal, missed runs caught up with Persistent=true.
