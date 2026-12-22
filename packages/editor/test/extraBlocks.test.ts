// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  bookmarkSpec,
  breadcrumbSpec,
  childPageSpec,
  embedSpec,
  tableOfContentsSpec,
} from "../src/extraBlocks.js";
import {
  blocksToYDoc,
  bookmarkConfig,
  breadcrumbConfig,
  childPageConfig,
  createInitialDocument,
  type EditorBlock,
  type EditorPartialBlock,
  editorSchema,
  embedConfig,
  insertBlocks,
  installMergeRepair,
  isSafeHttpsUrl,
  isSafeHttpUrl,
  projectBlocks,
  removeBlock,
  repairStructure,
  safeHttpsUrl,
  safeHttpUrl,
  tableOfContentsConfig,
  updateBlock,
  yDocToBlocks,
} from "../src/index.js";

let nextId = 0;
function id(): string {
  nextId += 1;
  return `00000000-0000-4000-8000-${String(nextId).padStart(12, "0")}`;
}

interface RenderResult {
  dom: HTMLElement;
  contentDOM?: HTMLElement;
  update?: (node: { attrs: Record<string, unknown> }) => boolean | undefined;
}

type Spec = {
  config: { type: string };
  implementation: { render?: unknown };
};

function renderSpec(spec: Spec, props: Record<string, unknown>): RenderResult {
  const render = spec.implementation.render as unknown as (
    this: unknown,
    block: { type: string; props: Record<string, unknown> },
    editor: unknown,
  ) => RenderResult;
  return render.call(
    { blockContentDOMAttributes: {}, propSchema: {} },
    { type: spec.config.type, props },
    {},
  );
}

function mustBlock(blocks: EditorBlock[], index: number): EditorBlock {
  const block = blocks[index];
  if (!block) throw new Error(`Missing block at ${index}`);
  return block;
}

function newDoc(): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, createInitialDocument());
  return doc;
}

describe("extra block schema and exports", () => {
  it("registers all five extra block specs and additive config/helper exports", () => {
    const blockSpecs = editorSchema.blockSpecs as unknown as Record<
      string,
      { config: { type: string; content?: string } }
    >;
    expect(blockSpecs.childPage?.config.type).toBe(childPageConfig.type);
    expect(blockSpecs.breadcrumb?.config.type).toBe(breadcrumbConfig.type);
    expect(blockSpecs.tableOfContents?.config.type).toBe(tableOfContentsConfig.type);
    expect(blockSpecs.bookmark?.config.type).toBe(bookmarkConfig.type);
    expect(blockSpecs.embed?.config.type).toBe(embedConfig.type);
    for (const type of ["childPage", "breadcrumb", "tableOfContents", "bookmark", "embed"]) {
      expect(blockSpecs[type]?.config.content).toBe("none");
    }
    expect(typeof safeHttpUrl).toBe("function");
    expect(typeof safeHttpsUrl).toBe("function");
    expect(typeof isSafeHttpUrl).toBe("function");
    expect(typeof isSafeHttpsUrl).toBe("function");
  });
});

describe("safe URL helpers", () => {
  it("accepts trimmed http and https URLs case-insensitively", () => {
    expect(safeHttpUrl("  http://example.com/a?b=1#c  ")).toBe("http://example.com/a?b=1#c");
    expect(safeHttpUrl("HTTPS://Example.com/Path")).toBe("HTTPS://Example.com/Path");
    expect(safeHttpsUrl(" https://example.com/path ")).toBe("https://example.com/path");
    expect(isSafeHttpUrl("http://example.com")).toBe(true);
    expect(isSafeHttpUrl("https://example.com")).toBe(true);
    expect(isSafeHttpsUrl("https://example.com")).toBe(true);
    expect(isSafeHttpsUrl("http://example.com")).toBe(false);
  });

  it("rejects unsafe, relative, whitespace, control and non-string values", () => {
    const invalid: unknown[] = [
      "",
      "   ",
      "http://exa mple.com",
      "https://example.com/a b",
      "https://example.com/\u0000",
      "https://example.com/\n",
      "https://example.com/\t",
      "//example.com/path",
      "/relative/path",
      "relative/path",
      "#fragment",
      "?query",
      "mailto:user@example.com",
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "data:text/html,<b>x</b>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "ftp://example.com/file",
      "http://",
      "not a url",
      null,
      undefined,
      42,
      {},
      [],
    ];
    for (const value of invalid) {
      expect(safeHttpUrl(value), String(value)).toBeNull();
      expect(safeHttpsUrl(value), String(value)).toBeNull();
      expect(isSafeHttpUrl(value), String(value)).toBe(false);
      expect(isSafeHttpsUrl(value), String(value)).toBe(false);
    }
    expect(safeHttpsUrl("http://example.com")).toBeNull();
  });
});

