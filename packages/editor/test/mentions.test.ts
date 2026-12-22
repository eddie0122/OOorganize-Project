// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { getHeadlessEditor } from "../src/editor.js";
import {
  blocksToYDoc,
  createInitialDocument,
  dateMentionConfig,
  dateMentionSpec,
  type EditorBlock,
  type EditorPartialBlock,
  editorSchema,
  insertBlocks,
  installMergeRepair,
  pageMentionConfig,
  pageMentionSpec,
  projectBlocks,
  repairStructure,
  updateBlock,
  yDocToBlocks,
} from "../src/index.js";

let nextId = 0;
function id(): string {
  nextId += 1;
  return `00000000-0000-4000-8000-${String(nextId).padStart(12, "0")}`;
}

function mustBlock(blocks: EditorBlock[], index: number): EditorBlock {
  const block = blocks[index];
  if (!block) {
    throw new Error(`Missing block at ${index}`);
  }
  return block;
}

function newDoc(): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, createInitialDocument());
  return doc;
}

type InlineRender = (
  content: { type: string; props?: Record<string, unknown> },
  update: unknown,
  editor: { pmSchema: unknown },
) => { dom: HTMLElement };

const renderPage = pageMentionSpec.implementation.render as unknown as InlineRender;
const renderDate = dateMentionSpec.implementation.render as unknown as InlineRender;

function renderInline(render: InlineRender, props: Record<string, unknown>): HTMLElement {
  const content = { type: "pageMention", props };
  const result = render.call({}, content, {}, { pmSchema: getHeadlessEditor().pmSchema });
  return result.dom;
}

describe("mention inline content schema and exports", () => {
  it("registers pageMention and dateMention inline specs and exports configs and specs", () => {
    const inlineSpecs = editorSchema.inlineContentSpecs as unknown as Record<
      string,
      { config: { type: string } }
    >;
    expect(inlineSpecs.pageMention?.config.type).toBe(pageMentionConfig.type);
    expect(inlineSpecs.dateMention?.config.type).toBe(dateMentionConfig.type);

    expect(pageMentionConfig).toEqual({
      type: "pageMention",
      content: "none",
      propSchema: { pageId: { default: "" }, title: { default: "" } },
    });
    expect(dateMentionConfig).toEqual({
      type: "dateMention",
      content: "none",
      propSchema: { date: { default: "" }, label: { default: "" } },
    });
    expect(pageMentionSpec.config.type).toBe("pageMention");
    expect(dateMentionSpec.config.type).toBe("dateMention");
  });
});

describe("safe mention rendering", () => {
  it("renders page mentions as non-interactive text with safe attributes", () => {
    const dom = renderInline(renderPage, {
      pageId: "page-1",
      title: "<img src=x onerror=alert(1)>",
    });
    expect(dom.tagName).toBe("SPAN");
    expect(dom.className).toBe("oo-page-mention");
    expect(dom.getAttribute("data-page-id")).toBe("page-1");
    expect(dom.getAttribute("title")).toBe("<img src=x onerror=alert(1)>");
    expect(dom.textContent).toBe("@<img src=x onerror=alert(1)>");
    expect(dom.querySelector("img")).toBeNull();
    expect(dom.querySelector("a")).toBeNull();
    expect(dom.getAttribute("role")).toBeNull();

    const empty = renderInline(renderPage, { pageId: "page-2", title: "" });
    expect(empty.textContent).toBe("@Untitled");
    expect(empty.getAttribute("title")).toBe("Untitled");

    const malformed = renderInline(renderPage, {
      pageId: 42,
      title: { unsafe: true },
    });
    expect(typeof malformed.getAttribute("data-page-id")).toBe("string");
    expect(malformed.getAttribute("data-page-id")).not.toContain("<");
    expect(malformed.textContent).toBe("@Untitled");

    const missing = renderInline(renderPage, {});
    expect(missing.getAttribute("data-page-id")).toBe("");
    expect(missing.textContent).toBe("@Untitled");

    const unsafe = renderInline(renderPage, {
      pageId: "page-1",
      title: "He\u0000llo\udc00",
    });
    expect(unsafe.getAttribute("data-page-id")).toBe("page-1");
    expect(unsafe.textContent).toBe("@Hello");
    expect(unsafe.getAttribute("title")).toBe("Hello");

    const unsafeId = renderInline(renderPage, {
      pageId: "page\u0000-1\ud800",
      title: "Safe",
    });
    expect(typeof unsafeId.getAttribute("data-page-id")).toBe("string");
    expect(unsafeId.textContent).toBe("@Safe");
  });

  it("renders date mentions as safe time elements with a guarded datetime", () => {
    const dom = renderInline(renderDate, { date: "2026-12-23", label: "Today" });
    expect(dom.tagName).toBe("TIME");
    expect(dom.className).toBe("oo-date-mention");
    expect(dom.getAttribute("datetime")).toBe("2026-12-23");
    expect(dom.textContent).toBe("Today");
    expect(dom.querySelector("script")).toBeNull();

    const labelOnly = renderInline(renderDate, { date: "", label: "Someday" });
    expect(labelOnly.getAttribute("datetime")).toBeNull();
    expect(labelOnly.textContent).toBe("Someday");

    const dateOnly = renderInline(renderDate, { date: "2026-12-24", label: "" });
    expect(dateOnly.getAttribute("datetime")).toBe("2026-12-24");
    expect(dateOnly.textContent).toBe("2026-12-24");

    const malformed = renderInline(renderDate, { date: 20261223, label: ["bad"] });
    expect(malformed.getAttribute("datetime")).toBeNull();
    expect(malformed.textContent).toBe("");

    const missing = renderInline(renderDate, {});
    expect(missing.getAttribute("datetime")).toBeNull();
    expect(missing.textContent).toBe("");

    const unsafe = renderInline(renderDate, {
      date: "2026-12-\u000023\ud800",
      label: "To\u0000day\udc00",
    });
    expect(unsafe.getAttribute("datetime")).toBe("2026-12-23");
    expect(unsafe.textContent).toBe("Today");
  });
});

