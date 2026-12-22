import { filterSuggestionItems, insertOrUpdateBlockForSlashMenu } from "@blocknote/core";
import {
  type DefaultReactSuggestionItem,
  getDefaultReactSlashMenuItems,
  SuggestionMenuController,
} from "@blocknote/react";
import type { editorSchema } from "@ooorganize/editor";
import { syncTableOfContents } from "./extraBlockActions.js";

type Editor = typeof editorSchema.BlockNoteEditor;

/** A page summary offered in the `@` mention menu. */
export interface MentionPage {
  readonly id: string;
  readonly title: string;
}

/** Optional editor callbacks and context for the slash menu items. */
export interface SlashMenuOptions {
  openPagePicker?: (mode: "link" | "child") => void;
  openUrlDialog?: (kind: "bookmark" | "embed") => void;
  breadcrumbText?: string;
}

const DATE_MENTION_OPTIONS = [
  { label: "Today", offset: 0, aliases: ["today", "오늘"] },
  { label: "Tomorrow", offset: 1, aliases: ["tomorrow", "내일"] },
  { label: "Yesterday", offset: -1, aliases: ["yesterday", "어제"] },
] as const;

function localIsoDate(now: Date, offsetDays: number): string {
  const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays);
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function insertMention(
  editor: Editor,
  mention:
    | {
        readonly type: "dateMention";
        readonly props: { readonly date: string; readonly label: string };
      }
    | {
        readonly type: "pageMention";
        readonly props: { readonly pageId: string; readonly title: string };
      },
): void {
  editor.insertInlineContent([mention], { updateSelection: true });
}

function mentionPageEntries(pages: readonly MentionPage[]): MentionPage[] {
  const entries: MentionPage[] = [];
  for (const page of pages) {
    if (typeof page !== "object" || page === null) continue;
    const id = (page as { id?: unknown }).id;
    if (typeof id !== "string" || id.trim().length === 0) continue;
    const rawTitle = (page as { title?: unknown }).title;
    const title = typeof rawTitle === "string" && rawTitle.length > 0 ? rawTitle : "Untitled";
    entries.push({ id, title });
  }
  return entries;
}

/** Date and page mention items for the `@` menu; dates always come first. */
export function getMentionMenuItems(
  editor: Editor,
  pages: readonly MentionPage[],
  now: Date = new Date(),
): DefaultReactSuggestionItem[] {
  const dateItems: DefaultReactSuggestionItem[] = DATE_MENTION_OPTIONS.map(
    ({ label, offset, aliases }) => {
      const date = localIsoDate(now, offset);
      return {
        title: label,
        subtext: date,
        aliases: [...aliases, date],
        group: "Dates",
        onItemClick: () => {
          insertMention(editor, { type: "dateMention", props: { date, label } });
        },
      };
    },
  );
  const pageItems: DefaultReactSuggestionItem[] = mentionPageEntries(pages).map(
    ({ id, title }) => ({
      title,
      subtext: "Page",
      aliases: [title],
      group: "Pages",
      onItemClick: () => {
        insertMention(editor, { type: "pageMention", props: { pageId: id, title } });
      },
    }),
  );
  return [...dateItems, ...pageItems];
}

/** The `@` mention menu controller; reads the latest pages through a ref. */
export function EditorMentionMenu({
  editor,
  pagesRef,
}: {
  editor: Editor;
  pagesRef: { readonly current: readonly MentionPage[] };
}) {
  return (
    <SuggestionMenuController
      triggerCharacter="@"
      getItems={async (query) =>
        filterSuggestionItems(getMentionMenuItems(editor, pagesRef.current, new Date()), query)
      }
    />
  );
}

function ColumnIcon({ count }: { count: number }) {
  const width = 18;
  const gap = 2;
  const columnWidth = (width - gap * (count - 1)) / count;
  const slots = count === 2 ? [0, 1] : [0, 1, 2];
  return (
    <svg
      width={width}
      height={18}
      viewBox="0 0 18 18"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      aria-hidden="true"
      focusable="false"
    >
      {slots.map((slot) => (
        <rect
          key={slot}
          x={slot * (columnWidth + gap)}
          y="2"
          width={columnWidth}
          height="14"
          rx="1.5"
        />
      ))}
    </svg>
  );
}