describe("safe extra block rendering and updates", () => {
  it("renders childPage links only for non-empty page ids and updates safely", () => {
    const rendered = renderSpec(childPageSpec, {
      pageId: "page/1",
      title: "Child <img src=x onerror=alert(1)>",
    });
    expect(rendered.dom.className).toBe("bn-block-content");
    const root = rendered.dom.querySelector<HTMLElement>(".oo-child-page");
    expect(root).not.toBeNull();
    expect(root?.className).toBe("oo-child-page");
    const link = root?.querySelector<HTMLAnchorElement>("a.oo-child-page-link");
    expect(link).not.toBeNull();
    expect(link?.getAttribute("href")).toBe("/p/page%2F1");
    expect(link?.textContent).toBe("Child <img src=x onerror=alert(1)>");
    expect(rendered.dom.querySelector("img")).toBeNull();

    expect(rendered.update?.({ attrs: { pageId: "page-2", title: "" } })).toBe(true);
    const updated = root?.querySelector<HTMLAnchorElement>("a.oo-child-page-link");
    expect(updated?.getAttribute("href")).toBe("/p/page-2");
    expect(updated?.textContent).toBe("Untitled");

    expect(rendered.update?.({ attrs: { pageId: "", title: "Plain" } })).toBe(true);
    expect(root?.querySelector("a")).toBeNull();
    const span = root?.querySelector<HTMLSpanElement>("span.oo-child-page-link");
    expect(span?.textContent).toBe("Plain");
    expect(span?.hasAttribute("href")).toBe(false);

    expect(rendered.update?.({ attrs: { pageId: 42, title: null } })).toBe(true);
    expect(root?.querySelector(".oo-child-page-link")?.textContent).toBe("Untitled");

    expect(rendered.update?.({ attrs: { pageId: "back", title: "Back" } })).toBe(true);
    expect(root?.querySelector("a.oo-child-page-link")?.getAttribute("href")).toBe("/p/back");
  });

  it("renders breadcrumb labels as safe spans separated by plain slashes", () => {
    const rendered = renderSpec(breadcrumbSpec, {
      items: "Home\n  Library  \n\nBook <i>One</i>",
    });
    const nav = rendered.dom.querySelector<HTMLElement>(".oo-breadcrumb");
    expect(nav).not.toBeNull();
    expect(nav?.className).toBe("oo-breadcrumb");
    expect(nav?.tagName.toLowerCase()).toBe("nav");
    expect(nav?.getAttribute("aria-label")).toBe("Breadcrumb");
    const labels = Array.from(nav?.querySelectorAll("span") ?? []).map((span) => span.textContent);
    expect(labels).toEqual(["Home", "Library", "Book <i>One</i>"]);
    expect(nav?.textContent).toBe("Home / Library / Book <i>One</i>");
    expect(nav?.querySelector("i")).toBeNull();

    expect(rendered.update?.({ attrs: { items: "Only" } })).toBe(true);
    expect(Array.from(nav?.querySelectorAll("span") ?? []).map((span) => span.textContent)).toEqual(
      ["Only"],
    );
    expect(rendered.update?.({ attrs: { items: 42 } })).toBe(true);
    expect(nav?.querySelectorAll("span")).toHaveLength(0);
    expect(nav?.textContent).toBe("");
  });

  it("renders table of contents empty text, list items and updates safely", () => {
    const rendered = renderSpec(tableOfContentsSpec, { items: "" });
    const nav = rendered.dom.querySelector<HTMLElement>(".oo-toc");
    expect(nav).not.toBeNull();
    expect(nav?.className).toBe("oo-toc");
    expect(nav?.tagName.toLowerCase()).toBe("nav");
    expect(nav?.getAttribute("aria-label")).toBe("Table of contents");
    expect(nav?.textContent).toBe("No headings yet");
    expect(nav?.querySelector("ul")).toBeNull();

    expect(rendered.update?.({ attrs: { items: "Intro\nDetails <b>x</b>" } })).toBe(true);
    expect(Array.from(nav?.querySelectorAll("li") ?? []).map((item) => item.textContent)).toEqual([
      "Intro",
      "Details <b>x</b>",
    ]);
    expect(nav?.querySelector("b")).toBeNull();
    expect(rendered.update?.({ attrs: { items: "Intro\nDetails <b>x</b>" } })).toBe(true);
    expect(rendered.update?.({ attrs: { items: null } })).toBe(true);
    expect(nav?.textContent).toBe("No headings yet");
    expect(nav?.querySelector("ul")).toBeNull();
  });

  it("renders bookmark anchors only for safe URLs and swaps with placeholders", () => {
    const rendered = renderSpec(bookmarkSpec, {
      url: " https://example.com/card ",
      title: "Read <img src=x>",
    });
    const root = rendered.dom.querySelector<HTMLElement>(".oo-bookmark");
    expect(root).not.toBeNull();
    expect(root?.className).toBe("oo-bookmark");
    const anchor = root?.querySelector<HTMLAnchorElement>("a.oo-bookmark-link");
    expect(anchor?.getAttribute("href")).toBe("https://example.com/card");
    expect(anchor?.getAttribute("target")).toBe("_blank");
    expect(anchor?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(anchor?.textContent).toBe("Read <img src=x>");
    expect(root?.querySelector("img")).toBeNull();

    expect(rendered.update?.({ attrs: { url: "https://example.com/2", title: "" } })).toBe(true);
    expect(root?.querySelector("a.oo-bookmark-link")?.getAttribute("href")).toBe(
      "https://example.com/2",
    );
    expect(root?.querySelector("a.oo-bookmark-link")?.textContent).toBe("https://example.com/2");

    expect(
      rendered.update?.({ attrs: { url: "javascript:alert(1)", title: "Unsafe <script>" } }),
    ).toBe(true);
    expect(root?.querySelector("a")).toBeNull();
    const placeholder = root?.querySelector<HTMLSpanElement>("span.oo-bookmark-link");
    expect(placeholder?.textContent).toBe("Unsafe <script>");
    expect(placeholder?.hasAttribute("href")).toBe(false);
    expect(root?.querySelector("script")).toBeNull();

    expect(rendered.update?.({ attrs: { url: null, title: 7 } })).toBe(true);
    expect(root?.querySelector("span.oo-bookmark-link")?.textContent).toBe("");

    expect(rendered.update?.({ attrs: { url: "http://example.com/ok", title: "Back" } })).toBe(
      true,
    );
    expect(root?.querySelector("a.oo-bookmark-link")?.getAttribute("href")).toBe(
      "http://example.com/ok",
    );
  });

  it("renders https embeds with a strict sandbox and swaps placeholders", () => {
    const rendered = renderSpec(embedSpec, { url: " https://example.com/embed " });
    const root = rendered.dom.querySelector<HTMLElement>(".oo-embed");
    expect(root).not.toBeNull();
    expect(root?.className).toBe("oo-embed");
    const iframe = root?.querySelector<HTMLIFrameElement>("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute("src")).toBe("https://example.com/embed");
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts allow-presentation");
    expect(iframe?.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(iframe?.getAttribute("sandbox")).not.toContain("allow-top-navigation");
    expect(iframe?.getAttribute("sandbox")).not.toContain("allow-popups");
    expect(iframe?.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(iframe?.getAttribute("loading")).toBe("lazy");
    expect(iframe?.getAttribute("title")).toBe("Embedded content");

    expect(rendered.update?.({ attrs: { url: "https://example.com/next" } })).toBe(true);
    expect(root?.querySelectorAll("iframe")).toHaveLength(1);
    expect(root?.querySelector("iframe")).toBe(iframe);
    expect(iframe?.getAttribute("src")).toBe("https://example.com/next");

    expect(rendered.update?.({ attrs: { url: "http://example.com/insecure" } })).toBe(true);
    expect(root?.querySelector("iframe")).toBeNull();
    expect(root?.textContent).toBe("Unsupported embed URL");
    expect(root?.hasAttribute("href")).toBe(false);

    expect(rendered.update?.({ attrs: { url: 123 } })).toBe(true);
    expect(root?.textContent).toBe("Unsupported embed URL");

    expect(rendered.update?.({ attrs: { url: "https://example.com/back" } })).toBe(true);
    expect(root?.querySelector("iframe")?.getAttribute("src")).toBe("https://example.com/back");
  });
});

describe("extra block Yjs round trip and projection", () => {
  it("round-trips all five blocks preserving ids, props, ordering and children", () => {
    const childPageId = id();
    const nestedId = id();
    const breadcrumbId = id();
    const tocId = id();
    const bookmarkId = id();
    const embedId = id();
    const paragraphId = id();
    const source: EditorPartialBlock[] = [
      {
        id: childPageId,
        type: "childPage",
        props: { pageId: "page-1", title: "Child One" },
        children: [{ id: nestedId, type: "paragraph", content: "nested child", children: [] }],
      },
      { id: breadcrumbId, type: "breadcrumb", props: { items: "Home\nSection" } },
      { id: tocId, type: "tableOfContents", props: { items: "Intro\nDetails" } },
      {
        id: bookmarkId,
        type: "bookmark",
        props: { url: "https://example.com/card", title: "Example card" },
      },
      { id: embedId, type: "embed", props: { url: "https://example.com/embed" } },
      { id: paragraphId, type: "paragraph", content: "plain paragraph", children: [] },
    ];
    const doc = blocksToYDoc(source);
    try {
      const blocks = yDocToBlocks(doc);
      expect(blocks.map((block) => block.id)).toEqual([
        childPageId,
        breadcrumbId,
        tocId,
        bookmarkId,
        embedId,
        paragraphId,
      ]);
      expect(blocks.map((block) => block.type)).toEqual([
        "childPage",
        "breadcrumb",
        "tableOfContents",
        "bookmark",
        "embed",
        "paragraph",
      ]);
      expect(mustBlock(blocks, 0).props).toEqual({ pageId: "page-1", title: "Child One" });
      expect(mustBlock(blocks, 0).children.map((child) => child.id)).toEqual([nestedId]);
      expect(mustBlock(blocks, 1).props).toEqual({ items: "Home\nSection" });
      expect(mustBlock(blocks, 2).props).toEqual({ items: "Intro\nDetails" });
      expect(mustBlock(blocks, 3).props).toEqual({
        url: "https://example.com/card",
        title: "Example card",
      });
      expect(mustBlock(blocks, 4).props).toEqual({ url: "https://example.com/embed" });

      const rows = projectBlocks(doc);
      expect(rows.map((row) => row.plainText)).toEqual([
        "Child One",
        "nested child",
        "Home / Section",
        "Intro Details",
        "Example card https://example.com/card",
        "https://example.com/embed",
        "plain paragraph",
      ]);
      expect(rows[0]).toMatchObject({
        id: childPageId,
        type: "childPage",
        parentBlockId: null,
        hasChildren: true,
      });
      expect(rows[1]).toMatchObject({
        id: nestedId,
        parentBlockId: childPageId,
        position: 0,
      });
      expect(rows[2]?.data.props).toEqual({ items: "Home\nSection" });
      expect(rows[6]?.plainText).toBe("plain paragraph");
    } finally {
      doc.destroy();
    }
  });

  it("handles omitted and empty props defaults safely", () => {
    const doc = blocksToYDoc([
      { type: "childPage" },
      { type: "breadcrumb" },
      { type: "tableOfContents" },
      { type: "bookmark" },
      { type: "embed" },
    ] as EditorPartialBlock[]);
    try {
      const blocks = yDocToBlocks(doc);
      expect(blocks.map((block) => block.props)).toEqual([
        { pageId: "", title: "" },
        { items: "" },
        { items: "" },
        { url: "", title: "" },
        { url: "" },
      ]);
      expect(projectBlocks(doc).map((row) => row.plainText)).toEqual(["", "", "", "", ""]);
    } finally {
      doc.destroy();
    }
  });

  it("sanitizes NUL and unpaired surrogates in extra block props and projection", () => {
    const doc = newDoc();
    try {
      const inserted = insertBlocks(
        doc,
        [
          {
            type: "childPage",
            props: { pageId: "page\u0000-1", title: "Child\u0000\ud800" },
          },
          { type: "breadcrumb", props: { items: "Home\u0000\n\ud800Section" } },
          { type: "tableOfContents", props: { items: "Intro\udc00\nDetails" } },
          { type: "bookmark", props: { url: "https://example.com/a\u0000", title: "Card\ud800" } },
          { type: "embed", props: { url: "https://example.com/\u0000" } },
        ],
        {},
        "test",
      );
      expect(inserted).toHaveLength(5);
      const rows = projectBlocks(doc);
      expect(rows).toHaveLength(6);
      expect(rows[1]?.data.props).toEqual({ pageId: "page-1", title: "Child" });
      expect(rows[1]?.plainText).toBe("Child");
      expect(rows[2]?.data.props).toEqual({ items: "Home\nSection" });
      expect(rows[2]?.plainText).toBe("Home / Section");
      expect(rows[3]?.plainText).toBe("Intro Details");
      expect(rows[4]?.data.props).toEqual({
        url: "https://example.com/a",
        title: "Card",
      });
      expect(rows[4]?.plainText).toBe("Card https://example.com/a");
      expect(rows[5]?.plainText).toBe("https://example.com/");
      const json = JSON.stringify(rows);
      expect(json).not.toContain("\\u0000");
      expect(json).not.toContain("\\ud800");
      expect(json).not.toContain("\\udc00");
    } finally {
      doc.destroy();
    }
  });
});

describe("extra block mutations and repair", () => {
  it("inserts, updates and removes extra blocks", () => {
    const doc = newDoc();
    try {
      const inserted = insertBlocks(
        doc,
        [
          { type: "childPage", props: { pageId: "p1", title: "Child" } },
          { type: "breadcrumb", props: { items: "Home\nChild" } },
          { type: "tableOfContents", props: { items: "Heading" } },
          { type: "bookmark", props: { url: "https://example.com", title: "Card" } },
          { type: "embed", props: { url: "https://example.com/embed" } },
        ],
        {},
        "test",
      );
      expect(inserted.map((block) => block.type)).toEqual([
        "childPage",
        "breadcrumb",
        "tableOfContents",
        "bookmark",
        "embed",
      ]);
      const bookmarkId = inserted[3]?.id ?? "";
      const breadcrumbId = inserted[1]?.id ?? "";

      const updated = updateBlock(
        doc,
        bookmarkId,
        { props: { url: "https://example.com/new", title: "New" } },
        "test",
      );
      expect(updated.type).toBe("bookmark");
      expect(updated.props).toEqual({ url: "https://example.com/new", title: "New" });
      expect(projectBlocks(doc).find((row) => row.id === bookmarkId)?.plainText).toBe(
        "New https://example.com/new",
      );

      removeBlock(doc, breadcrumbId, "test");
      const rows = projectBlocks(doc);
      expect(rows.some((row) => row.id === breadcrumbId)).toBe(false);
      expect(rows.map((row) => row.type)).toEqual([
        "paragraph",
        "childPage",
        "tableOfContents",
        "bookmark",
        "embed",
      ]);
    } finally {
      doc.destroy();
    }
  });

  it("leaves healthy extra blocks untouched under merge repair", () => {
    const doc = blocksToYDoc([
      { id: id(), type: "childPage", props: { pageId: "p1", title: "Child" } },
      { id: id(), type: "breadcrumb", props: { items: "Home\nChild" } },
      { id: id(), type: "tableOfContents", props: { items: "Heading" } },
      { id: id(), type: "bookmark", props: { url: "https://example.com", title: "Card" } },
      { id: id(), type: "embed", props: { url: "https://example.com/embed" } },
    ]);
    try {
      let updates = 0;
      const listener = () => {
        updates += 1;
      };
      doc.on("update", listener);
      const stop = installMergeRepair(doc);
      expect(repairStructure(doc, "repair-test")).toBe(0);
      expect(updates).toBe(0);
      expect(yDocToBlocks(doc).map((block) => block.type)).toEqual([
        "childPage",
        "breadcrumb",
        "tableOfContents",
        "bookmark",
        "embed",
      ]);
      expect(projectBlocks(doc).map((row) => row.plainText)).toEqual([
        "Child",
        "Home / Child",
        "Heading",
        "Card https://example.com",
        "https://example.com/embed",
      ]);
      expect(updates).toBe(0);
      stop();
      doc.off("update", listener);
    } finally {
      doc.destroy();
    }
  });

  it("renders malformed non-string props safely without throwing", () => {
    expect(() => renderSpec(bookmarkSpec, { url: 42, title: {} })).not.toThrow();
    expect(() => renderSpec(embedSpec, { url: ["https://example.com"] })).not.toThrow();
    expect(() => renderSpec(childPageSpec, { pageId: null, title: 99 })).not.toThrow();
    expect(() => renderSpec(breadcrumbSpec, { items: 123 })).not.toThrow();
    expect(() => renderSpec(tableOfContentsSpec, { items: { a: 1 } })).not.toThrow();

    const doc = blocksToYDoc([
      { type: "bookmark", props: { url: 42, title: null } },
    ] as unknown as EditorPartialBlock[]);
    try {
      expect(() => projectBlocks(doc)).not.toThrow();
      expect(projectBlocks(doc)[0]?.plainText).toBe("");
    } finally {
      doc.destroy();
    }
  });
});
