# Architecture

OOorganize is a self-hosted workspace that works like Notion: nested pages, blocks, databases and plugins. The approved product plan is [plan/plan.md](../plan/plan.md). Phase 1 is a usable daily-notes app: one owner workspace with owner-created member accounts, nested SQL-backed pages, live BlockNote/Yjs co-editing, files, search, favorites, trash and restore. Databases, plugins, the Notion-compatible `/v1` REST API and the desktop app are still planned; see [docs/parity.md](parity.md) for the row-by-row audit.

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

The workspace scaffold, `apps/web`, `apps/server`, `packages/core`, `packages/db` and `packages/editor` exist today with Phase 1 functionality. Every other folder is planned.

```
apps/server          exists    today: config, health check, error format, auth/sessions, authenticated internal /api pages/events/search/files, production + optional prototype collaboration, serves the web app; planned: /v1 REST, jobs, MCP
apps/web             exists    today: React app shell with auth guards, setup/sign-in, sidebar tree/favorites/recent/trash, search dialog, page options, production BlockNote editor/live host and lazy prototype pages
apps/runner          planned   runs plugin Workers, isolated from the server
apps/desktop         planned   Electron shell
packages/core        exists    today: ids, fractional index, auth service (scrypt passwords, sessions, owner bootstrap, member accounts), can() permissions, page/trash/favorite/search/file domain services; planned: sharing, multi-workspace and further domain services
packages/db          exists    Drizzle schema, migrations, Postgres and PGlite drivers
packages/editor      exists    shared block schema, our own columns, callout/equation/extra blocks and mentions, Yjs block mutations, projection, id repair and merge recovery
packages/notion-api  planned   API types, validation, version adapters
packages/markdown    planned   Notion-flavored Markdown conversion
packages/formula     planned   formula parser and evaluator
packages/cli         planned   `oo` command
```

## Rules that are expensive to change later

These rules describe the built Phase 1 architecture and the planned boundaries. The production paths below are always mounted; the prototype pages/routes and anonymous `/collab` fallback are opt-in only with `OO_PROTOTYPE=1` and are off by default.

### 1. The data model follows Notion's API objects

The persistent model uses Notion's API objects: page, block, database, data source and view, with UUID ids. A database contains one or more data sources. Phase 1 persists `users`, `workspaces`, `workspace_memberships`, `sessions`, `password_credentials`, `pages`, `documents`, `blocks`, `files` and `page_favorites`; databases, data sources and views are planned.

**Why:** the REST API, its version adapters, MCP and the export import all target these objects. One model means adapters translate payload shapes instead of remapping a second internal schema.

**Do not:** invent a separate internal object model, or rename or restructure these objects for the convenience of one feature.

### 2. Page content lives in one Yjs document per page

Each page has one Yjs document that holds its content. A `blocks` table is derived from that document for API reads and search. API writes go through the Yjs document, and the table is updated before the API responds. In Phase 1 the server stores one canonical document per page in `documents.state` and updates `blocks` only from the Yjs projection in `saveDocument`.

**Why:** live co-editing and server-side API writes must converge on the same document. The derived table gives SQL reads and search without competing with the document as the source of truth for content.

**Do not:** write to `blocks` anywhere except the Yjs projection. Never edit `blocks` rows directly to change page content, and never treat the table as the source of truth.

### 3. Page properties, titles and the page tree live in SQL

Page properties, titles and the page tree are stored in SQL. Conflicts are last write wins, and changes are broadcast to open clients. Phase 1 implements this through authenticated `/api/pages` routes and transaction-local updates; positions use fractional indices ordered by SQL `COLLATE "C"`. Successful metadata writes publish sanitized `page.created`, `page.updated`, `page.moved`, `page.trashed`, `page.restored` and `page.deleted` events on `/api/events`.

**Why:** the sidebar tree, search, sharing and API reads need these values in SQL. They are small records with simple conflict rules, while page content stays in Yjs.

