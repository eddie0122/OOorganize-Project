# OOorganize

OOorganize is a self-hosted workspace that is planned to work like Notion: nested pages, blocks, databases, live co-editing and plugins. It is planned to run on a server with Docker Compose or on a personal computer as a desktop app, and to serve a Notion-compatible `/v1` REST API so existing integrations and Workers can run with minimal changes.

**Status:** early development. OOorganize is not usable yet.

## Documents

- [Product plan](plan/plan.md)
- [Architecture](docs/architecture.md)
- [Notion parity](docs/parity.md)

## Running

Requires Node 24 and pnpm 12.

```sh
pnpm install
pnpm build
pnpm start
```

Then open [http://localhost:7788](http://localhost:7788). The server reads `OO_HOST`, `OO_PORT`, `OO_DATA_DIR`, `DATABASE_URL`, `OO_WEB_DIR` and `OO_LOG_LEVEL` from the environment; [`.env.example`](.env.example) lists them with their defaults. It does not load `.env` by itself.

For development, run the server and the web dev server in two terminals:

```sh
pnpm dev:server
pnpm dev:web
```

The server listens on `127.0.0.1:7788` by default, and the web dev server proxies `/api`, `/v1`, `/mcp` and `/collab` to it.

To try the live editing prototype, build the app, then run `OO_PROTOTYPE=1 pnpm start` and open [http://localhost:7788/prototype/editor](http://localhost:7788/prototype/editor). Press "New prototype page" and open the same address in a second browser window to edit together. There are no accounts yet, so anyone who can reach the server can read and change the prototype pages; only run it on a network you trust.

## Run with Docker

Requires Docker with the Compose plugin. No local Node or pnpm is needed.

```sh
docker compose up --build
```

Then open [http://localhost:7788](http://localhost:7788). The `app` service waits for the `db` service (Postgres 17) to become healthy and runs database migrations on start. The database is stored in the `db-data` volume and the server's data directory (`/data`) in the `app-data` volume.

To reach it from other devices on the network, bind to all interfaces with `OO_BIND=0.0.0.0`. `docker compose` reads `.env` in the repository root by itself; the server run without Docker does not.

```sh
OO_BIND=0.0.0.0 docker compose up --build
```

**Warning:** there are no accounts yet, so anyone on the network can open OOorganize. Only bind to other interfaces on a network you trust.

Stop it with Ctrl+C. If it runs in the background:

```sh
docker compose up -d --build
docker compose down
```

Data survives `docker compose down`. `docker compose down -v` deletes the volumes, including all data.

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
