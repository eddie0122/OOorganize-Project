# Project progress

Append-only log of project progress for OOorganize. This file records what was delivered, the evidence for it, and where work resumes; it is the running history alongside [plan/plan.md](plan.md) and each phase's short plan.

## Append-only convention

- New entries are appended at the end. Earlier entries are never edited or deleted. A correction is a new entry that references the earlier one.
- Every entry records:
  - **Date** (`YYYY-MM-DD`)
  - **Phase**, and **task and subtask** (or task-level milestone)
  - **Status**: `in-progress`, `done`, `blocked`, or `reverted`
  - **Summary** of what changed
  - **Evidence**: commit hash(es), PR number when merged, validation commands and results
- Each approved subtask appends an entry when it is committed; each completed project task records its merge into `main`. Phase 1 work follows the same convention.

Copyable entry template:

```markdown
| Date | Phase | Task / Subtask | Status | Summary | Evidence |
|---|---|---|---|---|---|
| YYYY-MM-DD | 1 | Task N / Subtask N.M | done | <what changed> | <commit hash(es)>, <PR # if merged>, `<validation commands>` -> <results> |
```

## Phase 0 completion (backfilled)

Backfilled on 2026-12-23 from the completed `main` history and baseline validation. Backfill dates below are the date of this log entry, not original per-task completion dates. PRs #1 and #2 are merged into `main`.

| Date | Phase | Task / Subtask | Status | Summary | Evidence |
|---|---|---|---|---|---|
| 2026-12-23 (backfilled) | 0 | Task 1 — Scaffold | done | pnpm workspace, strict TypeScript, Biome, Vitest, root scripts (`lint`, `typecheck`, `test`, `build`), `.gitignore` | `1aedc9f` |
| 2026-12-23 (backfilled) | 0 | Task 2 — Database layer | done | `packages/db`: Drizzle schema for users, workspaces, pages, documents and blocks; migrations; Postgres and PGlite drivers; one test suite that runs on either | `e14b3d5` |
| 2026-12-23 (backfilled) | 0 | Task 3 — Server shell | done | `apps/server`: config from env, health check, error format, serves the web build | `6f64a8b` |
| 2026-12-23 (backfilled) | 0 | Task 4 — Web shell | done | `apps/web`: routing, sidebar and page layout, light and dark themes | `210d107` |
| 2026-12-23 (backfilled) | 0 | Task 5 — Docker | done | Multi-stage image, `compose.yaml` with app and Postgres, volumes, default port 7788 | `c6b64d8` |
| 2026-12-23 (backfilled) | 0 | Task 6 — Prototype: editor | done | BlockNote with UUID block ids, our own columns, toggles with nested content, Korean/Japanese/Chinese typing | `3d0f6ff` |
| 2026-12-23 (backfilled) | 0 | Task 7 — Prototype: editing plus API | done | Two clients and a server-side API write edit the same page at once; the `blocks` table matches afterwards and survives a restart; live-editing repair and lost-edit recovery | `c26ae60`, `d1ce0c6`, `808532b`, `dde2b27`, `8184e53` |
| 2026-12-23 (backfilled) | 0 | Task 8 — Docs | done | `docs/architecture.md` (the six rules and prototype findings), `docs/parity.md`, README | `28fc558` |

Backfill validation evidence on `main`: Node 24.24.0 and pnpm 12.30.1; `pnpm lint`, `pnpm typecheck`, `pnpm test` (21 files, 256 tests) and `pnpm build` all pass. PRs #1 and #2 are merged.

## Current resume point

- Phase 0 is complete on `main`; resume at Phase 1 "Pages and editor", following [plan/phase1.md](phase1.md).
- Next steps: Phase 1 Task 1 (accounts/sessions and `can()`), on a Phase 1 task branch off `main`.
- Prototype live routes and `/collab` remain opt-in via `OO_PROTOTYPE=1` until the production page path replaces them; they are unauthenticated and must not become a production bypass.

## Phase 1

