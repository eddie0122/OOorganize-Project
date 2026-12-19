# OOorganize

OOorganize is a self-hosted workspace that is planned to work like Notion: nested pages, blocks, databases, live co-editing and plugins. It is planned to run on a server with Docker Compose or on a personal computer as a desktop app, and to serve a Notion-compatible `/v1` REST API so existing integrations and Workers can run with minimal changes.

**Status:** early development. OOorganize is not usable yet.

## Documents

- [Product plan](plan/plan.md)
- [Architecture](docs/architecture.md)
- [Notion parity](docs/parity.md)

## Development

Requires Node 24 and pnpm 12.

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

`pnpm format` rewrites files with Biome. Database tests are planned to run on PGlite, so they will need no Docker daemon.

## License

MIT. See [LICENSE](LICENSE).

OOorganize is an independent project and is not affiliated with or endorsed by Notion Labs, Inc.
