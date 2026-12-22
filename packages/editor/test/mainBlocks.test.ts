// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { getHeadlessEditor } from "../src/editor.js";
import {
  blocksToYDoc,
  calloutConfig,
  createInitialDocument,
  DOCUMENT_FRAGMENT,
  type EditorBlock,
  type EditorPartialBlock,
  editorSchema,
  equationConfig,
  InvalidBlockError,
  inlineEquationConfig,
  insertBlocks,
  installMergeRepair,
  projectBlocks,
  removeBlock,
  repairStructure,
  updateBlock,
  yDocToBlocks,
} from "../src/index.js";
import { calloutSpec, equationSpec, inlineEquationSpec } from "../src/mainBlocks.js";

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

interface CalloutRenderResult {
  dom: HTMLElement;
  contentDOM?: HTMLElement;
  update?: (node: { attrs: Record<string, unknown> }) => boolean | undefined;
}

describe("main block schema", () => {
  it("registers callout and equation block specs and inlineEquation content", () => {
    const blockSpecs = editorSchema.blockSpecs as unknown as Record<
      string,
      { config: { type: string } }
    >;
    expect(blockSpecs.callout?.config.type).toBe(calloutConfig.type);
    expect(blockSpecs.equation?.config.type).toBe(equationConfig.type);

    const inlineSpecs = editorSchema.inlineContentSpecs as unknown as Record<
      string,
      { config: { type: string } }
    >;
    expect(inlineSpecs.inlineEquation?.config.type).toBe(inlineEquationConfig.type);
  });
});

describe("safe main block rendering", () => {
  it("renders callout icon as text, updates it on prop changes and never injects HTML", () => {
    const render = calloutSpec.implementation.render as unknown as (
      block: { type: string; props: Record<string, unknown> },
      editor: unknown,
    ) => CalloutRenderResult;
    const rendered = render.call(
      { blockContentDOMAttributes: {}, propSchema: calloutConfig.propSchema },
      { type: "callout", props: { icon: "<img src=x onerror=alert(1)>" } },
      {},
    );
    const callout = rendered.dom.querySelector<HTMLElement>(".oo-callout");
    expect(callout).not.toBeNull();
    expect(callout?.className).toBe("oo-callout");
    expect(callout?.getAttribute("role")).toBe("note");
    expect(callout?.getAttribute("aria-label")).toBe("Callout");
    const icon = rendered.dom.querySelector(".oo-callout-icon");
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
    expect(icon?.textContent).toBe("<img src=x onerror=alert(1)>");
    expect(rendered.dom.querySelector("img")).toBeNull();
    expect(rendered.contentDOM?.className).toContain("oo-callout-content");

    expect(rendered.update?.({ attrs: { icon: "⚠️" } })).toBe(true);
    expect(icon?.textContent).toBe("⚠️");
    rendered.update?.({ attrs: {} });
    expect(icon?.textContent).toBe("💡");
  });

  it("renders equation and inline equation text safely without HTML elements", () => {
    const renderEquation = equationSpec.implementation.render as unknown as (
      block: { type: string; props: Record<string, unknown> },
      editor: unknown,
    ) => { dom: HTMLElement; contentDOM?: HTMLElement };
    const equation = renderEquation.call(
      { blockContentDOMAttributes: {}, propSchema: equationConfig.propSchema },
      { type: "equation", props: {} },
      {},
    );
    const equationDom = equation.dom.querySelector<HTMLElement>(".oo-equation");
    expect(equationDom).not.toBeNull();
    expect(equationDom?.className).toBe("oo-equation");
    expect(equationDom?.getAttribute("role")).toBe("math");
    expect(equationDom?.getAttribute("aria-label")).toBe("Equation");
    expect(equation.contentDOM?.className).toContain("oo-equation-content");

    const renderInline = inlineEquationSpec.implementation.render as unknown as (
      content: { type: string; props: Record<string, unknown> },
      editor: unknown,
      context: { pmSchema: unknown },
    ) => { dom: HTMLElement };
    const pmSchema = getHeadlessEditor().pmSchema;
    const inline = renderInline.call(
      { blockContentDOMAttributes: {} },
      { type: "inlineEquation", props: { formula: "<b>x</b>" } },
      {},
      { pmSchema },
    );
    const inlineDom = inline.dom.classList.contains("oo-inline-equation")
      ? inline.dom
      : inline.dom.querySelector<HTMLElement>(".oo-inline-equation");
    expect(inlineDom).not.toBeNull();
    expect(inlineDom?.className).toBe("oo-inline-equation");
    expect(inlineDom?.getAttribute("role")).toBe("math");
    expect(inlineDom?.getAttribute("aria-label")).toBe("Inline equation");
    expect(inlineDom?.textContent).toBe("<b>x</b>");
    expect(inline.dom.querySelector("b")).toBeNull();
    const emptyInline = renderInline.call(
      {},
      { type: "inlineEquation", props: {} },
      {},
      { pmSchema },
    );
    const emptyDom = emptyInline.dom.classList.contains("oo-inline-equation")
      ? emptyInline.dom
      : emptyInline.dom.querySelector<HTMLElement>(".oo-inline-equation");
    expect(emptyDom?.textContent).toBe("");
  });
});

