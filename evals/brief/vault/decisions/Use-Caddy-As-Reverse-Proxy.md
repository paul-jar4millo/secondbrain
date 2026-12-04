---
type: decision
status: active
tags: [homelab, networking]
updated: 2026-08-30
decision: Use Caddy as the reverse proxy for self-hosted services
---

## Why

- Automatic HTTPS certificates and a short config file.

## Rejected

- Nginx: more configuration and manual certificate renewal.
- Traefik: label-driven config is hard to read.