| Date | Phase | Task / Subtask | Status | Summary | Evidence |
|---|---|---|---|---|---|
| 2026-12-23 | 1 | Task 1 / Subtask 1.1 — Accounts, sessions and owner bootstrap | done | Added `password_credentials`, `sessions` and `workspace_memberships` (generated migration 0001), removed the `db` → `core` dependency cycle via `@ooorganize/db/schema`, and implemented the `@ooorganize/core` auth service (scrypt passwords, SHA-256 session tokens, owner bootstrap, member accounts, sign-in, session resolution/revocation) with tests | branch `phase1/task1-accounts-and-permissions` (commit recorded in git history/PR); `pnpm install --frozen-lockfile` pass, `pnpm --filter @ooorganize/db generate` pass (0001 generated; re-run reports no schema changes), `git diff --exit-code -- packages/db/migrations/0000_messy_shaman.sql packages/db/migrations/meta/0000_snapshot.json` exit 0, `pnpm --filter @ooorganize/db build && pnpm --filter @ooorganize/core build` pass, `pnpm vitest run packages/core/test/auth.test.ts packages/db/test/database.test.ts packages/db/test/auth-schema.test.ts` pass (3 files, 26 tests), `pnpm lint && pnpm typecheck && pnpm test && pnpm build` pass (23 files, 272 tests) |
| 2026-12-23 | 1 | Task 1 / Subtask 1.2 — `can()` permissions and types | done | Added the pure synchronous deny-by-default `can(user, action, resource)` in `packages/core`, Phase 1 `Action`/`Resource`/`AuthUser`/`WorkspaceRole` types and `isWorkspaceRole`, exported them from `@ooorganize/core`, and added exhaustive owner/member/anonymous/cross-workspace/malformed-input unit tests | branch `phase1/task1-accounts-and-permissions` (commit recorded in git history/PR); `pnpm vitest run packages/core/test/permissions.test.ts` pass (1 file, 22 tests), `pnpm --filter @ooorganize/core build` pass, `pnpm lint && pnpm typecheck && pnpm test && pnpm build` pass (24 files, 294 tests) |
| 2026-12-23 | 1 | Task 1 / Subtask 1.3 — Authenticated auth routes and session cookies | done | Added internal `/api/auth/` status, me, setup, sign-in, sign-out and owner-created member accounts routes with manual `oo_session` cookie parsing/builders, `request.auth` session resolution hook, reusable `requireAuth`/`requireCan` gates delegating to core `can()`, same-origin guard for state-changing methods, safe error mapping/serializers, additive server exports, and route/cookie/origin/permission/error tests | branch `phase1/task1-accounts-and-permissions` (commit recorded in git history/PR); `pnpm vitest run apps/server/test/auth.test.ts` pass (1 file, 21 tests), `pnpm --filter @ooorganize/server build` pass, `pnpm lint && pnpm typecheck && pnpm test && pnpm build` pass (25 files, 315 tests) |
| 2026-12-23 | 1 | Task 1 / Subtask 1.4 — Web auth flow and member accounts | done | Added the typed same-origin `/api/auth/*` web client, `AuthProvider` state machine with retry/abort handling, guarded production routes plus public-only `/setup` and `/sign-in` pages, first-run owner setup and sign-in forms, top-bar user/workspace display with sign-out, sidebar workspace name, and the owner-only member-account section; kept `/prototype/*` lazy and outside the auth guard; added URL-routing fetch stubs and auth UI/client tests and updated shell tests for async auth resolution | branch `phase1/task1-accounts-and-permissions` (commit recorded in git history/PR); `pnpm vitest run apps/web/test/auth.test.tsx` pass (1 file, 31 tests), `pnpm vitest run apps/web/test/routing.test.tsx apps/web/test/sidebar.test.tsx apps/web/test/health.test.tsx apps/web/test/theme.test.tsx` pass (4 files, 51 tests), `pnpm --filter @ooorganize/web build` pass, `pnpm lint && pnpm typecheck && pnpm test && pnpm build` pass (26 files, 346 tests) |
| 2026-12-23 | 1 | Task 2 / Subtask 2.1 — Page domain services and initial page content | done | Added `createInitialPageContent()` to `@ooorganize/editor` (initial Yjs state plus matching paragraph projection) and moved the dependency to `core` → `editor` with no cycle; added `@ooorganize/core` base-62 ASCII-order `fractionalIndexBetween`, typed page errors, title/JSON validation helpers, and `createPage`/`getPageTree`/`readPage`/`updatePage`/`movePage` services with `can()` on every operation, fractional ordering, nested orphan/cycle-safe tree queries, LWW metadata updates, initial document/projection inserts, and unit/integration tests | branch `phase1/task2-page-tree` (commit recorded in git history/PR); `pnpm install` pass (workspace link `@ooorganize/core` → `@ooorganize/editor`, `pnpm-lock.yaml` updated), `pnpm vitest run packages/editor/test/initialContent.test.ts packages/editor/test/editor.test.ts packages/core/test/fractionalIndex.test.ts packages/core/test/pages.test.ts` pass (4 files, 50 tests), `pnpm --filter @ooorganize/editor build && pnpm --filter @ooorganize/core build` pass, `pnpm lint && pnpm typecheck && pnpm test && pnpm build` pass (29 files, 391 tests) |
| 2026-12-23 | 1 | Task 2 / Subtask 2.2 — Authenticated internal page/tree routes | done | Added authenticated internal `/api/pages` routes (tree, read, create, patch, move) using `requireAuth`, zod strict body validation with fixed safe errors, `sameOriginGuard` on state-changing methods, core page services with `auth.actor` so `can()` stays the only permission path, safe typed core page error mapping, and additive `registerPageRoutes` server export; added route tests for exact response/DB/document/block shapes, nesting/ordering/bounds, metadata LWW/validation, move/cycle/root/children, anonymous/member/owner/trashed/cross-workspace permissions, same-origin denial/allowance, invalid JSON/body errors, prototype/health/web/auth regressions and response secrecy | branch `phase1/task2-page-tree` (commit recorded in git history/PR); `pnpm vitest run apps/server/test/pages.test.ts` pass (1 file, 14 tests), `pnpm --filter @ooorganize/server build` pass, `pnpm lint && pnpm typecheck && pnpm test && pnpm build` pass (30 files, 405 tests) |
| 2026-12-23 | 1 | Task 2 / Subtask 2.3 — Authenticated metadata event channel | done | Added the in-memory `MetadataBroadcaster` (per-workspace subscriber groups, `can()`-scoped subscribe and publish checks, isolated throwing subscribers, idempotent close) and authenticated `GET /api/events` SSE route (`requireAuth`/`requireCan` before hijack, SSE headers, `ready` frame, 25s unref heartbeat, client-disconnect and forced-close cleanup); page create/update/move routes now publish sanitized `PageSummary` events after success; wired one decorated broadcaster per app and closed it in `preClose`; added additive server exports and unit plus real-server SSE/HTTP tests | branch `phase1/task2-page-tree` (commit recorded in git history/PR); `pnpm vitest run apps/server/test/events.test.ts` pass (1 file, 13 tests), `pnpm --filter @ooorganize/server build` pass, `pnpm vitest run apps/server/test/pages.test.ts` pass (1 file, 14 tests), `pnpm lint && pnpm typecheck && pnpm test && pnpm build` pass (31 files, 418 tests) |
