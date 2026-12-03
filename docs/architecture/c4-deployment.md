# Deployment

Where each container runs. The same Compose stack runs on a laptop or on a
Linux server. The server listens on `127.0.0.1` only; how a server install is
reached from other devices is the deployer's choice
([ADR-0009](../adr/0009-localhost-first-exposure.md)).

```mermaid
C4Deployment
  title Deployment of the second brain (target v0.1)

  Deployment_Node(pc, "Owner's computer", "Laptop or desktop") {
    Container(cli, "sb CLI and desktop agents", "Node 24, Claude Code, Codex", "Owner tools")
    Container(browser, "Browser", "Web app", "Chat and approvals")
  }

  Deployment_Node(host, "Docker host", "The same computer, or a Linux server") {
    Container(edge, "Deployer's edge (optional)", "SSH, reverse proxy, VPN or tunnel", "Reaches 127.0.0.1:8787 from other devices; terminates HTTPS")
    Deployment_Node(net1, "Default network", "Compose") {
      Container(server, "server", "ghcr.io image", "Fastify, MCP, chat API, web assets; bound to 127.0.0.1")
    }
    Deployment_Node(net2, "agents-internal network", "Compose, internal") {
      Container(agents, "agents", "Dockerfile.agents", "Worker and agent processes, read-only rootfs")
      Container(proxy, "egress-proxy", "Squid", "Allowlist")
    }
  }

  Deployment_Node(cloud, "Internet", "") {
    Container(anthropic, "Anthropic API", "HTTPS", "Model")
    Container(gitremote, "Git remote", "HTTPS", "Notes repository on any Git host")
    Container(registry, "Container registry", "HTTPS", "Released images (GHCR)")
  }

  Rel(cli, server, "MCP over HTTP", "localhost")
  Rel(browser, server, "HTTP", "localhost")
  Rel(edge, server, "Forwards", "HTTP, localhost")
  Rel(server, agents, "Unix socket", "shared volume")
  Rel(agents, proxy, "HTTP CONNECT")
  Rel(proxy, anthropic, "HTTPS")
  Rel(server, gitremote, "Git over HTTPS")

  UpdateLayoutConfig($c4ShapeInRow="2", $c4BoundaryInRow="2")
```

## Notes

- **Laptop install.** Clients on the same machine use
  `http://127.0.0.1:8787`. `localhost` is a secure context, so the web app's
  service worker runs without a certificate. Nothing is reachable from the
  network.
- **Server install.** The deployer adds the edge: an SSH tunnel or stdio
  bridge, a reverse proxy with HTTPS, a VPN, or a tunnel. The server does not
  trust the network in front of it: MCP needs a role token, and the web app
  needs a login session ([ADR-0009](../adr/0009-localhost-first-exposure.md)).
  Outside localhost, the edge must serve HTTPS.
- **State** lives in two volumes, `sb-data` (SQLite) and `sb-notes` (Git
  working copy), plus agent logins in their own volume. Backups cover the
  first two; agent logins can be recreated.
- **Releases** are images on GHCR tagged by version. Deploying is
  `docker compose pull && docker compose up -d`; rolling back is pinning the
  previous version tag. See [`docs/deploy.md`](../deploy.md).
