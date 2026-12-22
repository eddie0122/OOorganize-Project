# Phase 1: Pages and editor

## Goal

Make OOorganize usable for daily notes, with two authenticated browsers editing one page, as defined by [plan/plan.md](plan.md) Phase 1: "Accounts, sidebar tree, main block types, columns, slash menu, drag and drop, uploads, trash, search, live co-editing"; finished when "You can use it for daily notes, with two browsers editing one page".

## Scope

### In scope

- Accounts and sessions.
- Shared `can()` permission check.
- SQL page tree, titles and properties with broadcast.
- Production page editor and authenticated live co-editing.
- Main block types, columns, slash menu, drag handles, formatting and IME.
- Local-disk uploads/files.
- Trash and restore.
- Search.
- Phase 1 page/editor options and navigation polish from [docs/parity.md](../docs/parity.md).

### Out of scope

- Phase 2 databases and views.
- Phase 3 team sharing, comments, history and notifications.
- Phase 4 `/v1` REST, tokens, OAuth, import and export.
- Phases 5–9.
- All `excluded` rows of `docs/parity.md`.

## Dependencies

Phase 0 complete, including existing `packages/core`, `packages/db`, `packages/editor`, `apps/server` and `apps/web`, and the BlockNote core 0.58 prototype findings in [docs/architecture.md](../docs/architecture.md). No new top-level package is required unless a task plan justifies one.

## Architecture constraints

Phase 1 explicitly honors all six rules in `docs/architecture.md`:

1. **Notion-shaped object model.** Keep the `page`, `block`, and later database/data source/view objects with UUID ids. Extend the existing `packages/db` schema via migrations for accounts, workspace membership, files and other Phase 1 needs instead of inventing a separate internal model.
2. **One Yjs document per page.** Page content stays in one Yjs document per page; `blocks` is derived only through the existing projection/`saveDocument` path. API and server writes go through Yjs and the table is updated before responding. Reuse the existing repair/recovery and serialized-save behavior; no direct writes to `blocks`.
3. **Metadata in SQL with broadcast.** Page properties, titles and the page tree stay in SQL, last write wins, and are broadcast to open clients through an authenticated server channel separate from page Y.Doc content; never store them only in Yjs.
4. **One permission path.** Every page/file/read/write goes through `can(user, action, resource)` in `packages/core` from the first page feature. UI, internal API, collab handshake/updates and domain services share it; no parallel permission checks. Permission tests cover owner/member/unauthenticated/non-member cases for every new surface.
5. **One canonical API shape.** Implement one canonical internal shape, aligned with the canonical API version `2026-12-01` objects, without version branching or per-version payload shaping. Phase 1 adds authenticated internal `/api/...` routes only, not `/v1`, tokens, adapters or public API packages.
6. **Untrusted code and content.** No plugin/Worker/custom-block execution in Phase 1. Do not create paths that would run plugin code in the server or serve untrusted content from the app origin; treat uploads and rendered user content as untrusted (safe filenames, content types, headers, escaping) and keep future sandbox boundaries possible.

## Task/subtask breakdown

Each project task gets its own branch off `main`. Each subtask is implementable, reviewable and committed independently and leaves the project working. Each subtask's own plan declares its exact `files:`.

### Task 1 — Accounts, sessions and `can()`

Depends on Phase 0.

- **1.1** Schema/migrations and auth service for users, password credentials/sessions and minimal workspace membership (first-run owner bootstrap; owner-created local accounts; no invites/email in Phase 1), using Postgres/PGlite-compatible SQL.
- **1.2** `can(user, action, resource)` in `packages/core` with action/resource types, deny-by-default for anonymous, owner/member rules for the single workspace, and unit tests.
- **1.3** Authenticated session routes (sign-in/out/setup) with safe cookies/origin checks and error format.
- **1.4** Web sign-in/first-run/route-guard UI and server-side enforcement of all new APIs, keeping `OO_PROTOTYPE` routes opt-in and unable to bypass production checks.

### Task 2 — Page tree, domain services and sidebar

Depends on Task 1.

- **2.1** Page/workspace domain services in `packages/core` with `can()` on every read/write: create page (including initial Yjs document through the existing document/projection path), read, rename, move/reorder using existing fractional `position`, nested tree queries, last-write-wins SQL and metadata save.
- **2.2** Authenticated internal `/api/...` page/tree routes with validation and standard errors, no `/v1`.
- **2.3** Authenticated metadata broadcast so open sidebars/pages receive title/property/tree changes, scoped by `can()`.
- **2.4** Sidebar tree UI with nested expand/collapse, create, navigation and drag-and-drop reorder/nesting, updating through the API/broadcast.

### Task 3 — Production page editor and authenticated live co-editing

Depends on Tasks 1 and 2.

- **3.1** Production page route and shell for `/p/:pageId` with SQL title/properties editing under `can()`, loading authenticated workspace/session state (production routes never use unauthenticated prototype paths).
- **3.2** Authenticated `/collab` Hocuspocus flow that runs the session and `can()` checks on connect and before applying updates, reuses `PageDocuments`/`saveDocument`/projection/repair/recovery, and keeps the existing sync/order/origin safeguards.
- **3.3** Production editor integration for main block types (paragraph, headings 1–4, lists, to-do, toggle and toggle heading, quote, callout, divider, code, equations, columns), slash menu, drag handles, nesting and column behavior from `packages/editor`.
- **3.4** Editing parity controls and verification: formatting toolbar, colors, links, multi-block selection, turn into, Markdown shortcuts, undo/redo, paste from Markdown/HTML, mentions groundwork if assigned to Task 6, and Korean/Japanese/Chinese IME checks.
- **3.5** Two-browser live-editing tests with accounts and permission checks, including persistence/projection after restart.

