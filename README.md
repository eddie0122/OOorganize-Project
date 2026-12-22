# OOorganize

OOorganize is a self-hosted workspace that works like Notion: nested pages, blocks, live co-editing and plugins. It runs as one codebase on a server with Docker Compose or on a personal computer as a desktop app. A Notion-compatible `/v1` REST API is planned so existing integrations and Workers can run with minimal changes.

**Status:** Phase 1 is a usable daily-notes app, not full Notion. It has a single owner workspace with owner-created member accounts, nested SQL-backed pages, a BlockNote/Yjs live editor, file uploads, search, favorites, recent pages, breadcrumbs, and trash/restore. See [Notion parity](docs/parity.md) for the audited feature list and known gaps.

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

Then open [http://localhost:7788](http://localhost:7788).

- On first run, `/setup` asks for the owner email, name, password and workspace name. It creates the single owner account and workspace, then signs the owner in.
- Sign out from the top bar; sign back in at `/sign-in`.
- While signed in as the owner, the Home page has a **Create member account** form for adding local member accounts to the workspace. Members can use pages, search, files and live editing; permanent page deletion and workspace/member management stay owner-only.
- There are no invitations, email verification or password-reset flows yet.

The default data directory is `./data` (relative to the working directory). It holds the PGlite database (`db/`) and uploaded file bytes (`files/`).

The server reads these environment variables from the process environment. It does not load `.env` by itself; [`.env.example`](.env.example) lists them with their defaults:

| Variable | Default | Purpose |
|---|---|---|
| `OO_HOST` | `127.0.0.1` | Listen address |
| `OO_PORT` | `7788` | Listen port |
| `OO_DATA_DIR` | `./data` | Data directory for the PGlite database and `files/` uploads |
| `DATABASE_URL` | `pglite:<OO_DATA_DIR>/db` | `postgres://`, `postgresql://`, `pglite:<directory>` or `pglite::memory:` |
| `OO_WEB_DIR` | `apps/web/dist` in this repository | Built web app directory |
| `OO_LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent` |
| `OO_PROTOTYPE` | `0` (off) | Set to `1` to enable unauthenticated prototype pages/routes and the anonymous `/collab` fallback (see warnings below) |

For development, run the server and the web dev server in two terminals:

```sh
pnpm dev:server
pnpm dev:web
```

The server listens on `127.0.0.1:7788` by default, and the web dev server proxies `/api`, `/v1`, `/mcp` and `/collab` to it.

## Features and honest limits

Working in Phase 1:

- Nested pages in a sidebar tree with expand/collapse, create root/subpage, drag-and-drop reorder/nesting/outdent and safe error feedback.
- Page options: emoji icon, image cover, full width, small text and default/serif/monospace font; **Move to…** dialog; per-user favorites; breadcrumbs with clickable ancestors; per-browser recent pages (maximum 5 shown) and light/dark/system theme.
- Authenticated workspace search across page titles, properties and block text with snippets; **Ctrl/Cmd+K** or **Ctrl/Cmd+P** opens the search dialog (also used as quick open); **Ctrl/Cmd+Shift+N** creates a root page; **Ctrl/Cmd+\\** toggles the sidebar.
- Shared BlockNote editor: paragraphs, headings 1–4, bulleted/numbered/to-do lists, toggles and toggle headings, quotes, callouts, dividers, simple tables, code blocks, images, video, audio, files, PDFs via the file block, bookmarks, embeds, columns, table of contents, child pages, breadcrumb blocks and page/date mentions.
- Editing parity: slash menu with Korean aliases, formatting toolbar (bold/italic/underline/strike/code, text/background colors), safe link create/edit/remove, Markdown shortcuts, Markdown and HTML paste (HTML preferred when both exist), multi-block selection, drag handles, **Turn into**, and Yjs undo/redo.
- Live co-editing with cursors/awareness on `/p/:pageId`; uploads through BlockNote media/file blocks and cover upload; session-backed owner/member permissions enforced by `can()` on the server.
- Trash view with restore and owner-only confirmed permanent delete; workspace search; favorites sidebar section.

Known limitations and missing Notion features:

- Columns are slash-inserted 2-column or 3-column layouts only; there is no column resizing, drag-to-create, drop-beside-to-create or UI to insert/remove a single column.
- Code blocks have a language selector but no syntax highlighting configured. Block and inline equations are plain monospace text with no LaTeX rendering, and inline equations have no slash/menu insertion UI yet.
- Bookmarks store a manually entered URL/title with no metadata preview. Embeds allow only safe HTTPS URLs in a sandboxed (`allow-scripts allow-presentation`) iframe. PDFs open through the file block, not a dedicated PDF viewer.
- Table of contents lists synced heading labels without clickable anchors. Child page blocks link to an existing picked page only (no auto-create or rename sync). The **Link to page** picker inserts an inline page mention that renders as text and is not clickable yet. The Breadcrumb block shows path labels; the breadcrumbs above a page title are clickable.
- Page icons are emoji-only; covers accept image uploads only.
- Recent pages are stored only in this browser (up to 10 ids stored, maximum 5 shown) and are not account-synced. The theme preference is also local to the browser and not account-synced.
- Keyboard shortcuts are limited to the shortcuts listed above plus editor undo/redo and **Turn into**; there is no full Notion shortcut set or shortcut help.
- Duplicate exists in the core service and `POST /api/pages/:pageId/duplicate` API but has no UI action yet. Trashing an active page has no UI action yet: use the authenticated `POST /api/pages/:pageId/trash` endpoint (restore and owner permanent delete are in `/trash`).
- No sharing, multi-workspace switching, invites, comments, suggestions, page history/versioning, databases/views, templates, exports, notifications, MCP, plugins/Workers, S3 storage, desktop app or public `/v1` REST API yet. The `/v1` API remains planned.

## Files and uploads

Files are stored on local disk under `OO_DATA_DIR/files`, with metadata in the `files` SQL table (workspace/page ownership, sanitized display name, normalized MIME type, byte size, SHA-256 checksum and timestamps). The server only serves files through authenticated routes:

- `POST /api/files?name=...&pageId=...` accepts raw bytes with the declared `Content-Type` (defaulting to `application/octet-stream`), up to 25 MiB, for an active page in the signed-in user's workspace, and returns a safe file summary without server paths or storage keys.
- `GET /api/files/:fileId` requires a signed-in session and returns the exact bytes. Safe image/PDF/audio/video/plain-text MIME types are served `inline`; everything else is served as `attachment` with `application/octet-stream`. Responses send `X-Content-Type-Options: nosniff`, CSP `default-src 'none'; sandbox`, `Cache-Control: private, no-store` and an RFC 5987 `filename*`.

There are no public file URLs. Uploaded files are referenced by same-origin `/api/files/:fileId` URLs inside the editor; replacing the storage backend with S3 is a planned seam (`FileStorage`).

## Live co-editing

On `/p/:pageId` the editor connects over WebSocket to `/collab` and uses the page's canonical UUID as its Yjs document name. The server resolves the `oo_session` cookie (or a Hocuspocus token when supplied) through the auth service and requires an active page in the signed-in user's workspace with `page.read` and `page.update` permission. Updates are re-checked in an async `beforeSync` hook against the current page row, trash state and `can("page.update")` before applying. Invalid, expired or revoked credentials never fall back to anonymous access; trashed pages are rejected.

Edits sync to other signed-in viewers with awareness/cursors and save to SQL (`documents.state` plus the derived `blocks` projection) after a 1 s debounce, at most every 5 s. Open documents and the metadata SSE channel (`/api/events`) live in the server process and are not durable across a restart; offline edits live only in the browser tab and are lost when it closes. Deleted content is retained in Yjs until Phase 3 page history is built. Page titles, properties, tree order, favorites, search, files and trash metadata are backed by SQL.

## Prototype mode (warning)

**Warning:** `OO_PROTOTYPE=1` is off by default (`OO_PROTOTYPE=0`). Enabling it turns on unauthenticated prototype pages and routes (`/prototype/editor`, `/prototype/page/:pageId`, `/api/prototype/pages...`) and permits an anonymous `/collab` fallback on active pages when no credential is sent. Anyone who can reach the server can then create, read and change prototype pages and edit active page content anonymously over `/collab`. Never enable prototype mode on a publicly exposed server or an untrusted network; use it only on a trusted local network. Invalid credentials still never fall back to anonymous access.

To try it, build the app and start with prototype mode explicitly:

```sh
pnpm build
OO_PROTOTYPE=1 pnpm start
```

Then open [http://localhost:7788/prototype/editor](http://localhost:7788/prototype/editor) for the local prototype editor, or press "New prototype page" and open the same `/prototype/page/:pageId` address in a second browser window to edit together. Production routes (`/setup`, `/sign-in`, `/`, `/p/:pageId`, `/trash`) always use session authentication.

## Run with Docker

Requires Docker with the Compose plugin. No local Node or pnpm is needed.

```sh
docker compose up --build
```

Then open [http://localhost:7788](http://localhost:7788) and complete `/setup` to create the owner and workspace. The `app` service waits for the `db` service (Postgres 17) to become healthy and runs database migrations on start. Database data is stored in the `db-data` volume; the server data directory (`/data`, including `files/` uploads) is stored in the `app-data` volume. `OO_PROTOTYPE` is not enabled by default in Compose.

To reach it from other devices on the network, bind to all interfaces with `OO_BIND=0.0.0.0`:

```sh
OO_BIND=0.0.0.0 docker compose up --build
```

`docker compose` reads `.env` in the repository root by itself; the server run without Docker does not.

**Warning:** binding to other interfaces makes the app reachable by anyone on that network. Because owner setup is first-come, the first visitor can claim the owner account if setup has not been completed; complete `/setup` before exposing the port and only bind on a network you trust. Do not set `OO_PROTOTYPE=1` on an exposed deployment.

Stop it with Ctrl+C. If it runs in the background:

```sh
docker compose up -d --build
docker compose down
```

Data survives `docker compose down`. `docker compose down -v` deletes the volumes, including the database and uploaded files.

## Development

Requires Node 24 and pnpm 12.

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

`pnpm format` rewrites files with Biome. Database and server tests run on PGlite, so they need no Docker daemon.

### End-to-end tests

Playwright uses Chromium. Install it once:

```sh
pnpm exec playwright install chromium
```

Run the whole end-to-end suite or a single spec:

```sh
pnpm test:e2e
pnpm exec playwright test e2e/productionCollab.spec.ts
```

`playwright.config.ts` builds the server and a web test bundle (including `window.__ooEditor`) into `node_modules/.cache/oo-e2e-web`, starts the server with a temporary PGlite data directory under `node_modules/.cache/oo-e2e-data`, and runs serially with one worker and no retries. Its shared server sets `OO_PROTOTYPE=1` for the prototype specs.

Specs currently present in `e2e/`:

- `editor.spec.ts` — prototype editor checks (BlockNote defaults, columns, toggles, IME, clipboard) against `/prototype/editor`.
- `editorParity.spec.ts` — prototype editor formatting toolbar, colors, links, multi-block selection, turn-into, undo/redo, Markdown shortcuts/HTML paste and IME parity.
- `collab.spec.ts` — two-browser prototype live editing and prototype REST writes through `/api/prototype/pages...` / `/collab` with `OO_PROTOTYPE=1`.
- `productionCollab.spec.ts` — authenticated first-run setup, owner-created members, permission/guard checks, title SSE and two-browser production co-editing; starts an isolated file-backed server via `e2e/collabServer.ts`.
- `upload.spec.ts` — authenticated file upload/serve behavior, BlockNote image/PDF UI uploads, media/file block persistence and anonymous denial; starts an isolated server.
- `dailyNotes.spec.ts` — authenticated daily-notes workflow (setup, pages/subpages, blocks, mentions, 6.2B blocks, persistence, favorites, search, trash/restore); starts an isolated server.

The production specs authenticate through the real `/setup` and `/sign-in` UI and use isolated temporary data directories, while the three prototype specs rely on the shared `OO_PROTOTYPE=1` server. Prototype specs are not production auth coverage and their pages are local prototype state. Earlier progress noted prototype-spec caveats (platform-specific shortcut modifiers, anonymous prototype 401 console noise and shared-server contamination); those were addressed in Task 6.3 and the round-2 closeout, but do not assume an e2e run passed unless it was actually run and recorded.

## License

MIT. See [LICENSE](LICENSE).

OOorganize is an independent project and is not affiliated with or endorsed by Notion Labs, Inc.
