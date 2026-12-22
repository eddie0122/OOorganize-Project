# Notion parity

This file defines what "works like Notion" means for OOorganize. Each row is one feature with a status of `done`, `partial`, `planned` or `excluded` and the phase that delivers it. Update this file in the same commit that changes a feature's status.

## Pages

| Feature | Status | Phase | Notes |
|---|---|---|---|
| Nested pages | done | 1 | Nested page create/move/tree APIs and sidebar subpages; e2e dailyNotes creates parent and subpage |
| Sidebar tree with drag and drop | done | 1 | Expandable tree with root/subpage creation and drag reorder/nest/outdent plus cycle guards; tree/sidebar tests and e2e navigation |
| Favorites | done | 1 | Per-user `page_favorites` schema/API; favorite toggle and sidebar Favorites section; favorites tests and e2e |
| Page icon | partial | 1 | Emoji-only canonical icon set/remove in Page options and rendered in sidebar/page; no file or other icon types |
| Page cover | partial | 1 | Image upload cover through `/api/files` with safe same-origin render/remove; image upload only |
| Full width | done | 1 | `fullWidth` page property toggled in Page options and applied to layout; page options tests |
| Small text | done | 1 | `smallText` page property toggled in Page options and applied to layout; page options tests |
| Font options | done | 1 | Default/serif/mono font stored in page properties and applied; page options tests |
| Duplicate | partial | 1 | Core `duplicatePage` and authenticated `POST /api/pages/:pageId/duplicate` copy metadata and Yjs content with fresh block ids; no web UI action found |
| Move to | done | 1 | Accessible Move to dialog lists active tree destinations excluding self/descendants and calls `movePage` with cycle guards; page tests |
| Trash and restore | partial | 1 | Core/API trash, restore and owner-only permanent delete with descendant/ancestor batch semantics, SSE updates, Trash restore UI and confirmed owner delete; no active-page Trash control in UI yet (e2e uses the authenticated trash endpoint) |
| Search | done | 1 | Authenticated `/api/search` over titles, properties and block plain text with escaped ILIKE, active-only filtering, bounded results/snippets; search dialog with keyboard navigation; core/server/web tests and e2e |
| Quick open | done | 1 | Ctrl/Cmd+K and Ctrl/Cmd+P open the authenticated search dialog (no separate quick-open palette); shortcut tests and e2e |
| Recent pages | partial | 1 | Sidebar Recent shows at most 5 pages from locally stored ids (`oo.recent`, stores up to 10) in the browser only; not account-synced |
| Breadcrumbs | done | 1 | Clickable ancestor breadcrumbs from the active tree plus current page label; breadcrumb tests and e2e |
| Keyboard shortcuts | partial | 1 | Ctrl/Cmd+K/P search, Ctrl/Cmd+Shift+N new root page, Ctrl/Cmd+\\ sidebar toggle, editor undo/redo and Turn into; no full Notion shortcut set or help |
| Light and dark theme | done | 1 | Light/dark/system theme control stored in browser `localStorage` (`oo.theme`); local preference, not account-synced |
| Page lock | planned | 3 | |
| Page history | planned | 3 | |
| Templates | planned | 2 | |
| Export to Markdown | planned | 4 | |
| Export to HTML | planned | 4 | |
| Export to CSV | planned | 4 | |
| Print or PDF export | planned | 9 | |
| Page analytics | planned | 9 | |
| Wikis | planned | 9 | |
| Verified pages | planned | 9 | |

## Blocks

