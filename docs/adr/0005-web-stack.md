# 0005. Build the web app with React, Vite, and assistant-ui; keep the server on Node 24

- Status: Deferred to v0.4: re-decide when the web app is planned ([ADR-0008](0008-model-of-you.md) moved it from v0.1 to v0.4, and chat to a Could)
- Date: 2026-11-25
- Edited: 2026-12-03 (build output path removed; drivers restated as criteria; the decision is unchanged)

## Context and problem

The web app moves from "stage 3" to v0.1: a phone-first chat with streaming
answers and approval cards, installable as a PWA, served by the existing
Fastify server. Bun was evaluated as a runtime. The server already runs in
production on Node 24 with `better-sqlite3`, which does not run on Bun.

## Decision drivers

- Ship a good chat on a phone quickly; spend effort on the backend
  (ACP, memory, policies), which is the differentiating part.
- Installable PWA with an offline shell.
- No migration of a server that just went to production.
- Mainstream, well-documented libraries with a large ecosystem.

## Considered options

| Area | Options |
| --- | --- |
| Server runtime | Node 24 (current) · Bun (requires `bun:sqlite`, Drizzle driver change, `bun test`, new Dockerfile) · Deno 2 |
| Web build | Vite with `vite-plugin-pwa` · Bun bundler (PWA by hand) · TanStack Start or React Router framework mode (own server, SSR not needed) · Next.js (conflicts with Fastify) · Expo native app · HTMX |
| Chat UI | assistant-ui · AI SDK UI (`useChat`) · hand-written |

## Decision

React with Vite and `vite-plugin-pwa`, served as static files by Fastify;
chat UI with assistant-ui connected to the server's SSE API through a custom
runtime adapter. The server stays on Node 24.

## Consequences

- Good: mature PWA tooling; chat details (streaming, markdown, scrolling,
  tool display) come ready; one server and one deployable image.
- Bad: assistant-ui's custom runtime APIs change between versions, so the
  adapter is isolated in one module and the version is pinned. Vite is one
  more tool in the build.
- Revisit: a Bun trial is listed after 1.0; a native app (Expo) if push
  notifications or voice on the PWA are not good enough.
