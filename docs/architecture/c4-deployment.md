# Deployment

Where each container runs. The same Compose stack runs on the owner's computer or
on a Linux server. The server listens on `127.0.0.1` only; how a server install is
reached from other devices is the deployer's choice
([ADR-0009](../adr/0009-localhost-first-exposure.md)).

```mermaid
C4Deployment
  title Deployment of the second brain (target v0.1)

  Deployment_Node(pc, "Owner's computer", "Any personal computer") {
    Container(cli, "sb CLI", "Node 24", "Owner commands")
    Container(agents, "The owner's agents", "MCP clients", "Coding agents, chat apps")
  }

  Deployment_Node(host, "Docker host", "The same computer, or a Linux server") {
    Container(edge, "Deployer's edge (optional)", "SSH, reverse proxy, VPN or tunnel", "Reaches 127.0.0.1:8787 from other devices; terminates HTTPS")
    Deployment_Node(net1, "Default network", "Compose") {
      Container(server, "server", "ghcr.io image, pinned version", "Fastify, MCP; bound to 127.0.0.1")
    }
  }

  Deployment_Node(cloud, "Internet", "") {
    Container(gitremote, "Git remote", "HTTPS", "Notes repository on any Git host")
    Container(registry, "Container registry", "HTTPS", "Released images (GHCR)")
    Container(hosted, "Hosted MCP client", "Provider cloud", "Claude web and mobile connectors (ADR-0019)")
  }

  Rel(cli, server, "MCP over HTTP", "localhost or edge")
  Rel(agents, server, "MCP over HTTP", "localhost or edge")
  Rel(hosted, edge, "MCP over HTTPS", "public, /mcp only")
  Rel(edge, server, "Forwards", "HTTP, localhost")
  Rel(server, gitremote, "Git over HTTPS")

  UpdateLayoutConfig($c4ShapeInRow="2", $c4BoundaryInRow="2")
```

## Notes

- **Local install.** Clients on the same machine use
  `http://127.0.0.1:8787`. Nothing is reachable from the network.
- **Server install.** The deployer adds the edge: an SSH tunnel, `sb mcp`
  run over SSH ([ADR-0018](../adr/0018-stdio-proxy.md)), a reverse proxy with HTTPS, a VPN, or a tunnel. The server does not
  trust the network in front of it: every request needs a role token
  ([ADR-0009](../adr/0009-localhost-first-exposure.md)). Outside localhost,
  the edge must serve HTTPS.
- **Hosted clients.** Claude on the web and phone connects from Anthropic's
  cloud, so it needs a public edge that publishes `/mcp` only, and its own
  narrow role token ([ADR-0019](../adr/0019-public-edge-for-hosted-clients.md)).
- **State** lives in two volumes, `sb-data` (SQLite) and `sb-notes` (Git
  working copy). Back them up together; how is the operator's choice (see
  [`docs/deploy.md`](../deploy.md#backup-and-restore)).
- **Releases** are images on GHCR tagged by version. Deploying is
  `docker compose pull && docker compose up -d`; rolling back is pinning the
  previous version tag. See [`docs/deploy.md`](../deploy.md).
