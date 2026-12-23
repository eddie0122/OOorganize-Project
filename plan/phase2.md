# Phase 2: Databases

## Goal

Make OOorganize usable for structured projects, with all property types, relations, rollups, formulas, filters, sorts, groups, templates and linked views, as defined by [plan/plan.md](plan.md) Phase 2: "All property types, relations, rollups, formulas, filters, sorts, groups, templates, linked views. Table, board, list, gallery, calendar and timeline first; then chart, form, feed, map and dashboard"; finished when "A project tracker with related databases works, and 10,000 rows stay responsive".

## Scope

### In scope

- Every Phase 2 row of [docs/parity.md](../docs/parity.md):
  - Database properties: Title, Text, Number, Select, Multi-select, Status, Date, Person, Files, Checkbox, URL, Email, Phone, Formula, Relation, Rollup, Created time, Created by, Last edited time, Last edited by, Unique ID and Place.
  - Database views: Table, Board, List, Gallery, Calendar, Timeline, Chart, Form, Feed, Map and Dashboard.
  - Database features: Filters with nested groups, Sorts, Grouping and sub-groups, Calculations, Templates and repeating templates, Linked views, Multiple data sources, Sub-items, Dependencies, Page layouts, Inline and full-page databases and CSV import.
  - Phase 2 rows elsewhere in [docs/parity.md](../docs/parity.md): page/database Templates and the Child database block.
- Database, data source, property, row page, view and query architecture in `packages/db` and `packages/core` (including `packages/formula`), authenticated internal `/api/...` routes and SSE metadata broadcast.
- Web database views, editing UI and Playwright coverage.
- 10,000-row performance, caching of computed values and Phase 2 closeout documentation.

### Out of scope

- Changing Phase 1 behavior beyond necessary integration fixes that keep Phase 1 working.
- Phases 3–9, including sharing levels, public pages, database row permissions, comments, notifications and history (Phase 3); `/v1` REST, tokens, OAuth, webhooks, import/export and version adapters (Phase 4); MCP (Phase 5); Workers (Phase 6); custom blocks (Phase 7); desktop (Phase 8); AI, buttons, verification, automations and the rest of Phase 9.
- Phase 9 parity rows even when listed near database features (Button, Verification, Automations).
- All `excluded` rows of [docs/parity.md](../docs/parity.md).

## Dependencies

Phase 0 and Phase 1 are complete on `main`, including existing `packages/core`, `packages/db`, `packages/editor`, `apps/server` and `apps/web`. `pages.parent_type` already permits `'data_source'`, and the existing SQL page tree, `can()` permission path, authenticated internal `/api/...` routes, `/api/events` SSE broadcaster and file storage are the integration points. No database, data source, property, view or row-value tables exist yet; Phase 2 adds them through generated migrations. `packages/formula` is planned in [plan/plan.md](plan.md) and Phase 2 formulas justify creating it.

## Architecture constraints

Phase 2 explicitly honors all six rules in [docs/architecture.md](../docs/architecture.md):

1. **Notion-shaped object model.** Add Notion-shaped `database`, `data_source`, `property`, row `page` (under a data source), `view` and relation/row-value objects with UUID ids and generated Drizzle migrations; do not invent a separate internal model. A database contains one or more data sources, and a row is a page whose `parent_type` is `data_source`.
2. **One Yjs document per page.** Content of row pages stays one Yjs document per page with `blocks` derived only through the existing projection/`saveDocument` path; never write to `blocks` directly. Database metadata, properties, rows, views, ordering and query results live in SQL, never in Yjs.
3. **Metadata in SQL with broadcast.** Database metadata, properties, rows, views and ordering stay in SQL with last-write-wins updates, broadcast only after successful writes through the existing authenticated `/api/events` SSE channel, scoped and re-checked by `can()`. Single-process, non-durable delivery stays documented.
4. **One permission path.** Every database, data source, property, row, view, file and query action goes through `can(user, action, resource)` in `packages/core` in domain services, routes, SSE filtering and UI; no parallel permission checks. Permission tests cover owner/member/unauthenticated/non-member/cross-workspace/trashed cases for every new surface.
5. **One canonical API shape.** Implement one canonical internal `/api/...` shape aligned with `2026-12-01` objects, with strict validation and fixed safe errors. No `/v1`, version adapters, tokens or OAuth in Phase 2.
6. **Untrusted code and content.** No plugin/Worker/custom-block execution in Phase 2. Treat cell content, CSV, formulas, URLs, files and map/embed inputs as untrusted: safe URL schemes, no `eval`, sanitized filenames/types, escaping, bounded parsing/evaluation and no untrusted script or content served from the app origin.