**Do not:** keep titles, properties or the tree only in Yjs or on disk, or write them to SQL without broadcasting the change to open clients.

### 4. Every read and write goes through `can(user, action, resource)`

Every read and write calls `can(user, action, resource)` in `packages/core`, including the first page feature. The UI, authenticated internal routes, collaboration hooks and domain services all use this same check. `can()` is synchronous, pure and deny-by-default with owner/member rules; the UI may hide controls for UX, but the server enforces the check. Later sharing extends the same `can()` model.

**Why:** one permission implementation keeps every surface consistent, and permission tests can exercise the same rules through each entry point.

**Do not:** query or change pages without the `can()` check. Do not add a second permission system in a route, UI component, MCP tool or plugin action.

### 5. The API is written once, for version `2026-12-01`

Handlers and domain code implement one canonical API version, `2026-12-01`. Adapters in `packages/notion-api` will translate for `2026-03-11`, `2025-09-03` (the official JS client's default) and `2022-06-28`. Phase 1's authenticated internal `/api/*` routes are not the public `/v1` API; `/v1`, its adapters and MCP are planned.

**Why:** maintaining four versions of each endpoint in core logic multiplies every change and test. Version differences belong at the boundary.

**Do not:** branch handlers or domain logic on the API version, duplicate endpoints per version, or put version-specific payload shaping outside the version adapters.

### 6. Plugins are untrusted code

Plugins are planned. Workers will run in a separate container with no database access, time and memory limits and a scoped token. On desktop the isolation is weaker, so the app warns before install. Custom blocks will run in a sandboxed iframe on a separate origin, with a strict content policy and per-viewer permission prompts.

**Why:** plugin code comes from outside the project and may be buggy or hostile. Process, container and origin boundaries limit what it can read and change.

**Do not:** give a plugin runner or Worker database access, run Worker code inside the server process, serve custom blocks from the app origin, loosen the iframe content policy, skip per-viewer permission prompts, or remove the desktop install warning.

## Accounts and sessions

- On first run, `GET /api/auth/status` reports `setupRequired: true` until any user and workspace exist. `POST /api/auth/setup` creates exactly one owner, one workspace and the owner membership (`workspace_memberships` has a partial unique index for one owner in Phase 1), then signs the owner in. The setup and sign-in routes are public and same-origin guarded; `/api/auth/status`, `/api/auth/setup`, `/api/auth/sign-in` and `/api/auth/sign-out` are registered unconditionally.
- The owner creates member accounts from the Home page (`POST /api/auth/accounts`, `workspace.manage_members`). `GET /api/auth/me` requires a resolved session and `workspace.read`. `POST /api/auth/sign-in` verifies credentials, `POST /api/auth/sign-out` revokes the session best-effort and clears the cookie. There are no invitations, email flows or password reset yet.
- Passwords are hashed with `scrypt` (`N=16384`, `r=8`, `p=1`, 16-byte salt, 64-byte key; 8–200 characters) and never stored or logged in plaintext. Sign-in failures use the same invalid-credentials response and timing equalization.
- Session tokens are 32 random bytes encoded base64url; only the SHA-256 hex digest is stored in `sessions.token_hash`. Sessions expire after 30 days, and `last_used_at` is touched at most every 5 minutes. The session cookie is `oo_session` with `HttpOnly; SameSite=Lax; Path=/`, adds `Secure` when the request protocol is HTTPS, and is cleared on sign-out.
- State-changing auth routes run a same-origin guard: a `Sec-Fetch-Site` value containing `cross-site`, or an `Origin` whose host differs from `Host`, returns `403 restricted_resource`. Missing sessions return `401 unauthorized`; permission failures return `403 restricted_resource`; validation conflicts use `400 validation_error` and `409 conflict_error` without leaking credentials or internals.
- The web shell uses an `AuthProvider` state machine (`loading`, `setup-required`, `signed-out`, `signed-in`, retryable `error`) probing `/api/auth/status` then `/api/auth/me`. `/setup` and `/sign-in` are public-only routes; production app routes are wrapped in `RequireAuth`, and `/prototype/*` routes are lazy and skip auth probing while staying outside the auth guard.

## Authorization

- `can(user, action, resource)` in `packages/core` is the single permission path. `AuthUser` carries `userId`, `workspaceId` and role (`owner` or `member`); resources are `workspace`, `page` or `file` with optional `inTrash`. Missing/malformed actors, cross-workspace resources and unknown actions are denied.
- Owners may perform every Phase 1 action. Members may read the workspace/search, read/create/update/move/delete/favorite active pages, restore trashed pages, and read/create/delete active files; they cannot update/manage the workspace, permanently delete pages, or operate on trashed pages except restore. `page.delete_permanent` is owner-only and `page.restore` requires a trashed page.
- On the server, the request auth hook resolves `oo_session` into `request.auth`; `requireAuth` returns the actor/context or throws `401`/`403`, and `requireCan` delegates to `can()`. Domain services in `packages/core` authorize every operation through `can()` independently of route order; route handlers also run `requireAuth`/`requireCan` as defense in depth.
- Collaboration checks use core `resolveSession`/`can()` in `onAuthenticate` and re-check the current page row in async `beforeSync` (see below). UI role/icon checks are UX only and never replace the server check. Phase 3 sharing and multi-workspace rules will extend the same `can()` function and fields.

## Pages, metadata, and SSE

- Authenticated internal routes manage pages: `GET /api/pages/tree`, `GET /api/pages/:pageId`, `POST /api/pages`, `PATCH /api/pages/:pageId` (title, icon, cover, properties), `POST /api/pages/:pageId/move`, `POST /api/pages/:pageId/duplicate`, `POST /api/pages/:pageId/favorite`, `GET /api/pages/favorites`, `GET /api/pages/trash`, `POST /api/pages/:pageId/trash`, `POST /api/pages/:pageId/restore` and `DELETE /api/pages/:pageId`. They use strict request validation, safe error codes and `sameOriginGuard` on state-changing methods.
- Page titles, icon/cover/properties and tree positions live in SQL with last-write-wins updates. Sibling order uses fractional index strings and SQL `COLLATE "C"` ordering; moves reject self/descendant cycles, missing/trashed/foreign parents and invalid bounds. New pages receive initial Yjs content and matching `blocks` projection rows. `duplicatePage` copies validated metadata and Yjs content with fresh block ids and documented fallback to initial content.
- Favorites are per-user rows in `page_favorites` keyed by `(userId, pageId)`. Adding/removing is idempotent, authorized through `page.favorite`, and not broadcast on SSE because another user's favorites are irrelevant to the event's workspace audience.
- `GET /api/events` is an authenticated SSE channel: `requireAuth` and `requireCan("workspace.read")` run before hijacking the response. The in-memory `MetadataBroadcaster` groups subscribers by workspace, publishes `page.created`, `page.updated`, `page.moved`, `page.trashed`, `page.restored` and `page.deleted` only after successful writes, and re-checks `can("page.read")` per subscriber/event. It sends a `ready` frame, writes a 25-second unref heartbeat, isolates throwing subscribers, cleans up on disconnect, and closes on server `preClose`. Delivery is single-process and non-durable.

## Production collaboration auth

- `/collab` is an always-mounted Hocuspocus WebSocket endpoint. Document names must be canonical lowercase dashed UUID page ids; uppercase, undashed or malformed names are refused so a page cannot open as separate Y.Docs.
- `onAuthenticate` reads the `oo_session` cookie (or a Hocuspocus token if supplied) and resolves it through core `resolveSession`. An active same-workspace page is required, and the actor must pass `can("page.read")` and `can("page.update")`; missing, expired, revoked, cross-workspace, non-member or trashed targets fail closed. Invalid credentials never fall back to anonymous access.
- Anonymous prototype collaboration is allowed only when `OO_PROTOTYPE=1` and **no credential is supplied**, and still requires an active existing page. The prototype routes themselves are registered only when `OO_PROTOTYPE=1`; production routes use the same authenticated endpoint regardless of the flag.
- The async `beforeSync` hook runs before applying client updates. For authenticated connections it re-checks the current page row (`workspaceId`, `inTrash === false`) and `can("page.update")`, refusing denied or newly trashed pages without touching recovery, save or observers; it then applies the update with `applyUpdateWithRecovery` so deliberate and concurrent edits are handled consistently.
- WebSocket upgrades are accepted only on `/collab`, only when an `Origin` host matches `Host` (a missing `Origin` is allowed), with a 16 MiB message limit, and are refused with `503` while the server is closing. One server process keeps open documents in memory; persistence is file/SQL-backed per page.

## Files

- Uploaded files are stored on local disk under `OO_DATA_DIR/files`; the `files` table stores workspace/page FKs (`pageId` nullable), creator, sanitized display name, UUID `storageKey`, normalized MIME type, size, SHA-256 checksum and timestamps. `FileStorage` is the storage seam for a future S3 backend. Writes use a temporary file plus rename; keys are validated UUID paths; filenames are sanitized and MIME types normalized; uploads are limited to 25 MiB; failed inserts and permanent page deletes perform best-effort blob cleanup.
- `POST /api/files?name=...&pageId=...` is authenticated and same-origin guarded, accepts raw bytes with base Content-Type (defaulting to `application/octet-stream`), validates page ownership/active state and returns a safe `FileSummary` (no `storageKey` or path). `GET /api/files/:fileId` is authenticated, resolves through core `readFileContent` with `can("file.read")`, and returns exact bytes with safe headers: an inline allowlist for safe image/PDF/audio/video/plain-text types and `attachment; filename*=UTF-8''...` with `application/octet-stream` for everything else, plus CSP `default-src 'none'; sandbox`, `X-Content-Type-Options: nosniff` and `Cache-Control: private, no-store`. There are no public file URLs.
- The web client uploads through `/api/files` using same-origin cookies and wires `uploadFile` into BlockNote media/file blocks and cover uploads. Image/video/audio/file/PDF blocks store the returned same-origin URL and reload through the authenticated file route.

## Search

- `GET /api/search?q=...&limit=...` requires authentication. Core `searchWorkspace` checks `search.read` before validation/DB work, restricts to active pages in the actor's workspace, and re-filters results through `can("page.read")`.
- Matching covers SQL titles (all text items), `properties::text` and the derived `blocks.plain_text` projection using case-insensitive `ILIKE ... ESCAPE '\'` with `%`, `_` and `\` escaped. Queries are trimmed, non-empty and at most 200 characters. Candidates are bounded; results default to 20 and cap at 50, dedupe per page preferring title > property > block, and order by match kind then `lastEditedAt` desc then page id. Snippets are bounded plain text centered on the first match with safe Unicode boundaries and control-character removal. There are no filters, ranking models or fuzzy search yet.

## Trash semantics

- Trashing marks the target page and every active same-workspace descendant with one shared `trashedAt` batch timestamp, preserving document state, `blocks` rows and file rows. Already-trashed descendants keep their earlier timestamp.
- Restoring restores the target, same-batch descendants (matching `trashedAt`) and the trashed ancestor chain. Separately trashed descendants and other children of restored ancestors stay in trash.
- Permanent deletion is owner-only and trashed-only, deletes the target and all same-workspace descendant rows with FK cascades for documents/blocks/files, keeps workspace-level files (`pageId = null`), and best-effort deletes stored blobs after the transaction commits.
- `listTrash` returns active workspace trashed pages ordered by `trashedAt DESC NULLS LAST`, position and id with `can("page.read")` filtering. Collaboration rejects trashed pages during authentication and re-checks trash state in `beforeSync`. Trash/restore/delete routes publish sanitized metadata events on `/api/events`.

## How an edit flows

The production editor on `/p/:pageId` and the authenticated collaboration endpoint are built. Page title, icon, cover, properties and tree changes go through authenticated `/api/pages` SQL routes; page body edits flow through Yjs over `/collab`.

An edit typed in the browser:

1. The shared `PageEditor` applies the change to the page's Yjs document in the browser through `CollaborationExtension` and the production `PageProvider`. The editor mounts only after the first `synced` event.
2. The provider opens an authenticated WebSocket to `/collab`. Hocuspocus resolves the session, checks the active page and `page.read`/`page.update` via `can()`, and `beforeSync` re-verifies the page row and permission before applying the update with recovery. Open authenticated clients on the page receive and render the update and awareness/cursors.
3. The server debounces saves for 1 s and at most 5 s. `saveDocument` updates `documents.state` and only the changed rows of `blocks` from the Yjs projection (plus id repair as needed). A failed save stays in memory and is retried with growing delay; a failed metadata route answers an error without affecting open editors.
4. The browser replays unacknowledged offline edits before its sync handshake and ignores early update messages before SyncStep2, as described in "Live editing findings".

An edit made to page metadata (for example the title input, page options or Move to dialog):

1. The client calls the authenticated `/api/pages/...` route with same-origin cookies.
2. The route authenticates, validates the strict body, and calls the core page service where `can()` authorizes the operation and SQL updates the page/tree last-write-wins.
3. After success the route publishes a sanitized metadata event on `/api/events`; sidebar and open-page subscribers update locally or reload the tree as needed.
4. Page content itself remains in the Yjs document; Phase 1 has no public authenticated REST route for block mutations. The unauthenticated prototype REST block routes (`/api/prototype/pages/...`) exist only when `OO_PROTOTYPE=1` and use the same Yjs document, recovery and save path as the prototype live route.

In both paths the Yjs document changes first and the `blocks` table second. Only save/projection code writes to `blocks`. Edits to page titles, properties and the page tree go to SQL under rule 3 instead.

## Conventions

- Each workspace package keeps `src/` and `test/` as sibling folders at the package root, as in `packages/core`.
- Relative imports use the `.js` extension, for example `export { newId, parseId } from "./ids.js"`.
- Packages expose a `source` export condition that points at `src/`. Tests and development resolve TypeScript source through this condition, so tests run without a build.
- SQL must work on both Postgres 17 and PGlite. Do not rely on one driver behaving differently from the other.
- Browser code must not use `crypto.randomUUID`. Browsers only offer it on HTTPS and localhost, and the app must work on plain-HTTP LAN addresses. Build UUID v4 values from `crypto.getRandomValues` instead.

## Editor findings

The shared editor at `/prototype/editor` and the production page route use `PageEditor` with BlockNote core 0.58 through `packages/editor` and the Mantine view in `apps/web`. Its schema is BlockNote's default blocks plus `callout`, `equation`, `childPage`, `breadcrumb`, `tableOfContents`, `bookmark`, `embed`, `columnList` and `column` layout blocks written from scratch on the public layout-block API, plus `inlineEquation`, `pageMention` and `dateMention` inline specs; no `@blocknote/xl-*` package is used.

What works:

- **Stable block ids:** BlockNote generates UUID v4 ids with lib0, including without HTTPS or `crypto.randomUUID`. Copy and paste gives the pasted block a new id and keeps the original id.
- **Columns:** `columnList` (`layoutOnly`, `children: { allow: ["column"], min: 1 }` so a merged single-column row stays valid; `removeBlock` still dissolves a two-column layout when one column is removed) and `column` (`layoutOnly`, `children: { allow: "blocks", exclude: ["columnList"] }`, `placeable: "namedOnly"`, numeric `widthRatio` prop) render side by side at desktop widths and stack below 768 px. The slash menu inserts two or three empty columns and puts the cursor in the first; from inside a column it inserts the new layout after the enclosing column list, and on an empty block with children it inserts after that block so no children are lost. Deleting a column's content and then the column dissolves the layout into normal blocks without losing the other column's text. Moving a block into a column with the side-menu drag handle works.
- **Toggles:** BlockNote's `toggleListItem` and toggleable `heading` work inside columns. Children collapse and expand, and three levels of nested toggles round-trip through Yjs.
- **IME typing:** Korean, Japanese and Chinese composition works in paragraphs and inside columns without duplicated or lost characters, and Enter while composing does not split the block.
- **Undo and redo:** Inserting columns is undoable and redoable through the Yjs undo extension.
- **Custom blocks and mentions:** callout (safe icon + content), equation (plain monospace text), child page (safe link for an existing page), breadcrumb labels, table-of-contents heading labels, bookmark (safe http/https link, manual title), embed (safe HTTPS iframe with `sandbox="allow-scripts allow-presentation"`, `referrerpolicy="no-referrer"` and lazy loading), page and date mentions (safe DOM text, no raw HTML) round-trip through Yjs/projection and render without HTML injection.
- **Editing parity controls:** BlockNote's default formatting toolbar is wrapped with a validated safe-link create/edit/remove flow and default text/background colors, bold/italic/underline/strike/code, Markdown shortcuts and default paste handler configured to prefer HTML over plain-text Markdown when both exist. An accessible "Turn into" select exposes paragraph, headings 1–4, list types, quote, code block, callout and equation conversions. Multi-block selections, drag handles and Markdown/HTML paste work and keep unsafe markup out of the DOM.

Workarounds and limits:

- `withCollaboration` hard-codes an initial paragraph with the placeholder id `initialBlockId`. The editor installs `CollaborationExtension` directly with the built-in history extension disabled so the first paragraph gets a normal UUID v4 id; this also keeps Yjs undo/redo.
- Columns are a prototype layout, not a full column editor: there is no drag-to-create or drop-beside-another-block-to-create-columns, no column resizing, and no inserting or removing a column through the UI. A single-column `columnList` produced by merged edits stays valid; `removeBlock` dissolves a column list down to one column.
- Code blocks use BlockNote's default `codeBlock` with a language select but no syntax highlighter is configured; equations are plain monospace text with no LaTeX rendering; inline equations have schema/render/projection support but no slash or menu insertion UI yet. Bookmarks accept a manual URL/title with no metadata preview; TOC lists synced heading labels without clickable anchors; child page links an existing picked page without auto-create/rename sync; page icons are emoji-only and covers accept image uploads only.
- BlockNote 0.58's published type declarations are not compatible with `exactOptionalPropertyTypes`, so that flag is disabled in the three TypeScript configs that compile editor or BlockNote-consuming code (`packages/editor`, `apps/web` and the tests config); the base config keeps it on.
- The `/prototype/editor` route remains a local `Y.Doc` for editor checks; live editing and persistence are on the production page route `/p/:pageId` and, under prototype mode, on `/prototype/page/:pageId` (see "Live editing findings"). Comments are not built.

## Live editing findings

The live editor (production `/p/:pageId`, and the prototype live page `/prototype/page/:pageId` when `OO_PROTOTYPE=1`) and the prototype REST routes prove rule 2 for page content: two editors and an HTTP write converge on one Yjs document, and the `blocks` table matches its projection.

What was found and handled:

- **Hocuspocus hides store errors:** when `onStoreDocument` throws, Hocuspocus logs, keeps the document in memory and resolves, so `DirectConnection.disconnect()` can succeed after a failed save. HTTP writes call our own save function before responding and return 503 when it fails; the change stays in memory and is retried.
- **Reading a Y.Doc can write to it:** y-prosemirror's conversion (including BlockNote's `yDocToBlocks`) deletes elements that do not fit the schema directly in the Y.Doc it reads. Projection and reads therefore convert a clone. (The patched version no longer merges adjacent text nodes while reading; see the next item.)
- **y-prosemirror is patched:** `patches/y-prosemirror@1.3.7.patch` changes two things in y-prosemirror 1.3.7. `updateYFragment` matches block children by their `id` attribute instead of by position, so moving one block no longer rewrites every block it passes with its neighbour's id and text, and typing by another person in a passed block stays in that block. The reader also no longer joins two neighbouring `Y.XmlText` nodes (and `updateTextRun` writes through them as if they were one text), so two people starting in the same empty block no longer double the text. Only the ESM source in `src/` is patched; the CommonJS build in `dist/` is not. An upgrade of y-prosemirror needs the patch checked and applied again and `packages/editor/test/realEditor.test.ts` run.
- **Server writes keep Yjs identity:** `packages/editor` mutations build a ProseMirror document, validate it against the schema and apply it with `initProseMirrorDoc` and `updateYFragment` instead of clearing and rebuilding the fragment. Input ids are ignored and new ids are generated; a page always keeps at least one block.
- **Block ids can collide:** two pages can receive the same id and concurrent moves can duplicate an id. Saving repairs missing, malformed, repeated and taken ids, and retries on a unique violation at most three times.
- **Opening an editor early invents content:** a BlockNote editor on an empty fragment creates its own first paragraph. The live page mounts `PageEditor` only after the first `synced` event so two clients on a new page do not create two paragraphs.
- **Plain-HTTP LAN addresses:** the live page and editor avoid `crypto.randomUUID`; UUIDs use `crypto.getRandomValues`, and WebSocket connections work over `ws:` on a non-localhost HTTP origin.
- **Merged structure is repaired before reading:** concurrent inserts at the same position (two type changes, two "first child" additions, two column deletions) can leave a block container with several block contents, several child block groups, duplicate sibling blocks or empty column/group structures. y-prosemirror's reader deletes elements whose merged children do not fit its schema, so `repairStructure` runs before it reads: in the browser through `installMergeRepair`, on the server in `afterLoadDocument`, and on clones in `projectBlocks` and `editorBlocksFromDoc`. It keeps the first block content in document order and deletes the rest, moves later block groups' children (cloned) into the first and deletes the later group, deletes an equal duplicate sibling block with the same id (keeping the first; differing duplicates stay and `repairBlockIds` fixes them), deletes empty nested block groups, keeps single-column column lists valid (`min: 1`, while `removeBlock` still dissolves a two-column layout when one column is deleted), deletes empty column lists, and inserts an empty paragraph into an empty column or empty page. Repairing before y-prosemirror also means replicas that repair the same conflict converge on the same first survivor.
- **Recovering edits that Yjs would drop:** moving or merging content in Yjs means copy and delete, so an edit made at the same time inside the old copy disappears with it. A deletion in an incoming client update counts as deliberate only when it is in that update's own delete set; deletions Yjs adds while applying the update to already-deleted or replaced content are restored into the living copy of the block (`applyUpdateWithRecovery`). It runs only on the server, in Hocuspocus's `beforeSync` hook, so every client update is recovered once and the repaired result is what all clients and the `blocks` table receive. The browser sends its unacknowledged offline edits as one merged update before its sync handshake, so the server applies them against the state they were made on rather than after the server's moved state has reached the browser first. When two people move the same block at the same time and the page has two copies with one id, the server keeps the copy from the latest update, deletes the other copies and merges their text and children into the surviving copy (`mergeCopies`). Because recovery reads deleted items and the edits inside them, the server's Y.Docs use `gc: false` and keep deleted content. The `known limits` tests in `packages/editor/test/mergeRepair.test.ts` still describe documents without the server function.
- **Ignoring live updates before SyncStep2:** the browser provider ignores Yjs sync update messages (type 2) until it is synced. On reconnect the server applies the client's offline edits and broadcasts its repairs as normal updates, which can reach the browser before the full state (SyncStep2). Applying those updates alone can show a block whose old content was deleted before its new content arrives, and merge repair would then fill it with an empty paragraph and send that to the server. Because the server handles messages in order, every update sent before SyncStep2 is already contained in SyncStep2, and later updates arrive after it, so dropping the early updates loses nothing. SyncStep1, SyncStep2 and non-sync messages (awareness, auth, sync status) are still handled.
- **Cost of keeping deleted content:** after a simulated heavy day (about 20000 typed characters, 300 type changes and 300 moves on a 200-block page), the stored document is 236 KB instead of 78 KB and loads in 7 ms instead of 4 ms. Cleaning up old deleted content is planned together with page history (Phase 3).
- **Remaining limits of live editing:** (1) a deletion made inside a block while somebody else moves it or changes its type does not survive, so the deleted text can come back (for example a slash command like `/heading`); (2) when text repeats itself ("abab"), a recovered letter can be misplaced, very rarely dropped or doubled; (3) offline edits are only in the browser tab and are gone when it is closed; (4) two people who split the same block (Enter) at the same moment both keep the second half, so it appears twice; (5) text typed into a block while somebody else joins it to the previous block with Backspace is lost with the deleted block.
- **Unsafe text never reaches SQL:** projection strings (`plainText` and deeply inside `props` and `content`, including keys) and blocks given to `insertBlocks`/`updateBlock` drop NUL and unpaired surrogates, which PostgreSQL text and JSONB cannot store. Failed saves log only the page id plus the innermost cause's message and code, never Drizzle's query parameters or page content.
- **One document per page:** WebSocket document names must be the canonical lowercase dashed page id; uppercase and undashed spellings are refused, and the live page canonicalizes its URL parameter, so one page never opens as separate Y.Docs that overwrite each other.
- **Saves are bounded, serialized and retried:** each page has one save lock shared by debounced saves, `mutate` and `read`; debouncing waits 1 s and saves at most after 5 s. A synchronous change counter prevents unchanged documents from being saved again while preserving changes made during a save. Failed background saves are logged with the page id and cause, then retried with growing delay; a successful save unloads a document with no connections. A rejected request keeps a pending save scheduled, and `mutate` disconnects its direct connection outside the page lock so an HTTP write cannot deadlock against a save. `created_at` is kept; `last_edited_at` changes only on edited rows and the page.

## Prototype mode and remaining limits

- **Warning:** `OO_PROTOTYPE=1` is opt-in and defaults to `0`/off. When enabled it registers unauthenticated prototype pages and routes (`/prototype/editor`, `/prototype/page/:pageId`, `/api/prototype/pages...`) and permits an anonymous `/collab` fallback on active pages when no credential is supplied. Anyone who can reach the server can then read and change prototype pages and edit active pages anonymously over `/collab`. Never expose prototype mode publicly or on an untrusted network; use it only on a trusted local network. Even in prototype mode, an invalid or revoked credential never falls back to anonymous access.
- The prototype routes remain content-only checks: page titles, properties, tree metadata, favorites, trash UI and search are exercised through the production authenticated API rather than the prototype routes. The prototype editor at `/prototype/editor` uses a local `Y.Doc`.
- Prototype limits carried forward: columns remain the prototype layout described in "Editor findings" (no resize/drag-create/insert/remove); open documents and the metadata SSE broadcaster are in memory and restricted to a single server process; offline support is limited to the browser tab; deleted content is retained in Yjs until Phase 3 history cleans it up.
- Phase 1 has no `/v1` Notion-compatible API, no S3 storage backend, no plugins/Workers, no databases/views, no sharing or multi-workspace support and no comments. The production internal `/api/*` routes and `/collab` are the supported application paths.
