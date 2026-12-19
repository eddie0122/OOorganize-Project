# OOorganize: product plan for a self-hosted, Notion-like workspace

## Context

You want an app that works like Notion, runs on a server or a personal PC, and runs Notion plugins. The repo holds only a README and an MIT license, so this is a new build.

Decisions you made:

| Topic | Decision |
|---|---|
| Foundation | Built from scratch on open-source libraries |
| Deployment | One codebase: Docker Compose for servers, a desktop installer for PCs (later phase) |
| Users | You and a small team, up to about 50 people on one server |
| Plugins | All four kinds: API integrations, MCP, Workers, custom blocks |

**Approving this plan starts Phase 0 only.** Each later phase gets its own short plan when we reach it.

## What "Notion plugin compatible" can mean

| Kind | How it works here | Limit |
|---|---|---|
| **API integrations** | We serve the same `/v1/...` REST API. The official JS client accepts a custom `baseUrl`. | Tools with `api.notion.com` hard-coded cannot be redirected |
| **MCP** | We serve `/mcp` with the tool names and inputs Notion documents | Tools for Notion-only products (Mail, Calendar) are left out |
| **Workers** | The official SDK is MIT-licensed and reads `NOTION_API_BASE_URL`, so worker code should run unchanged | Deploy with our own CLI (`oo workers deploy`). Notion's `ntn` deploy protocol is not in the docs I read |
| **Custom blocks** | The browser SDK is MIT-licensed. It talks to the host page through `postMessage`, and we implement the host side | The SDK is at 0.10 and the feature is in beta, so expect breaking changes. We pin supported versions |

There is no one-click install from Notion's Marketplace. Plugins are installed from their source or package.

**Legal point to check.** Copies of Notion's Developer Terms that I found through search prohibit using their API to build a competing product. I have not checked the current official text, and this is not legal advice. The plan lowers the risk this way:
- Work only from public docs and MIT-licensed packages. Never probe Notion's live API.
- Import your data from Notion's export ZIP, not through their API.
- Use no Notion name, logo, icons or copied artwork in the product.
- Get legal advice before you distribute it publicly.

## Scope of "all features"

Notion is too large to match at once, so `docs/parity.md` will list every feature with a status (done / partial / planned / excluded). That file defines "works like Notion" and is updated with each task.

**Excluded unless you say otherwise:** Notion Mail and Calendar apps, the AI meeting notetaker, native mobile apps (the web app will be responsive), SAML/SCIM and enterprise audit, billing, the Marketplace, and offline sync between desktop and server.

## Architecture

| Part | Choice | Why |
|---|---|---|
| Language | TypeScript, Node 24, pnpm monorepo | The Notion SDKs need Node 22 or later |
| Server | Fastify 5, one process | The same server runs in Docker and inside the desktop app |
| Database | Postgres 17 on servers, PGlite (embedded Postgres) on PCs, Drizzle | One SQL dialect and one set of migrations. Tests need no Docker |
| Web | React 19, Vite | |
| Editor | BlockNote core (built on Tiptap, MPL-2.0) | Supplies slash menu, drag handles and nesting. Its multi-column add-on is GPL or paid, so we write our own columns |
| Live editing | Yjs with Hocuspocus 4 (MIT) | |
| Files | Local disk, optional S3 | |
| Desktop | Electron | Bundles Node, so the server runs unmodified |

```
apps/server      REST, realtime, jobs, serves the web app
apps/web         UI
apps/runner      runs plugin Workers, isolated from the server
apps/desktop     Electron shell
packages/core    domain services and the single permission check
packages/db      schema, migrations, Postgres and PGlite drivers
packages/editor  block schema shared by web and server
packages/notion-api   API types, validation, version adapters
packages/markdown     Notion-flavored Markdown conversion
packages/formula      formula parser and evaluator
packages/cli          `oo` command
```

