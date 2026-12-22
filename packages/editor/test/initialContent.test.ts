import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createInitialPageContent, projectBlocks } from "../src/index.js";

const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("createInitialPageContent", () => {
  it("returns a non-empty state and one empty paragraph projection", () => {
    const { state, blocks } = createInitialPageContent();

    expect(state).toBeInstanceOf(Uint8Array);
    expect(state.length).toBeGreaterThan(0);
    expect(blocks).toHaveLength(1);

    const block = blocks[0];
    expect(block).toBeDefined();
    if (block === undefined) {
      throw new Error("expected one initial block");
    }
    expect(block.id).toMatch(UUID_V4_PATTERN);
    expect(block.parentBlockId).toBeNull();
    expect(block.position).toBe(0);
    expect(block.type).toBe("paragraph");
    expect(block.plainText).toBe("");
    expect(block.hasChildren).toBe(false);
    expect(block.data).toEqual({
      props: {
        backgroundColor: "default",
        textColor: "default",
        textAlignment: "left",
      },
      content: [],
    });
  });

  it("projects the same blocks from the returned state", () => {
    const { state, blocks } = createInitialPageContent();
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, state);
      const projected = projectBlocks(doc);
      expect(projected).toEqual(blocks);
      expect(projected).toHaveLength(1);
      expect(projected[0]?.id).toBe(blocks[0]?.id);
    } finally {
      doc.destroy();
    }
  });

  it("creates independent blocks on each call", () => {
    const first = createInitialPageContent();
    const second = createInitialPageContent();

    expect(first.blocks).toHaveLength(1);
    expect(second.blocks).toHaveLength(1);
    const firstId = first.blocks[0]?.id;
    const secondId = second.blocks[0]?.id;
    expect(firstId).toMatch(UUID_V4_PATTERN);
    expect(secondId).toMatch(UUID_V4_PATTERN);
    expect(firstId).not.toBe(secondId);
  });
});
