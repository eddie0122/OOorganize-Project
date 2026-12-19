# Architecture

OOorganize is a planned self-hosted workspace that will work like Notion: nested pages, blocks, databases and plugins. It is planned to run as one codebase on a server with Docker Compose or on a personal computer as a desktop app, and to serve the same `/v1` REST API that Notion integrations expect. The approved product plan is [plan/plan.md](../plan/plan.md).

## Technology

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

## Folder layout

The workspace scaffold, `apps/web`, `apps/server`, `packages/core` and `packages/db` exist today. Every other folder is planned.

```
apps/server          exists    today: config, health check, error format, serves the web app; planned: REST, realtime, jobs
apps/web             exists    React app shell: routing, layout, theme, server status
apps/runner          planned   runs plugin Workers, isolated from the server
apps/desktop         planned   Electron shell
packages/core        exists    today: newId, parseId; planned: domain services and the single permission check
packages/db          exists    Drizzle schema, migrations, Postgres and PGlite drivers
packages/editor      planned   block schema shared by web and server
packages/notion-api  planned   API types, validation, version adapters
packages/markdown    planned   Notion-flavored Markdown conversion
packages/formula     planned   formula parser and evaluator
packages/cli         planned   `oo` command
```

## Rules that are expensive to change later

These rules describe the planned system. Beyond the workspace scaffold, `apps/web`, `apps/server`, `packages/core` (`newId`, `parseId`) and `packages/db`, none of it is built yet.

### 1. The data model follows Notion's API objects

The persistent model uses Notion's API objects: page, block, database, data source and view, with UUID ids. A database contains one or more data sources.

**Why:** the REST API, its version adapters, MCP and the export import all target these objects. One model means adapters translate payload shapes instead of remapping a second internal schema.

**Do not:** invent a separate internal object model, or rename or restructure these objects for the convenience of one feature.

### 2. Page content lives in one Yjs document per page

Each page has one Yjs document that holds its content. A `blocks` table is derived from that document for API reads and search. API writes go through the Yjs document, and the table is updated before the API responds.

**Why:** live co-editing and server-side API writes must converge on the same document. The derived table gives SQL reads and search without competing with the document as the source of truth for content.

**Do not:** write to `blocks` anywhere except the Yjs projection. Never edit `blocks` rows directly to change page content, and never treat the table as the source of truth.

### 3. Page properties, titles and the page tree live in SQL

Page properties, titles and the page tree are stored in SQL. Conflicts are last write wins, and changes are broadcast to open clients.

**Why:** the sidebar tree, search, sharing and API reads need these values in SQL. They are small records with simple conflict rules, while page content stays in Yjs.

**Do not:** keep titles, properties or the tree only in Yjs or on disk, or write them to SQL without broadcasting the change to open clients.

### 4. Every read and write goes through `can(user, action, resource)`

Every read and write must call the planned `can(user, action, resource)` check in `packages/core`, starting with the first page feature. The UI, REST API, MCP and plugins must all share this check. The domain services and `can()` are planned; `packages/core` currently exports only `newId` and `parseId`.

**Why:** one permission implementation keeps every surface consistent, and permission tests can exercise the same rules through each entry point.

**Do not:** query or change pages without the `can()` check. Do not add a second permission system in a route, UI component, MCP tool or plugin action.

### 5. The API is written once, for version `2026-12-01`

Handlers and domain code implement one canonical API version, `2026-12-01`. Adapters in `packages/notion-api` translate for `2026-03-11`, `2025-09-03` (the official JS client's default) and `2022-06-28`.

**Why:** maintaining four versions of each endpoint in core logic multiplies every change and test. Version differences belong at the boundary.

**Do not:** branch handlers or domain logic on the API version, duplicate endpoints per version, or put version-specific payload shaping outside the version adapters.

### 6. Plugins are untrusted code

Workers run in a separate container with no database access, time and memory limits and a scoped token. On desktop the isolation is weaker, so the app warns before install. Custom blocks run in a sandboxed iframe on a separate origin, with a strict content policy and per-viewer permission prompts.

**Why:** plugin code comes from outside the project and may be buggy or hostile. Process, container and origin boundaries limit what it can read and change.

**Do not:** give a plugin runner or Worker database access, run Worker code inside the server process, serve custom blocks from the app origin, loosen the iframe content policy, skip per-viewer permission prompts, or remove the desktop install warning.

## How an edit flows

This describes the planned edit path; neither flow is built yet.

An edit typed in the browser:

1. The editor applies the change to the page's Yjs document in the browser.
2. Yjs sync (Hocuspocus) sends the update to the server, which checks `can(user, action, resource)` and applies it to the server-side Yjs document. Clients open on the page receive and render the update.
3. The server updates the affected rows in `blocks` from the Yjs projection.

An edit made through the REST API:

1. The client sends a request to a REST endpoint.
2. The server checks `can(user, action, resource)`, validates the request and turns it into a Yjs update for the page's document.
3. The server applies the update to the page's Yjs document and broadcasts it to open clients.
4. The server waits for the projection to update the affected `blocks` rows.
5. The server sends the API response only after the table is updated.

In both paths the Yjs document changes first and the `blocks` table second. Edits to page titles, properties and the page tree go to SQL under rule 3 instead.

## Conventions

- Each workspace package keeps `src/` and `test/` as sibling folders at the package root, as in `packages/core`.
- Relative imports use the `.js` extension, for example `export { newId, parseId } from "./ids.js"`.
- Packages expose a `source` export condition that points at `src/`. Tests and development resolve TypeScript source through this condition, so tests run without a build.
- SQL must work on both Postgres 17 and PGlite. Do not rely on one driver behaving differently from the other.
- Browser code must not use `crypto.randomUUID`. Browsers only offer it on HTTPS and localhost, and the app must work on plain-HTTP LAN addresses. Build UUID v4 values from `crypto.getRandomValues` instead.