### Rules that are expensive to change later
1. **The data model follows Notion's API objects**: page, block, database, data source, view, with UUID ids. A database contains one or more data sources.
2. **Page content lives in one Yjs document per page.** A `blocks` table is derived from it for API reads and search. API writes go through the Yjs document, and the table is updated before the API responds. Nothing else writes to `blocks`.
3. **Page properties, titles and the page tree live in SQL**, last write wins, with changes broadcast to open clients.
4. **Every read and write goes through `can(user, action, resource)` in `packages/core`**, from the first page feature. UI, API, MCP and plugins share it.
5. **The API is written once, for version `2026-12-01`.** Adapters translate for `2026-03-11`, `2025-09-03` (the JS client's default) and `2022-06-28`.
6. **Plugins are untrusted code.**
   - Workers run in a separate container with no database access, with time and memory limits and a scoped token. On desktop the isolation is weaker, so the app warns before install.
   - Custom blocks run in a sandboxed iframe on a separate origin, with a strict content policy and per-viewer permission prompts.

## Phases

Each phase ends with something usable.

| # | Phase | Contents | Finished when |
|---|---|---|---|
| 0 | Foundation | Monorepo, database layer, server and web shells, Docker, two risk prototypes | `docker compose up` shows the app, and both prototypes pass |
| 1 | Pages and editor | Accounts, sidebar tree, main block types, columns, slash menu, drag and drop, uploads, trash, search, live co-editing | You can use it for daily notes, with two browsers editing one page |
| 2 | Databases | All property types, relations, rollups, formulas, filters, sorts, groups, templates, linked views. Table, board, list, gallery, calendar and timeline first; then chart, form, feed, map and dashboard | A project tracker with related databases works, and 10,000 rows stay responsive |
| 3 | Team | Invites, groups, teamspaces, sharing levels, public pages, comments, mentions, notifications, page history | Permission tests pass for every role through UI, API and realtime |
| 4 | API and import | REST endpoints, tokens, OAuth, webhooks, Markdown endpoints, Notion export ZIP import | The official JS client passes our contract tests on all four API versions |
| 5 | MCP | `/mcp` with sign-in, search, fetch, create and update tools | Claude can connect, find a page and edit it |
| 6 | Workers | Runner, secrets, schedules, syncs, webhooks, OAuth, `oo` CLI | Workers built from Notion's documented examples run unchanged |
| 7 | Custom blocks | Iframe host, data bindings, permission prompts, use inline, as a full page and as a database view | Notion's quickstart block runs unchanged and respects viewer permissions |
| 8 | Desktop | Windows, macOS and Linux installers, local data, backup, optional connection to a server | A clean PC installs and runs it without Docker |
| 9 | Remaining parity | Synced blocks, buttons, automations, AI assistant (your own API key or a local model) that can call Worker tools, rest of `parity.md` | Only excluded items remain |

Desktop can move up to follow Phase 2 if you want the PC version sooner; it does not depend on phases 3–7.

I give no dates because there is nothing to base them on yet. Phase 1 will show the real pace.

## Phase 0 tasks

Workers implement these through aaagent. Each task is small, declares its `files:` and leaves the project working.

| Task | Delivers | Depends on |
|---|---|---|
| 1. Scaffold | pnpm workspace, strict TypeScript, Biome, Vitest, root scripts `lint`, `typecheck`, `test`, `build`; `.gitignore` | – |
| 2. Database layer | `packages/db`: Drizzle schema for users, workspaces, pages, documents and blocks; migrations; both drivers; one test suite that runs on either | 1 |
| 3. Server shell | `apps/server`: config from env, health check, error format, serves the web build | 1, 2 |
| 4. Web shell | `apps/web`: routing, sidebar and page layout, light and dark themes | 1 |
| 5. Docker | Multi-stage image, `compose.yaml` with app and Postgres, volumes, default port 7788 | 3, 4 |
| 6. **Prototype: editor** | BlockNote with UUID block ids, our own columns, toggles with nested content, Korean/Japanese/Chinese typing | 1 |
| 7. **Prototype: editing plus API** | Two clients and a server-side API write edit the same page at once; the `blocks` table matches afterwards and survives a restart | 2, 3, 6 |
| 8. Docs | `docs/architecture.md` (the rules above), `docs/parity.md`, README | 1 |

**Decision point after 6 and 7:** if BlockNote cannot support columns or stable ids cleanly, we use Tiptap directly with our own block schema. If server-side writes cannot be made reliable, I bring the design back to you before Phase 1.

### Before Phase 0 starts
- **Node 24 is needed on this machine.** It has Node 18 and no pnpm. Install it next to the existing version, then confirm the sandboxed workers can see it. I will give you the commands.
- **Disk space is low.** `/mnt/HDD1` is 99% full with 114 GB free. That is enough to start, but watch it as Docker images build up.
- **Run at most two tasks in parallel.** The machine has 4 cores and about 6 GB of memory available.
- **Commits go straight to `main`** in the current aaagent branch mode. I will keep that unless you change it.

## Verification

Every task: `pnpm lint && pnpm typecheck && pnpm test && pnpm build`.

End of Phase 0:
1. `docker compose up --build` on a clean checkout. `http://localhost:7788` loads and the health check reports the database as connected.
2. The database tests pass on both PGlite and Postgres 17.
3. Playwright: two browsers type on one page while a script appends a block through the server. All three edits appear in both browsers, and the `blocks` table matches the document after a restart.
4. Editor check by hand: columns, nested toggles, drag and drop, and Korean input.

Later phases add:
- Contract tests with the unmodified official packages: `@notionhq/client`, `@notionhq/workers`, `@notionhq/custom-blocks`.
- A permission test for every role against every endpoint.
- A security review of phases 3, 6 and 7 before they are called finished.

## Main risks

| Risk | Response |
|---|---|
| Full parity never ends because Notion keeps shipping | `parity.md` sets the target; each phase is useful on its own |
| Notion changes its API or the beta custom block SDK | Version adapters, pinned SDK versions, contract tests |
| Live editing and API writes conflict | Prototyped in Phase 0, before anything depends on it |
| Formula and rollup speed on large databases | Cached computed values, tested at 10,000 rows in Phase 2 |
| Worker models make subtle mistakes in sync, permissions or sandboxing | Small tasks, tests written into each plan, and I check those areas myself on top of the reviewer |