## Task/subtask breakdown

Each project task gets its own branch off `main`. Each subtask is implementable, reviewable and committed independently and leaves the project working. Each subtask's own plan declares its exact `files:`.

### Task 8 — Database schema, core model and permissions

Depends on Phase 1.

- **8.1** Drizzle schema/migrations for databases, data sources, property definitions (all types/config), row pages/values/ordering, relations storage and views with Postgres/PGlite-compatible SQL and indexes.
- **8.2** Core types/validation and `can()` actions for database/data source/property/row/view/file/query read/write, deny-by-default and typed errors.
- **8.3** Domain CRUD services with `can()` on every read/write, fractional ordering and transactions using typed errors instead of catching unique-constraint violations inside Postgres transactions.
- **8.4** Authenticated internal `/api/...` database/row/view routes with strict validation, same-origin guard on state changes and SSE broadcast of database metadata/row/view events.
- **8.5** Core/server/web-client tests for CRUD, permissions, errors and SSE.

### Task 9 — Property types

Depends on Task 8.

- **9.1** Value schema/validation/normalization for Title, Text, Number, Select, Multi-select, Status, Date, Person, Files, Checkbox, URL, Email, Phone, Unique ID and Place, with safe URL schemes, UTC date handling and file references through existing `files` permissions.
- **9.2** Computed properties Created time, Created by, Last edited time, Last edited by and Unique ID sequencing.
- **9.3** Option/config management for select/status and property config API.
- **9.4** Property type tests covering valid/invalid/normalization, permissions, Postgres/PGlite and computed updates on row writes.

### Task 10 — Relations, rollups and formulas

Depends on Tasks 8 and 9.

- **10.1** Relation config for single/dual, self-relations and related data sources with backlinks, referential cleanup and permission scoping.
- **10.2** Rollup aggregations over related rows (count/sum/average/min/max/show original and computed targets) with cache/recompute hooks and bounded work.
- **10.3** `packages/formula` safe parser/evaluator: no `eval`, deterministic, bounded input/time/size, property references, documented functions, dependency graph and cycle detection, cached computed values.
- **10.4** Service/API integration and recomputation on row/property/relation changes, plus tests including permission scoping and bounded-cost checks.

### Task 11 — Query engine, filters, sorts, groups, calculations, templates and linked views

Depends on Tasks 8–10.

- **11.1** Server-side query engine with nested filter groups, sorts, grouping/sub-groups, cursor/offset pagination, bounded payloads, index-backed queries and both Postgres 17 and PGlite drivers.
- **11.2** Calculations (column/group), templates and repeating templates, linked views, multiple data sources and page/database template creation.
- **11.3** Sub-items, dependencies, page layouts for row pages, inline/full-page database creation APIs and CSV import (bounded size, validation, safe mapping, no HTML/formula injection).
- **11.4** Authenticated `/api/...` query/view/template/import routes and server tests for permissions, validation, pagination bounds and Postgres/PGlite behavior.

### Task 12 — Table view and database UI

Depends on Tasks 8–11.

- **12.1** Inline child database blocks and full-page database pages in the editor/web app using the existing page/editor integration without bypassing Yjs rules for row page content.
- **12.2** Table grid with property editing for all Phase 2 types, cell editing, add/open/close/delete rows, row pages and drag reorder.
- **12.3** Views UI (tabs/selector, create/configure/delete views, linked-view creation) and filter/sort/group/calculation controls backed by the server query endpoints.
- **12.4** Web tests and Playwright e2e for table flows, permissions and error/empty/loading states.

### Task 13 — Board, list and gallery views

Depends on Tasks 11 and 12.

- **13.1** Board view grouping by select/status with cards, group config and card move through authorized APIs.
- **13.2** List view.
- **13.3** Gallery view with cards/covers/preview properties.
- **13.4** Shared view/query behavior, web tests and Playwright e2e.

### Task 14 — Calendar and timeline views

Depends on Tasks 11 and 12.

- **14.1** Calendar view over a date property with month/week navigation and create/move date actions.
- **14.2** Timeline view with start/end date bars, zoom/scroll and dependency display if assigned in Task 11.
- **14.3** Shared query behavior, web tests and Playwright e2e.

