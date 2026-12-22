import { describe, expect, it } from "vitest";
import type { PageOptionsPatch } from "../src/pages/pageOptions.js";
import {
  mergePageOptions,
  pageCoverUrl,
  pageIconEmoji,
  readPageOptions,
} from "../src/pages/pageOptions.js";

describe("pageIconEmoji", () => {
  it("accepts canonical emoji objects and normalizes whitespace and controls", () => {
    expect(pageIconEmoji({ type: "emoji", emoji: "📄" })).toBe("📄");
    expect(pageIconEmoji({ type: "emoji", emoji: "  🚀  " })).toBe("🚀");
    expect(pageIconEmoji({ type: "emoji", emoji: "\u0000😀\u001F\u007F" })).toBe("😀");
    expect(pageIconEmoji({ type: "emoji", emoji: "a".repeat(32) })).toBe("a".repeat(32));
    expect(pageIconEmoji({ type: "emoji", emoji: "😀".repeat(16) })).toBe("😀".repeat(16));
  });

  it("rejects legacy, malformed, oversized and non-canonical icon values", () => {
    expect(pageIconEmoji({ type: "emoji", emoji: "a".repeat(33) })).toBeNull();
    expect(pageIconEmoji({ type: "emoji", emoji: "😀".repeat(17) })).toBeNull();
    expect(pageIconEmoji({ type: "emoji", emoji: "   " })).toBeNull();
    expect(pageIconEmoji({ type: "emoji", emoji: "\u0000\u001F\u007F" })).toBeNull();
    expect(pageIconEmoji({ type: "emoji", emoji: 42 })).toBeNull();
    expect(pageIconEmoji({ type: "emoji" })).toBeNull();
    expect(pageIconEmoji({ type: "other", emoji: "📄" })).toBeNull();
    expect(pageIconEmoji({ emoji: "📄" })).toBeNull();
    expect(pageIconEmoji({ bad: true })).toBeNull();
    expect(pageIconEmoji("📄")).toBeNull();
    expect(pageIconEmoji(["📄"])).toBeNull();
    expect(pageIconEmoji(null)).toBeNull();
    expect(pageIconEmoji(undefined)).toBeNull();
    expect(pageIconEmoji(123)).toBeNull();
    const inherited = Object.create({ type: "emoji", emoji: "📄" }) as unknown;
    expect(pageIconEmoji(inherited)).toBeNull();
  });
});

describe("pageCoverUrl", () => {
  it("accepts canonical internal file cover URLs", () => {
    expect(pageCoverUrl({ type: "file", fileId: "file-1", url: "/api/files/file-1" })).toBe(
      "/api/files/file-1",
    );
    expect(
      pageCoverUrl({
        type: "file",
        fileId: "abc-123",
        url: "/api/files/file%2D1",
      }),
    ).toBe("/api/files/file%2D1");
  });

  it("rejects malformed, external, traversal, query and unsafe cover URLs", () => {
    const base = { type: "file", fileId: "file-1" };
    const unsafeUrls = [
      "",
      "/api/files/",
      "/api/files",
      "/api/files//file-1",
      "/api/files/../secret",
      "/api/files/..",
      "/api/files/.",
      "/api/files/a/../b",
      "/api/files/%2E%2E/secret",
      "/api/files/a%2Fb",
      "/api/files/a?token=secret",
      "/api/files/a#hash",
      "/api/files/a b",
      "/api/files/a\\b",
      "/api/files/a\u0000b",
      "/api/files/a%00b",
      "/api/files/%ZZ",
      "//evil.example/api/files/a",
      "https://evil.example/api/files/a",
      "javascript:alert(1)",
      `/api/files/${"a".repeat(2050)}`,
    ];
    for (const url of unsafeUrls) {
      expect(pageCoverUrl({ ...base, url })).toBeNull();
    }
    expect(pageCoverUrl({ type: "file", fileId: "   ", url: "/api/files/a" })).toBeNull();
    expect(pageCoverUrl({ type: "file", fileId: 42, url: "/api/files/a" })).toBeNull();
    expect(pageCoverUrl({ type: "upload", fileId: "file-1", url: "/api/files/a" })).toBeNull();
    expect(pageCoverUrl({ type: "file", url: "/api/files/a" })).toBeNull();
    expect(pageCoverUrl({ type: "file", fileId: "file-1" })).toBeNull();
    expect(pageCoverUrl("📄")).toBeNull();
    expect(pageCoverUrl(null)).toBeNull();
    expect(pageCoverUrl(["/api/files/a"])).toBeNull();
  });
});