describe("main block Yjs round trip and projection", () => {
  it("round-trips callout, equation and inline equation preserving ids, props, content and children", () => {
    const calloutId = id();
    const childId = id();
    const equationId = id();
    const paragraphId = id();
    const source: EditorPartialBlock[] = [
      {
        id: calloutId,
        type: "callout",
        props: { icon: "⚠️" },
        content: "Remember this",
        children: [{ id: childId, type: "paragraph", content: "child text", children: [] }],
      },
      { id: equationId, type: "equation", content: "E = mc^2" },
      {
        id: paragraphId,
        type: "paragraph",
        content: [
          { type: "text", text: "before ", styles: {} },
          { type: "inlineEquation", props: { formula: "a^2 + b^2 = c^2" } },
          { type: "text", text: " after", styles: {} },
        ],
      },
    ];

    const doc = blocksToYDoc(source);
    try {
      const blocks = yDocToBlocks(doc);
      expect(blocks.map((block) => block.id)).toEqual([calloutId, equationId, paragraphId]);
      const callout = mustBlock(blocks, 0);
      expect(callout.type).toBe("callout");
      expect(callout.props).toEqual({ icon: "⚠️" });
      expect(callout.content).toEqual([{ type: "text", text: "Remember this", styles: {} }]);
      expect(callout.children.map((child) => child.id)).toEqual([childId]);

      const equation = mustBlock(blocks, 1);
      expect(equation.type).toBe("equation");
      expect(equation.props).toEqual({});
      expect(equation.content).toEqual([{ type: "text", text: "E = mc^2", styles: {} }]);

      const paragraph = mustBlock(blocks, 2);
      expect(paragraph.type).toBe("paragraph");
      expect(paragraph.content).toEqual([
        { type: "text", text: "before ", styles: {} },
        { type: "inlineEquation", props: { formula: "a^2 + b^2 = c^2" } },
        { type: "text", text: " after", styles: {} },
      ]);

      const rows = projectBlocks(doc);
      expect(rows.map((row) => row.type)).toEqual([
        "callout",
        "paragraph",
        "equation",
        "paragraph",
      ]);
      const calloutRow = rows[0];
      expect(calloutRow).toMatchObject({
        id: calloutId,
        parentBlockId: null,
        position: 0,
        type: "callout",
        plainText: "Remember this",
        hasChildren: true,
      });
      expect(calloutRow?.data.props).toEqual({ icon: "⚠️" });
      expect(calloutRow?.data.content).toEqual([
        { type: "text", text: "Remember this", styles: {} },
      ]);
      expect(rows[1]).toMatchObject({
        id: childId,
        parentBlockId: calloutId,
        position: 0,
        plainText: "child text",
        hasChildren: false,
      });
      expect(rows[2]).toMatchObject({
        id: equationId,
        type: "equation",
        plainText: "E = mc^2",
        hasChildren: false,
      });
      expect(rows[2]?.data.props).toEqual({});
      expect(rows[3]).toMatchObject({
        id: paragraphId,
        type: "paragraph",
        plainText: "before a^2 + b^2 = c^2 after",
      });
    } finally {
      doc.destroy();
    }
  });

  it("projects missing inline equation props safely and ignores unknown Yjs elements", () => {
    const doc = blocksToYDoc([
      {
        type: "paragraph",
        content: [{ type: "inlineEquation", props: {} }],
      } as unknown as EditorPartialBlock,
    ]);
    try {
      const blocks = yDocToBlocks(doc);
      expect(mustBlock(blocks, 0).content).toEqual([
        { type: "inlineEquation", props: { formula: "" } },
      ]);
      expect(projectBlocks(doc)[0]?.plainText).toBe("");
    } finally {
      doc.destroy();
    }

    const corrupted = newDoc();
    try {
      corrupted.transact(() => {
        const unknown = new Y.XmlElement("unknownElement");
        unknown.insert(0, [new Y.XmlText("mystery")]);
        corrupted.getXmlFragment(DOCUMENT_FRAGMENT).insert(0, [unknown]);
      });
      expect(() => projectBlocks(corrupted)).not.toThrow();
      expect(() => yDocToBlocks(corrupted)).not.toThrow();
    } finally {
      corrupted.destroy();
    }
  });

  it("sanitizes NUL and unpaired surrogates in callout, equation and inline props and content", () => {
    const doc = newDoc();
    try {
      const [callout] = insertBlocks(
        doc,
        [
          {
            type: "callout",
            props: { icon: "💡\u0000\ud800" },
            content: "He\u0000llo\udc00",
          },
          { type: "equation", content: "x\u0000 = \ud800 1" },
          {
            type: "paragraph",
            content: [{ type: "inlineEquation", props: { formula: "a\u0000 + \ud800b" } }],
          },
        ],
        {},
        "test",
      );
      const rows = projectBlocks(doc);
      const calloutRow = rows.find((row) => row.id === callout?.id);
      expect(calloutRow?.data.props).toEqual({ icon: "💡" });
      expect(calloutRow?.plainText).toBe("Hello");
      expect(JSON.stringify(calloutRow?.data)).not.toContain("\\u0000");
      expect(JSON.stringify(calloutRow?.data)).not.toContain("\\ud800");

      const equationRow = rows.find((row) => row.type === "equation");
      expect(equationRow?.plainText).toBe("x =  1");
      const inlineRow = rows.find((row) => row.plainText.includes("a + b"));
      expect(inlineRow?.plainText).toBe("a + b");
    } finally {
      doc.destroy();
    }
  });
});