function findAncestor(editor: Editor, blockId: string, type: "column" | "columnList") {
  let parent = editor.getParentBlock(blockId);
  while (parent) {
    if (parent.type === type) {
      return parent;
    }
    parent = editor.getParentBlock(parent.id);
  }
  return undefined;
}

function focusFirstColumn(editor: Editor, columnListId: string): void {
  const list = editor.getBlock(columnListId);
  if (list?.type !== "columnList") {
    return;
  }
  const firstColumn = list.children[0];
  if (firstColumn?.type !== "column") {
    return;
  }
  const firstBlock = firstColumn.children[0];
  if (firstBlock) {
    editor.setTextCursorPosition(firstBlock.id, "start");
  }
}

function insertColumns(editor: Editor, count: number): void {
  const block = {
    type: "columnList" as const,
    children: Array.from({ length: count }, () => ({
      type: "column" as const,
      props: { widthRatio: 1 },
      children: [{ type: "paragraph" as const, content: "" }],
    })),
  };

  const current = editor.getTextCursorPosition().block;
  const enclosingColumnList = findAncestor(editor, current.id, "columnList");
  const insideColumn = findAncestor(editor, current.id, "column") !== undefined;

  let insertedId: string | undefined;
  if (insideColumn) {
    // A column only accepts regular blocks, not another columnList. Insert
    // the new layout after the whole column list that contains the cursor.
    if (enclosingColumnList) {
      insertedId = editor.insertBlocks([block], enclosingColumnList.id, "after")[0]?.id;
    }
  } else if (current.children.length > 0) {
    // Converting the block in place would replace its children.
    insertedId = editor.insertBlocks([block], current.id, "after")[0]?.id;
  } else {
    insertedId = insertOrUpdateBlockForSlashMenu(editor, block).id;
  }

  if (insertedId) {
    focusFirstColumn(editor, insertedId);
  }
}

function TextIcon({ label }: { label: string }) {
  return (
    <span aria-hidden="true" style={{ fontSize: "0.75rem", fontWeight: 600 }}>
      {label}
    </span>
  );
}

function focusBlockStart(editor: Editor, blockId: string | undefined): void {
  if (!blockId) {
    return;
  }
  try {
    editor.setTextCursorPosition(blockId, "start");
  } catch {
    // Blocks such as divider have no inline text cursor to focus.
  }
}

function mainBlockItems(editor: Editor): DefaultReactSuggestionItem[] {
  return [
    {
      title: "Heading 4",
      subtext: "Heading with 4 levels",
      aliases: ["heading 4", "h4", "heading", "제목 4", "제목4"],
      group: "Subheadings",
      icon: <TextIcon label="H4" />,
      onItemClick: () => {
        const block = insertOrUpdateBlockForSlashMenu(editor, {
          type: "heading",
          props: { level: 4 },
        });
        focusBlockStart(editor, block.id);
      },
    },
    {
      title: "Callout",
      subtext: "Highlighted note with an icon",
      aliases: ["callout", "note", "highlight", "콜아웃", "콜 아웃", "강조"],
      group: "Basic blocks",
      icon: <TextIcon label="💡" />,
      onItemClick: () => {
        const block = insertOrUpdateBlockForSlashMenu(editor, {
          type: "callout",
          props: { icon: "💡" },
        });
        focusBlockStart(editor, block.id);
      },
    },
    {
      title: "Equation",
      subtext: "Display equation",
      aliases: ["equation", "math", "formula", "수식", "방정식"],
      group: "Advanced",
      icon: <TextIcon label="∑" />,
      onItemClick: () => {
        const block = insertOrUpdateBlockForSlashMenu(editor, { type: "equation" });
        focusBlockStart(editor, block.id);
      },
    },
  ];
}

function normalizeBreadcrumbText(value: string | undefined): string {
  const raw = typeof value === "string" ? value : "";
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.length > 0 ? lines.join("\n") : "Home";
}