describe("readPageOptions", () => {
  it("returns safe defaults for non-record and malformed properties", () => {
    expect(readPageOptions(null)).toEqual({ fullWidth: false, smallText: false, font: "default" });
    expect(readPageOptions(undefined)).toEqual({
      fullWidth: false,
      smallText: false,
      font: "default",
    });
    expect(readPageOptions("x")).toEqual({ fullWidth: false, smallText: false, font: "default" });
    expect(readPageOptions([])).toEqual({ fullWidth: false, smallText: false, font: "default" });
    expect(readPageOptions({ fullWidth: "true", smallText: 1, font: "Comic" })).toEqual({
      fullWidth: false,
      smallText: false,
      font: "default",
    });
    expect(readPageOptions({ fullWidth: 1, smallText: null, font: 42 })).toEqual({
      fullWidth: false,
      smallText: false,
      font: "default",
    });
  });

  it("reads canonical own values only", () => {
    expect(readPageOptions({ fullWidth: true, smallText: true, font: "serif" })).toEqual({
      fullWidth: true,
      smallText: true,
      font: "serif",
    });
    expect(readPageOptions({ fullWidth: false, smallText: false, font: "mono" })).toEqual({
      fullWidth: false,
      smallText: false,
      font: "mono",
    });
    expect(readPageOptions({ fullWidth: true, font: "mono" })).toEqual({
      fullWidth: true,
      smallText: false,
      font: "mono",
    });
    const inherited = Object.create({
      fullWidth: true,
      smallText: true,
      font: "serif",
    }) as unknown;
    expect(readPageOptions(inherited)).toEqual({
      fullWidth: false,
      smallText: false,
      font: "default",
    });
  });
});

describe("mergePageOptions", () => {
  it("preserves unrelated and nested keys while updating normalized option keys", () => {
    const nested = { a: 1 };
    const stored = { custom: "keep", nested, fullWidth: true, font: "serif" };
    const snapshot = JSON.stringify(stored);
    const merged = mergePageOptions(stored, { smallText: true });
    expect(merged).toEqual({
      custom: "keep",
      nested: { a: 1 },
      fullWidth: true,
      smallText: true,
      font: "serif",
    });
    expect(merged.nested).toBe(nested);
    expect(JSON.stringify(stored)).toBe(snapshot);
    expect(merged).not.toBe(stored);
  });

  it("normalizes invalid stored values and ignores invalid patch fields", () => {
    const stored = { fullWidth: "yes", smallText: 1, font: "weird", keep: true };
    const merged = mergePageOptions(stored, { fullWidth: true });
    expect(merged).toEqual({
      fullWidth: true,
      smallText: false,
      font: "default",
      keep: true,
    });
    const bypass = { fullWidth: "no", smallText: 0, font: "comic" } as unknown as PageOptionsPatch;
    expect(mergePageOptions(stored, bypass)).toEqual({
      fullWidth: false,
      smallText: false,
      font: "default",
      keep: true,
    });
  });

  it("starts from an empty object for non-record properties and keeps partial updates", () => {
    expect(mergePageOptions(null, { font: "mono" })).toEqual({
      fullWidth: false,
      smallText: false,
      font: "mono",
    });
    expect(mergePageOptions(["a"], { fullWidth: true })).toEqual({
      fullWidth: true,
      smallText: false,
      font: "default",
    });
    expect(mergePageOptions({ fullWidth: true, font: "serif" }, { font: "default" })).toEqual({
      fullWidth: true,
      smallText: false,
      font: "default",
    });
  });
});