describe("mention Yjs round trip and projection", () => {
  it("round-trips mentions preserving props and projects title and date text", () => {
    const paragraphId = id();
    const source: EditorPartialBlock[] = [
      {
        id: paragraphId,
        type: "paragraph",
        content: [
          { type: "text", text: "before ", styles: {} },
          { type: "pageMention", props: { pageId: "page-1", title: "Alpha" } },
          { type: "text", text: " ", styles: {} },
          { type: "dateMention", props: { date: "2026-12-23", label: "Today" } },
          { type: "text", text: " ", styles: {} },
          { type: "dateMention", props: { date: "2026-12-24", label: "" } },
          { type: "text", text: " after", styles: {} },
        ],
      },
    ];

    const doc = blocksToYDoc(source);
    try {
      const blocks = yDocToBlocks(doc);
      const paragraph = mustBlock(blocks, 0);
      expect(paragraph.id).toBe(paragraphId);
      expect(paragraph.content).toEqual([
        { type: "text", text: "before ", styles: {} },
        { type: "pageMention", props: { pageId: "page-1", title: "Alpha" } },
        { type: "text", text: " ", styles: {} },
        { type: "dateMention", props: { date: "2026-12-23", label: "Today" } },
        { type: "text", text: " ", styles: {} },
        { type: "dateMention", props: { date: "2026-12-24", label: "" } },
        { type: "text", text: " after", styles: {} },
      ]);

      const rows = projectBlocks(doc);
      expect(rows).toHaveLength(1);
      const row = rows[0];
      expect(row).toMatchObject({
        id: paragraphId,
        type: "paragraph",
        plainText: "before Alpha Today 2026-12-24 after",
      });
      expect(row?.data.content).toEqual(paragraph.content);
    } finally {
      doc.destroy();
    }
  });

  it("projects missing mention props safely without throwing", () => {
    const doc = blocksToYDoc([
      {
        type: "paragraph",
        content: [
          { type: "pageMention", props: {} },
          { type: "dateMention", props: {} },
        ],
      } as unknown as EditorPartialBlock,
    ]);
    try {
      const blocks = yDocToBlocks(doc);
      expect(mustBlock(blocks, 0).content).toEqual([
        { type: "pageMention", props: { pageId: "", title: "" } },
        { type: "dateMention", props: { date: "", label: "" } },
      ]);
      const rows = projectBlocks(doc);
      expect(rows[0]?.plainText).toBe("");
    } finally {
      doc.destroy();
    }
  });

  it("sanitizes NUL and unpaired surrogates in mention props and projection", () => {
    const doc = newDoc();
    try {
      const [paragraph] = insertBlocks(
        doc,
        [
          {
            type: "paragraph",
            content: [
              {
                type: "pageMention",
                props: { pageId: "p\u0000-1\ud800", title: "He\u0000llo\ud800" },
              },
              {
                type: "dateMention",
                props: { date: "2026-12-\u000023\ud800", label: "To\u0000day\udc00" },
              },
            ],
          },
        ],
        {},
        "test",
      );
      const rows = projectBlocks(doc);
      const row = rows.find((candidate) => candidate.id === paragraph?.id);
      expect(row?.plainText).toBe("HelloToday");
      expect(JSON.stringify(row?.data)).not.toContain("\\u0000");
      expect(JSON.stringify(row?.data)).not.toContain("\\ud800");
      expect(JSON.stringify(row?.data)).not.toContain("\\udc00");
      expect(row?.data.content).toEqual([
        { type: "pageMention", props: { pageId: "p-1", title: "Hello" } },
        { type: "dateMention", props: { date: "2026-12-23", label: "Today" } },
      ]);
    } finally {
      doc.destroy();
    }
  });
});

describe("mention mutations and repair", () => {
  it("inserts, updates and repairs mention nodes without losing them", () => {
    const doc = newDoc();
    try {
      const [paragraph] = insertBlocks(
        doc,
        [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "ref ", styles: {} },
              { type: "pageMention", props: { pageId: "page-1", title: "Alpha" } },
            ],
          },
        ],
        {},
        "test",
      );
      if (!paragraph) throw new Error("paragraph was not inserted");
      expect(projectBlocks(doc).find((row) => row.id === paragraph.id)?.plainText).toBe(
        "ref Alpha",
      );

      const updated = updateBlock(
        doc,
        paragraph.id,
        {
          content: [
            { type: "pageMention", props: { pageId: "page-2", title: "Beta" } },
            { type: "dateMention", props: { date: "2026-12-23", label: "Today" } },
          ],
        },
        "test",
      );
      expect(updated.content).toEqual([
        { type: "pageMention", props: { pageId: "page-2", title: "Beta" } },
        { type: "dateMention", props: { date: "2026-12-23", label: "Today" } },
      ]);
      expect(projectBlocks(doc).find((row) => row.id === paragraph.id)?.plainText).toBe(
        "BetaToday",
      );

      let updates = 0;
      const listener = () => {
        updates += 1;
      };
      doc.on("update", listener);
      const stop = installMergeRepair(doc);
      expect(repairStructure(doc, "repair-test")).toBe(0);
      const repaired = yDocToBlocks(doc).find((block) => block.id === paragraph.id);
      expect(repaired?.content).toEqual(updated.content);
      expect(updates).toBe(0);
      stop();
      doc.off("update", listener);
    } finally {
      doc.destroy();
    }
  });
});
