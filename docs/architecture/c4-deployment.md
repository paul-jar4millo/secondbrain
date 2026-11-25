# Deployment

Where each container runs. Production is one Linux container (LXC) on the
owner's Proxmox host, running Docker Compose.

```mermaid
C4Deployment
  title Deployment of the second brain (target v0.1)

  Deployment_Node(phone, "Owner's phone", "iOS or Android browser") {
    Container(pwa, "Web app", "Installed PWA", "Chat and approvals")
  }

  Deployment_Node(pc, "Owner's PC", "Windows 11") {
    Container(cli, "sb CLI and desktop agents", "Node 24, Claude Code, Codex", "Owner tools")
  }

  Deployment_Node(proxmox, "Proxmox host", "Homelab") {
    Deployment_Node(ct205, "CT 205", "LXC, Docker Compose, tailscaled") {
      Container(ts, "Tailscale Serve", "tailscaled", "HTTPS on the tailnet, identity headers")
      Deployment_Node(net1, "Default network", "Compose") {
        Container(server, "server", "ghcr.io image", "Fastify, MCP, chat API, web assets")
      }
      Deployment_Node(net2, "agents-internal network", "Compose, internal") {
        Container(agents, "agents", "Dockerfile.agents", "Worker and agent processes, read-only rootfs")
        Container(proxy, "egress-proxy", "Squid", "Allowlist")
      }
    }
  }

  Deployment_Node(cloud, "Internet", "") {
    Container(anthropic, "Anthropic API", "HTTPS", "Model")
    Container(gh, "GitHub", "HTTPS", "Notes repository, GHCR")
  }

  Rel(pwa, ts, "HTTPS", "tailnet")
  Rel(cli, ts, "MCP over HTTPS", "tailnet")
  Rel(ts, server, "Proxies", "HTTP, localhost")
  Rel(server, agents, "Unix socket", "shared volume")
  Rel(agents, proxy, "HTTP CONNECT")
  Rel(proxy, anthropic, "HTTPS")
  Rel(server, gh, "Git over HTTPS")

  UpdateLayoutConfig($c4ShapeInRow="2", $c4BoundaryInRow="2")
```

## Notes

- **HTTPS is required for the PWA.** Service workers only run in a secure
  context, so the web app is served through Tailscale Serve, which provides a
  certificate for the `*.ts.net` name and adds the caller's tailnet identity
  in request headers. The server trusts those headers only from localhost.
- **State** lives in two volumes, `sb-data` (SQLite) and `sb-notes` (Git
  working copy), plus agent logins in their own volume. Backups cover the
  first two; agent logins can be recreated.
- **Releases** are images on GHCR tagged by version. Deploying is
  `docker compose pull && docker compose up -d`; rolling back is pinning the
  previous version tag. See [`docs/deploy.md`](../deploy.md).