function extraBlockItems(editor: Editor, options: SlashMenuOptions): DefaultReactSuggestionItem[] {
  return [
    {
      title: "Link to page",
      subtext: "Link to an existing page",
      aliases: ["link to page", "page link", "link", "페이지 링크", "링크"],
      group: "Pages",
      icon: <TextIcon label="↗" />,
      onItemClick: () => options.openPagePicker?.("link"),
    },
    {
      title: "Child page",
      subtext: "Insert a child page link",
      aliases: ["child page", "subpage", "하위 페이지", "자식 페이지"],
      group: "Pages",
      icon: <TextIcon label="↳" />,
      onItemClick: () => options.openPagePicker?.("child"),
    },
    {
      title: "Breadcrumb",
      subtext: "Show the page path",
      aliases: ["breadcrumb", "breadcrumbs", "path", "브레드크럼", "경로"],
      group: "Pages",
      icon: <TextIcon label="›" />,
      onItemClick: () => {
        const block = insertOrUpdateBlockForSlashMenu(editor, {
          type: "breadcrumb",
          props: { items: normalizeBreadcrumbText(options.breadcrumbText) },
        });
        focusBlockStart(editor, block.id);
      },
    },
    {
      title: "Table of contents",
      subtext: "List headings on this page",
      aliases: ["table of contents", "toc", "outline", "목차"],
      group: "Pages",
      icon: <TextIcon label="☰" />,
      onItemClick: () => {
        const block = insertOrUpdateBlockForSlashMenu(editor, {
          type: "tableOfContents",
          props: { items: "" },
        });
        syncTableOfContents(editor);
        focusBlockStart(editor, block.id);
      },
    },
    {
      title: "Bookmark",
      subtext: "Insert a safe link card",
      aliases: ["bookmark", "link card", "북마크", "책갈피"],
      group: "Basic blocks",
      icon: <TextIcon label="🔖" />,
      onItemClick: () => options.openUrlDialog?.("bookmark"),
    },
    {
      title: "Embed",
      subtext: "Embed a safe https page",
      aliases: ["embed", "iframe", "임베드"],
      group: "Basic blocks",
      icon: <TextIcon label="⛶" />,
      onItemClick: () => options.openUrlDialog?.("embed"),
    },
  ];
}

/** The default slash menu plus our main blocks, columns and extra blocks. */
export function getSlashMenuItems(
  editor: Editor,
  options: SlashMenuOptions = {},
): DefaultReactSuggestionItem[] {
  const columnItems: DefaultReactSuggestionItem[] = [
    {
      title: "2 columns",
      subtext: "Insert two side-by-side columns",
      aliases: ["column", "columns", "2 columns", "2단", "두 단", "단"],
      group: "Columns",
      icon: <ColumnIcon count={2} />,
      onItemClick: () => insertColumns(editor, 2),
    },
    {
      title: "3 columns",
      subtext: "Insert three side-by-side columns",
      aliases: ["column", "columns", "3 columns", "3단", "세 단", "단"],
      group: "Columns",
      icon: <ColumnIcon count={3} />,
      onItemClick: () => insertColumns(editor, 3),
    },
  ];

  const customItems = [
    ...mainBlockItems(editor),
    ...columnItems,
    ...extraBlockItems(editor, options),
  ];
  const customTitles = new Set(customItems.map((item) => item.title));
  const defaultItems = getDefaultReactSlashMenuItems(editor).filter(
    (item) => !customTitles.has(item.title),
  );
  return [...defaultItems, ...customItems];
}

/** The slash menu controller used in place of BlockNote's default menu. */
export function EditorSlashMenu({
  editor,
  optionsRef,
}: {
  editor: Editor;
  optionsRef?: { readonly current: SlashMenuOptions };
}) {
  return (
    <SuggestionMenuController
      triggerCharacter="/"
      shouldOpen={(transaction) =>
        !transaction.selection.$from.parent.type.isInGroup("tableContent")
      }
      getItems={async (query) =>
        filterSuggestionItems(getSlashMenuItems(editor, optionsRef?.current), query)
      }
    />
  );
}