| Feature | Status | Phase | Notes |
|---|---|---|---|
| Paragraph | done | 1 | BlockNote default paragraph with slash/Markdown editing; shared editor/Yjs tests and e2e |
| Headings 1–4 | done | 1 | BlockNote default headings plus custom Heading 4 slash entry; editor tests and e2e |
| Bulleted list | done | 1 | BlockNote default bullet list; slash, Markdown and turn-into tests plus e2e |
| Numbered list | done | 1 | BlockNote default numbered list; slash, Markdown and turn-into tests |
| To-do list | done | 1 | BlockNote default check list; slash, Markdown and turn-into tests plus e2e |
| Toggle | done | 1 | BlockNote default toggle list with nested collapse/expand; editor/e2e coverage |
| Toggle headings | done | 1 | BlockNote toggleable headings via default Toggle Heading slash entries; slash menu test |
| Quote | done | 1 | BlockNote default quote; slash, Markdown, turn-into and e2e coverage |
| Callout | done | 1 | Custom callout block with safe icon/content and slash aliases; editor tests and e2e |
| Divider | done | 1 | BlockNote default divider; slash insertion test |
| Code with syntax highlighting | partial | 1 | BlockNote default code block with slash/Markdown entry and language prop; no syntax highlighter configured |
| Block equations | partial | 1 | Custom `equation` block and slash entry render plain monospace text; no LaTeX rendering |
| Inline equations | partial | 1 | `inlineEquation` schema/render/projection tests exist; no slash or menu insertion UI yet |
| Image | done | 1 | BlockNote image block uploads through authenticated `/api/files`, renders and persists; e2e image/png |
| Video | done | 1 | Video block uploads through wired `uploadFile`/`/api/files`, serves safely and persists through reload; e2e upload/block persistence coverage |
| Audio | done | 1 | Audio block uploads through wired `uploadFile`/`/api/files`, serves safely and persists; e2e upload/block persistence coverage |
| File | done | 1 | File block uploads via UI (PDF) and `uploadFile` (text/plain, active HTML as attachment), serves safely and persists; e2e |
| PDF | partial | 1 | PDFs upload and serve inline through the BlockNote file block; no dedicated PDF viewer block |
| Bookmark | partial | 1 | Custom bookmark block stores a manual safe http(s) URL and optional title rendered as a safe link; no metadata preview |
| Embed | partial | 1 | Custom embed block renders only safe HTTPS URLs in a sandboxed iframe (`allow-scripts allow-presentation`, no-referrer, lazy) with a placeholder otherwise |
| Simple table | done | 1 | BlockNote default Table kept once in the slash menu; schema and Yjs mutation/repair coverage |
| Columns | partial | 1 | Slash-inserted 2/3-column layouts stack below 768px and auto-dissolve single-column layouts; no resize, drag-create, insert or remove UI |
| Table of contents | partial | 1 | TOC block auto-syncs non-empty heading labels; renders a plain list without clickable anchors |
| Link to page | partial | 1 | Slash Link to page opens the page picker and inserts an inline `pageMention` with safe projection; the rendered reference is not clickable yet |
| Breadcrumb | done | 1 | Slash Breadcrumb inserts the current page path labels as a safe breadcrumb block; page-level navigation breadcrumbs are clickable |
| Child page | partial | 1 | Slash Child page picks an existing active page and inserts a safe childPage link; no auto-create or rename sync |
| Tabs | planned | 9 | |
| Mermaid diagrams | planned | 9 | |
| Child database | planned | 2 | |
| Synced blocks | planned | 9 | |
| Buttons | planned | 9 | |
| Custom blocks | planned | 7 | |

## Editing

| Feature | Status | Phase | Notes |
|---|---|---|---|
| Slash menu | done | 1 | BlockNote default slash items plus custom Heading 4, Callout, Equation, 2/3 columns, Link to page, Child page, Breadcrumb, TOC, Bookmark and Embed with Korean aliases; slashMenu tests and e2e |
| Formatting toolbar | done | 1 | Default formatting toolbar wrapped with validated safe-link create/edit/remove and supported styles/colors; editor parity tests and e2e |
| Markdown shortcuts | done | 1 | BlockNote default Markdown input rules for headings, lists, quote, to-do and code fences; editor parity tests and e2e |
| Text color | done | 1 | BlockNote default text color styles applied through toolbar and persisted; editor parity tests and e2e |
| Background color | done | 1 | BlockNote default background color styles applied through toolbar and persisted; editor parity tests and e2e |
| Links | done | 1 | Create/edit/remove link toolbar with safe href validation rejecting unsafe schemes; editor parity tests and e2e |
| Drag handles | done | 1 | BlockNote default side-menu drag handles including moving blocks into columns; editor tests and e2e |
| Multi-block selection | done | 1 | Multi-block selection styles, copy and delete through BlockNote defaults; editor parity tests and e2e |
| Turn into | done | 1 | Accessible Turn into select backed by `turnIntoBlock` for supported block types and undoable; unit and e2e |
| Undo and redo | done | 1 | Yjs undo/redo extension retained while disabling built-in history; editor and e2e coverage |
| Paste from Markdown | done | 1 | Plain-text Markdown paste parsed by default handler when no HTML is present; editor parity tests and e2e |
| Paste from HTML | done | 1 | HTML paste preferred over Markdown, unsafe markup stripped; editor parity tests and e2e |
| Korean input | done | 1 | IME composition covered in paragraphs and columns without duplicate/lost characters; editor tests and e2e |
| Japanese input | done | 1 | IME composition covered in paragraphs and columns; editor tests and e2e |
| Chinese input | done | 1 | IME composition covered in paragraphs and columns; editor tests and e2e |
| Live co-editing with cursors | done | 1 | Authenticated `/collab` Hocuspocus/Yjs sync with awareness/cursor user info, update recovery, projection saves and two-browser production tests/e2e |
| Mentions of pages | done | 1 | Custom `@` menu lists pages from the active tree and inserts `pageMention` inline content with safe rendering/projection; mentions tests and e2e |
| Mentions of dates | done | 1 | Custom `@` menu inserts Today/Tomorrow/Yesterday local ISO `dateMention` inline content; mentions tests and e2e |
| Mentions of people | planned | 3 | |
| Comments | planned | 3 | |
| Suggestions | planned | 3 | |

## Database properties

