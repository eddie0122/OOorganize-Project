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

The workspace scaffold, `apps/web`, `apps/server`, `packages/core`, `packages/db` and `packages/editor` exist today. Every other folder is planned.

```
apps/server          exists    today: config, health check, error format, serves the web app, prototype live documents and routes; planned: production REST, realtime, jobs
apps/web             exists    React app shell: routing, layout, theme, server status, prototype editor and live page
apps/runner          planned   runs plugin Workers, isolated from the server
apps/desktop         planned   Electron shell
packages/core        exists    today: newId, parseId; planned: domain services and the single permission check
packages/db          exists    Drizzle schema, migrations, Postgres and PGlite drivers
packages/editor      exists    block schema shared by web and server, Yjs block mutations, projection and id repair; BlockNote defaults plus our own columns
packages/notion-api  planned   API types, validation, version adapters
packages/markdown    planned   Notion-flavored Markdown conversion
packages/formula     planned   formula parser and evaluator
packages/cli         planned   `oo` command
```

## Rules that are expensive to change later

These rules describe the planned system. Beyond the workspace scaffold, `apps/web`, `apps/server`, `packages/core` (`newId`, `parseId`), `packages/db` and the prototype editor and live-editing code in `packages/editor`, none of it is built yet. The prototype live routes and `/collab` have no accounts or permission checks and are enabled only when `OO_PROTOTYPE=1`.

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

Both paths are built for the prototype page editor. The production `can(user, action, resource)` check is still planned; the prototype routes and `/collab` are unauthenticated and enabled only when `OO_PROTOTYPE=1`.

An edit typed in the browser:

1. The editor applies the change to the page's Yjs document in the browser.
2. Yjs sync (Hocuspocus) sends the update to the server over `/collab`, which checks `can(user, action, resource)` (planned; the prototype has no accounts) and applies it to the server-side Yjs document. Clients open on the page receive and render the update.
3. The server saves the document state and updates only the changed rows in `blocks` from the Yjs projection, debounced at 1 s and at most 5 s. A failed save stays in memory for the next attempt.

An edit made through the REST API:

1. The client sends a request to a REST endpoint.
2. The server checks `can(user, action, resource)` (planned; the prototype has no accounts), validates the request and turns it into a Yjs update for the page's document.
3. The server applies the update to the page's Yjs document and broadcasts it to open clients.
4. The server waits for the projection save to update the affected `blocks` rows, serialized with debounced saves for the same page.
5. The server sends the API response only after the document state and table are updated. A failed save returns 503 and leaves the change in memory for a later save.

In both paths the Yjs document changes first and the `blocks` table second. Only `saveDocument` writes to `blocks`. Edits to page titles, properties and the page tree go to SQL under rule 3 instead.

## Conventions

- Each workspace package keeps `src/` and `test/` as sibling folders at the package root, as in `packages/core`.
- Relative imports use the `.js` extension, for example `export { newId, parseId } from "./ids.js"`.
- Packages expose a `source` export condition that points at `src/`. Tests and development resolve TypeScript source through this condition, so tests run without a build.
- SQL must work on both Postgres 17 and PGlite. Do not rely on one driver behaving differently from the other.
- Browser code must not use `crypto.randomUUID`. Browsers only offer it on HTTPS and localhost, and the app must work on plain-HTTP LAN addresses. Build UUID v4 values from `crypto.getRandomValues` instead.

## Editor findings

The prototype editor at `/prototype/editor` uses BlockNote core 0.58 through `packages/editor` and the Mantine view in `apps/web`. Its schema is BlockNote's default blocks plus `columnList` and `column` layout blocks written from scratch on the public layout-block API; no `@blocknote/xl-*` package is used.

What works:

- **Stable block ids:** BlockNote generates UUID v4 ids with lib0, including without HTTPS or `crypto.randomUUID`. Copy and paste gives the pasted block a new id and keeps the original id.
- **Columns:** `columnList` (`layoutOnly`, `children: { allow: ["column"], min: 1 }` so a merged single-column row stays valid; `removeBlock` still dissolves a two-column layout when one column is removed) and `column` (`layoutOnly`, `children: { allow: "blocks", exclude: ["columnList"] }`, `placeable: "namedOnly"`, numeric `widthRatio` prop) render side by side at desktop widths and stack below 768 px. The slash menu inserts two or three empty columns and puts the cursor in the first; from inside a column it inserts the new layout after the enclosing column list, and on an empty block with children it inserts after that block so no children are lost. Deleting a column's content and then the column dissolves the layout into normal blocks without losing the other column's text. Moving a block into a column with the side-menu drag handle works.
- **Toggles:** BlockNote's `toggleListItem` and toggleable `heading` work inside columns. Children collapse and expand, and three levels of nested toggles round-trip through Yjs.
- **IME typing:** Korean, Japanese and Chinese composition works in paragraphs and inside columns without duplicated or lost characters, and Enter while composing does not split the block.
- **Undo and redo:** Inserting columns is undoable and redoable through the Yjs undo extension.

Workarounds and limits:

- `withCollaboration` hard-codes an initial paragraph with the placeholder id `initialBlockId`. The prototype installs `CollaborationExtension` directly with the built-in history extension disabled so the first paragraph gets a normal UUID v4 id; this also keeps Yjs undo/redo.
- Columns are a prototype layout, not a full column editor: there is no drag-to-create or drop-beside-another-block-to-create-columns, no column resizing, and no inserting or removing a column through the UI. A single-column `columnList` produced by merged edits stays valid; `removeBlock` dissolves a column list down to one column.
- BlockNote 0.58's published type declarations are not compatible with `exactOptionalPropertyTypes`, so that flag is disabled in the three TypeScript configs that compile editor or BlockNote-consuming code (`packages/editor`, `apps/web` and the tests config); the base config keeps it on.
- The `/prototype/editor` route remains a local `Y.Doc` for editor checks; live editing and persistence are on `/prototype/page/:pageId` (see "Live editing findings"). Comments are not built.

## Live editing findings

The prototype live page at `/prototype/page/:pageId` and the prototype REST routes prove rule 2 for page content: two editors and an HTTP write converge on one Yjs document, and the `blocks` table matches its projection.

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

Limits of the prototype:

- The prototype routes and `/collab` have no accounts or permission checks, only run when `OO_PROTOTYPE=1`, and run as one server process with in-memory open documents.
- WebSocket upgrades are accepted only on `/collab`, only when the `Origin` host matches `Host` (a missing `Origin` is allowed), with a 16 MiB message limit, and are refused with 503 while the server is closing.
- Page content only: titles, properties, the page tree, history, comments and search are not part of this prototype.
- Columns remain the prototype layout described in "Editor findings" above, not a full column editor.