### Task 15 — Chart, form, feed, map and dashboard views

Depends on Tasks 11–14.

- **15.1** Chart view using lightweight in-repo rendering; any heavy dependency is justified in the subtask plan.
- **15.2** Form view with configured fields and authenticated submission into a database; public form links remain Phase 3 sharing work unless explicitly resolved.
- **15.3** Feed view and map view over Place properties with safe tile configuration or a documented graceful placeholder and no untrusted scripts.
- **15.4** Dashboard view of linked views with shared query permissions.
- **15.5** Tests and Playwright e2e, with honest partial notes where a view has limits.

### Task 16 — 10,000-row performance and Phase 2 closeout

Depends on Tasks 8–15.

- **16.1** 10,000-row seed/benchmark with related databases, indexes and query-plan checks on Postgres 17 and PGlite, including cached computed values.
- **16.2** Bounded server-side pagination/filter/sort/group verification and responsive UI measurements.
- **16.3** Verify the full project-tracker with related databases flow, update [docs/parity.md](../docs/parity.md) only for rows actually delivered (each row updated in the commit that delivered it, remaining gaps honestly marked `partial` with notes), update [docs/architecture.md](../docs/architecture.md) and `README.md`, and append closeout entries to [plan/progress.md](progress.md).
- **16.4** Final verification: full Playwright suite, Postgres 17 and PGlite test runs, Docker Compose run and root validation.

## Dependencies and ordering

| Task | Depends on | Branch |
|---|---|---|
| 8. Database schema, core model and permissions | Phase 1 (`main`) | `phase2/task8-schema-core-permissions` (off `main`) |
| 9. Property types | Task 8 | `phase2/task9-property-types` (off `main`) |
| 10. Relations, rollups and formulas | Tasks 8, 9 | `phase2/task10-relations-rollups-formulas` (off `main`) |
| 11. Query engine, filters, sorts, groups, calculations, templates and linked views | Tasks 8–10 | `phase2/task11-query-and-features` (off `main`) |
| 12. Table view and database UI | Tasks 8–11 | `phase2/task12-table-view` (off `main`) |
| 13. Board, list and gallery views | Tasks 11, 12 | `phase2/task13-board-list-gallery` (off `main`) |
| 14. Calendar and timeline views | Tasks 11, 12 | `phase2/task14-calendar-timeline` (off `main`) |
| 15. Chart, form, feed, map and dashboard views | Tasks 11–14 | `phase2/task15-more-views` (off `main`) |
| 16. 10,000-row performance and Phase 2 closeout | Tasks 8–15 | `phase2/task16-performance-closeout` (off `main`) |

Tasks can be parallelized only where dependencies allow and machine limits permit (at most two in parallel per [plan/plan.md](plan.md)). Each project task has one branch off `main`, with its subtasks committed independently; when a task completes, merge its PR to `main`, sync `main`, and delete the branch. Log each committed subtask and merge in [plan/progress.md](progress.md) using the append-only convention.

## Feature coverage

Every Phase 2 row of [docs/parity.md](../docs/parity.md) is mapped below. Phase 9 rows (Button, Verification, Automations), other later-phase rows and excluded rows are not Phase 2 work.