| Feature | Status | Phase | Notes |
|---|---|---|---|
| Title | planned | 2 | |
| Text | planned | 2 | |
| Number | planned | 2 | |
| Select | planned | 2 | |
| Multi-select | planned | 2 | |
| Status | planned | 2 | |
| Date | planned | 2 | |
| Person | planned | 2 | |
| Files | planned | 2 | |
| Checkbox | planned | 2 | |
| URL | planned | 2 | |
| Email | planned | 2 | |
| Phone | planned | 2 | |
| Formula | planned | 2 | |
| Relation | planned | 2 | |
| Rollup | planned | 2 | |
| Created time | planned | 2 | |
| Created by | planned | 2 | |
| Last edited time | planned | 2 | |
| Last edited by | planned | 2 | |
| Unique ID | planned | 2 | |
| Button | planned | 9 | |
| Place | planned | 2 | |
| Verification | planned | 9 | |

## Database views

| Feature | Status | Phase | Notes |
|---|---|---|---|
| Table | planned | 2 | |
| Board | planned | 2 | |
| List | planned | 2 | |
| Gallery | planned | 2 | |
| Calendar | planned | 2 | |
| Timeline | planned | 2 | |
| Chart | planned | 2 | |
| Form | planned | 2 | |
| Feed | planned | 2 | |
| Map | planned | 2 | |
| Dashboard | planned | 2 | |

## Database features

| Feature | Status | Phase | Notes |
|---|---|---|---|
| Filters with nested groups | planned | 2 | |
| Sorts | planned | 2 | |
| Grouping and sub-groups | planned | 2 | |
| Calculations | planned | 2 | |
| Templates and repeating templates | planned | 2 | |
| Linked views | planned | 2 | |
| Multiple data sources | planned | 2 | |
| Sub-items | planned | 2 | |
| Dependencies | planned | 2 | |
| Page layouts | planned | 2 | |
| Inline and full-page databases | planned | 2 | |
| CSV import | planned | 2 | |
| Automations | planned | 9 | |

## Team

| Feature | Status | Phase | Notes |
|---|---|---|---|
| Invites | planned | 3 | |
| Workspace roles | planned | 3 | |
| Groups | planned | 3 | |
| Teamspaces | planned | 3 | |
| Page sharing levels | planned | 3 | |
| Guests | planned | 3 | |
| Public pages | planned | 3 | |
| Database row permissions | planned | 3 | |
| Comments and discussions | planned | 3 | |
| Notifications and inbox | planned | 3 | |
| Email notifications | planned | 3 | |

## Platform and plugins

| Feature | Status | Phase | Notes |
|---|---|---|---|
| REST API `/v1` | planned | 4 | Versions 2022-06-28, 2025-09-03, 2026-03-11 and 2026-12-01 |
| Access tokens | planned | 4 | |
| OAuth apps | planned | 4 | |
| Webhooks | planned | 4 | |
| File upload API | planned | 4 | |
| Markdown API | planned | 4 | |
| Link previews | planned | 9 | |
| Notion export ZIP import | planned | 4 | |
| MCP server | planned | 5 | |
| Workers: syncs | planned | 6 | |
| Workers: tools | planned | 6 | |
| Workers: webhooks | planned | 6 | |
| Workers: OAuth | planned | 6 | |
| Workers: secrets | planned | 6 | |
| Custom blocks: inline | planned | 7 | |
| Custom blocks: full page | planned | 7 | |
| Custom blocks: database view | planned | 7 | |
| Custom blocks: layout module | planned | 7 | |

## AI

| Feature | Status | Phase | Notes |
|---|---|---|---|
| Assistant with your own API key or a local model | planned | 9 | |
| AI writing in the editor | planned | 9 | |
| Agents that call Worker tools | planned | 9 | |
| AI search | planned | 9 | |

## Deployment

| Feature | Status | Phase | Notes |
|---|---|---|---|
| Docker Compose server | done | 0 | |
| Desktop app for Windows | planned | 8 | |
| Desktop app for macOS | planned | 8 | |
| Desktop app for Linux | planned | 8 | |
| Backup and restore | planned | 8 | |
| Desktop connection to a server | planned | 8 | |

## Excluded

| Feature | Status | Phase | Notes |
|---|---|---|---|
| Mail app | excluded | — | Separate product, not part of the workspace |
| Calendar app | excluded | — | Separate product, not part of the workspace |
| AI meeting notetaker | excluded | — | Separate product, not part of the workspace |
| Native mobile apps | excluded | — | The web app is responsive |
| SAML and SCIM | excluded | — | Small self-hosted teams; no enterprise identity requirement |
| Enterprise audit and SIEM | excluded | — | Small self-hosted teams; no enterprise audit requirement |
| Billing and credits | excluded | — | Self-hosted product with no billing |
| Marketplace listing and one-click install | excluded | — | Plugins are installed from source or package |
| Offline sync between desktop and server | excluded | — | Desktop connects to a server directly |