### Task 4 — Files and uploads

Depends on Task 1; editor integration depends on Task 3.

- **4.1** File metadata/storage service on local disk under the configured data directory, with size/type limits, safe names and Postgres/PGlite-compatible metadata, behind `can()`; optional S3 remains an interface seam, not Phase 1 work.
- **4.2** Authenticated upload/download/serve routes with `can()` on read/write, safe content headers, no public unauthenticated URLs and no inline script execution.
- **4.3** Editor upload UI and media/file blocks (image, video, audio, file, PDF, plus page icon/cover upload where used) writing block changes through Yjs/projection.

### Task 5 — Trash and search

Depends on Tasks 2 and 3.

- **5.1** Trash domain/API with `can()` for move-to-trash, restore and permanent delete, using existing `in_trash`/`trashed_at`, defined subpage/document handling, broadcast updates and open-page handling.
- **5.2** Search domain/API across SQL titles/properties and the derived `blocks` projection, scoped by workspace and filtered by `can()`, with bounded results and PGlite/Postgres-compatible SQL.
- **5.3** Trash browser UI and search UI with keyboard navigation and restore/delete actions.

### Task 6 — Page options and daily-notes polish

Depends on Tasks 2, 3 and 4.

- **6.1** Page options parity: icon, cover, full width, small text, font options, duplicate, move to, favorites, recent pages, breadcrumbs and related SQL property updates with broadcast.
- **6.2** Remaining Phase 1 navigation/editor parity: quick open, keyboard shortcuts, page/date mentions, link-to-page, child page, breadcrumb block, table of contents, simple table, bookmark/embed, and verification of the daily-notes flow.
- **6.3** End-to-end polish tests for the daily-notes workflow.

### Task 7 — Phase 1 docs, parity audit and closeout

Depends on Tasks 1–6.

- **7.1** Update `docs/architecture.md` with production auth/collab/uploads decisions and prototype status, update `README.md` for accounts/run flow, and audit `docs/parity.md` so every Phase 1 row has the correct status updated in the commit that delivered it (record remaining gaps honestly).
- **7.2** Final end-to-end verification: fresh-install daily notes in two browsers editing one page, unauthorized access denial, Docker Compose run, Postgres and PGlite test runs, Playwright tests, and full root validation; append the closeout entry to `plan/progress.md`.

## Dependencies and ordering

| Task | Depends on | Branch |
|---|---|---|
| 1. Accounts, sessions and `can()` | Phase 0 (`main`) | `phase1/task1-accounts-and-permissions` (off `main`) |
| 2. Page tree, domain services and sidebar | Task 1 | `phase1/task2-page-tree` (off `main`) |
| 3. Production page editor and authenticated live co-editing | Tasks 1, 2 | `phase1/task3-editor-and-collab` (off `main`) |
| 4. Files and uploads | Task 1 (editor integration: Task 3) | `phase1/task4-files` (off `main`) |
| 5. Trash and search | Tasks 2, 3 | `phase1/task5-trash-and-search` (off `main`) |
| 6. Page options and daily-notes polish | Tasks 2, 3, 4 | `phase1/task6-page-options` (off `main`) |
| 7. Phase 1 docs, parity audit and closeout | Tasks 1–6 | `phase1/task7-closeout` (off `main`) |

Tasks can be parallelized only where dependencies allow and machine limits permit (at most two in parallel per `plan/plan.md`). Each project task has one branch off `main`, with its subtasks committed independently; when a task completes, merge its PR to `main`, sync `main`, and delete the branch. Log each committed subtask and merge in `plan/progress.md` using the append-only convention.

## Validation

- Every task: `pnpm lint && pnpm typecheck && pnpm test && pnpm build`, plus task-specific unit/integration tests (permissions for every new entry point, both database drivers) and Playwright/browser checks where user flows change.
- Phase end: Phase 1 verification from `plan/plan.md` plus the daily-notes/two-browser scenario and Docker Compose check; full suite command last: `pnpm lint && pnpm typecheck && pnpm test && pnpm build`.

## Done when

- Fresh install allows first-run account setup and sign-in; unauthorized requests and collab connections are denied; `can()` is the single permission path and tested.
- A user can create, nest, rename, move (sidebar drag and drop), favorite and open pages; titles/tree/properties update in SQL and broadcast to open clients.
- Production editor supports Phase 1 block types/columns/slash menu/drag handles/formatting/IME and uploads media/files; page content persists via Yjs and the derived `blocks` table matches after restart.
- Two authenticated browsers edit one page live with cursors; permission checks cover both content and metadata.
- Trash/restore, search, page options, quick open/recent/breadcrumbs and shortcuts work; daily notes can be written and found.
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build`, database tests on PGlite and Postgres 17, and Playwright checks pass; Docker Compose serves the authenticated app; docs/parity/README/progress are updated.
- Matches `plan/plan.md`: "You can use it for daily notes, with two browsers editing one page."

## Explicit boundaries

- No REST `/v1`, tokens, OAuth, import/export or API adapters (Phase 4).
- No databases/views (Phase 2).
- No invites/groups/teamspaces/sharing/comments/history/notifications (Phase 3).
- No MCP/Workers/custom blocks/desktop/AI (Phases 5–9).
- No excluded features.
- Prototype routes remain opt-in via `OO_PROTOTYPE=1`; unauthenticated prototype code must not become a production bypass.