Feature | Task | Notes
---|---|---
Title | Task 9.1 | Primary title property for every row; stored on the row page.
Text | Task 9.1 | Plain text property value.
Number | Task 9.1 | Numeric property value with validation.
Select | Tasks 9.1, 9.3 | Single option from configurable options.
Multi-select | Tasks 9.1, 9.3 | Multiple options from configurable options.
Status | Tasks 9.1, 9.3 | Ordered status groups and options.
Date | Task 9.1 | Date/datetime with UTC handling and safe formatting.
Person | Task 9.1 | Workspace member reference scoped by permissions.
Files | Task 9.1 | File references through existing `files` permissions and safe URLs.
Checkbox | Task 9.1 | Boolean property value.
URL | Task 9.1 | Validated safe URL value.
Email | Task 9.1 | Validated email string.
Phone | Task 9.1 | Validated phone string.
Formula | Tasks 10.3, 10.4 | Safe `packages/formula` expression referencing properties.
Relation | Task 10.1 | Single/dual, self and cross-data-source relations with backlinks.
Rollup | Task 10.2 | Aggregations over related rows with cached values.
Created time | Task 9.2 | Computed creation timestamp.
Created by | Task 9.2 | Computed creator reference.
Last edited time | Task 9.2 | Computed last-edited timestamp.
Last edited by | Task 9.2 | Computed last editor reference.
Unique ID | Tasks 9.1, 9.2 | Sequenced unique identifier per data source.
Place | Task 9.1 | Place value with safe input; used by the map view.
Table | Task 12.2 | Primary grid view with editing, ordering and row pages.
Board | Task 13.1 | Grouped cards by select/status.
List | Task 13.2 | Compact row list.
Gallery | Task 13.3 | Card gallery with covers and preview properties.
Calendar | Task 14.1 | Date-property calendar with navigation and date actions.
Timeline | Task 14.2 | Start/end date bars with zoom and optional dependencies.
Chart | Task 15.1 | Lightweight in-repo chart rendering.
Form | Task 15.2 | Configured authenticated form submission; public links remain Phase 3.
Feed | Task 15.3 | Feed view over row pages.
Map | Task 15.3 | Map view over Place properties with safe rendering or documented placeholder.
Dashboard | Task 15.4 | Linked-view dashboard honoring query permissions.
Filters with nested groups | Task 11.1 | Nested group query filters and API controls.
Sorts | Task 11.1 | Multi-property server-side sorting.
Grouping and sub-groups | Task 11.1 | Grouped queries with optional sub-groups.
Calculations | Task 11.2 | Column and group calculations.
Templates and repeating templates | Task 11.2 | Database row templates and repeating templates.
Linked views | Task 11.2 | Views bound to one or more data sources.
Multiple data sources | Tasks 10.1, 11.2 | One database with several data sources and relations between them.
Sub-items | Task 11.3 | Parent/child rows and sub-item views.
Dependencies | Task 11.3 | Row dependencies with validation and display support.
Page layouts | Task 11.3 | Configurable row page layouts.
Inline and full-page databases | Task 12.1 | Inline database blocks and full-page database pages.
CSV import | Task 11.3 | Bounded, validated CSV import with safe mapping.
Templates | Task 11.2 | Page/database template creation and reuse (report honestly if partial).
Child database | Task 12.1 | Child database block on a page.

## Validation

- Every task: `pnpm lint && pnpm typecheck && pnpm test && pnpm build`, plus task-specific unit/integration tests.
- Permission tests for every new route, service, SSE filter and UI entry point (owner/member/unauthenticated/non-member/cross-workspace/trashed).
- Database tests on both PGlite and Postgres 17 for every new schema/query surface.
- Playwright/browser checks where user flows change.
- Task 16 includes the 10,000-row benchmark/test for the project tracker with related databases and cached computed values.
- Phase end: full validation command last: `pnpm lint && pnpm typecheck && pnpm test && pnpm build`, plus full Playwright suite, Postgres 17/PGlite runs and Docker Compose check.

## Done when

- A project tracker with related databases works end to end: databases/data sources, every Phase 2 property type, relations, rollups, formulas, views, filters, sorts, groups, calculations, templates, linked views and CSV import.
- 10,000 rows stay responsive with bounded server-side pagination/filter/sort/group and bounded payloads; computed values are cached; query plans and indexes are checked.
- Every Phase 2 row in [docs/parity.md](../docs/parity.md) is `done` or honestly `partial` with notes updated in the commit that delivered it; docs, README and progress are updated.
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build`, database tests on PGlite and Postgres 17, Playwright checks and Docker Compose pass.
- Matches [plan/plan.md](plan.md) Phase 2: "A project tracker with related databases works, and 10,000 rows stay responsive."

## Explicit boundaries

- No Phase 1 regressions or rewrites beyond necessary integration that keeps Phase 1 working.
- No Phase 3+ features: sharing, public form links, comments, mentions of people, teamspaces, page history, notifications or invites.
- No Phase 4 `/v1` REST, tokens, OAuth, adapters, webhooks, import/export or API contracts.
- No Phases 5–9: MCP, Workers, custom blocks, desktop, AI, automations, buttons, verification or other Phase 9 items.
- No `excluded` rows of [docs/parity.md](../docs/parity.md).
- No prototype bypass: production routes stay authenticated and `OO_PROTOTYPE` routes cannot bypass production checks.
- No plugin execution or untrusted scripts; treat all cell content, CSV, formulas, URLs, files and map/embed inputs as untrusted.
