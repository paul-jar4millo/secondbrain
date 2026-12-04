---
type: decision
status: active
tags: [homelab, backups]
updated: 2026-05-08
decision: Back up servers with Kopia, not restic or Borg
---

## Why

- Compression, encryption and a web UI for restores in one tool.

## Rejected

- restic: no built-in UI for browsing and restoring snapshots.
- Borg: needs Borg on the backup target.
