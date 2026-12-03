# Development

How to build and test the server on your own machine. For the
production setup, see [deploy](deploy.md).

## Requirements

- Node.js 24 LTS
- pnpm 10

## Build and check

Enable the repository commit-message hook once per clone:

```sh
git config core.hooksPath .githooks
```

Install dependencies and run checks:

```sh
pnpm install
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```
