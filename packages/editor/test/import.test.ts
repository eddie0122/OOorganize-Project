import { describe, expect, it } from "vitest";

describe("plain Node import", () => {
  it("imports the package with no window or document defined", async () => {
    expect(typeof window).toBe("undefined");
    expect(typeof document).toBe("undefined");

    const editor = await import("../src/index.js");

    expect(editor.editorSchema).toBeDefined();
    expect(editor.DOCUMENT_FRAGMENT).toBe("document");
    expect(typeof editor.blocksToYDoc).toBe("function");
    expect(typeof editor.yDocToBlocks).toBe("function");
    expect(typeof window).toBe("undefined");
    expect(typeof document).toBe("undefined");
  });
});