describe("main block mutations and repair", () => {
  it("inserts, updates, converts and removes callout and equation blocks", () => {
    const doc = newDoc();
    try {
      const [callout] = insertBlocks(
        doc,
        [
          {
            type: "callout",
            props: { icon: "📌" },
            content: "note",
            children: [{ type: "paragraph", content: "child" }],
          },
          { type: "equation", content: "a^2 + b^2 = c^2" },
          {
            type: "paragraph",
            content: "convert me",
            children: [{ type: "paragraph", content: "kept child" }],
          },
        ],
        {},
        "test",
      );
      if (!callout) throw new Error("callout was not inserted");
      const childId = callout.children[0]?.id;
      if (!childId) throw new Error("callout child missing");
      const rows = projectBlocks(doc);
      const equationRow = rows.find((row) => row.type === "equation");
      const equationId = equationRow?.id ?? "";
      const paragraphId = rows.find((row) => row.plainText === "convert me")?.id ?? "";

      const updatedCallout = updateBlock(
        doc,
        callout.id,
        { props: { icon: "✅" }, content: "updated note" },
        "test",
      );
      expect(updatedCallout.type).toBe("callout");
      expect(updatedCallout.props).toMatchObject({ icon: "✅" });
      expect(updatedCallout.children.map((child) => child.id)).toEqual([childId]);

      const updatedEquation = updateBlock(doc, equationId, { content: "x = 1" }, "test");
      expect(updatedEquation.type).toBe("equation");
      expect(updatedEquation.content).toEqual([{ type: "text", text: "x = 1", styles: {} }]);

      const convertedToCallout = updateBlock(
        doc,
        paragraphId,
        { type: "callout", props: { icon: "🔔" } },
        "test",
      );
      expect(convertedToCallout.type).toBe("callout");
      expect(convertedToCallout.props).toMatchObject({ icon: "🔔" });
      expect(convertedToCallout.children.map((child) => child.type)).toEqual(["paragraph"]);
      expect(convertedToCallout.children[0]?.content).toEqual([
        { type: "text", text: "kept child", styles: {} },
      ]);

      const convertedToEquation = updateBlock(
        doc,
        paragraphId,
        { type: "equation", content: "y = 2" },
        "test",
      );
      expect(convertedToEquation.type).toBe("equation");
      expect(convertedToEquation.props).toEqual({});
      expect(convertedToEquation.children.map((child) => child.id)).toEqual(
        convertedToCallout.children.map((child) => child.id),
      );

      removeBlock(doc, childId, "test");
      const afterRemove = projectBlocks(doc);
      expect(afterRemove.some((row) => row.id === childId)).toBe(false);
      expect(afterRemove.find((row) => row.id === callout.id)?.hasChildren).toBe(false);

      expect(() =>
        insertBlocks(
          doc,
          [
            {
              type: "callout",
              props: { icon: 42 as unknown as string },
            },
          ],
          {},
          "test",
        ),
      ).toThrow(InvalidBlockError);
    } finally {
      doc.destroy();
    }
  });

  it("leaves healthy callout and equation blocks untouched under merge repair and reads them safely", () => {
    const doc = blocksToYDoc([
      {
        id: id(),
        type: "callout",
        props: { icon: "💡" },
        content: "healthy",
        children: [{ id: id(), type: "paragraph", content: "child" }],
      },
      { id: id(), type: "equation", content: "a = b" },
      {
        id: id(),
        type: "paragraph",
        content: [
          { type: "text", text: "inline ", styles: {} },
          { type: "inlineEquation", props: { formula: "x^2" } },
        ],
      },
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

      const blocks = yDocToBlocks(doc);
      expect(blocks.map((block) => block.type)).toEqual(["callout", "equation", "paragraph"]);
      expect(updates).toBe(0);

      const rows = projectBlocks(doc);
      expect(rows.find((row) => row.type === "callout")?.plainText).toBe("healthy");
      expect(rows.find((row) => row.type === "equation")?.plainText).toBe("a = b");
      expect(
        rows.find((row) => row.type === "paragraph" && row.plainText.includes("inline"))?.plainText,
      ).toBe("inline x^2");
      expect(updates).toBe(0);

      stop();
      doc.off("update", listener);
    } finally {
      doc.destroy();
    }
  });
});
