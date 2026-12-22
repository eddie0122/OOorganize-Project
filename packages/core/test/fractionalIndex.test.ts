import {
  FRACTIONAL_INDEX_ALPHABET,
  fractionalIndexBetween,
  PageValidationError,
} from "@ooorganize/core";
import { describe, expect, it } from "vitest";

const KEY_PATTERN = /^[0-9A-Za-z]+$/;

function compareBytes(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function expectByteOrder(left: string, right: string): void {
  expect(left < right).toBe(compareBytes(left, right) < 0);
}

describe("fractionalIndexBetween", () => {
  it("returns a deterministic short initial key when both bounds are null", () => {
    const first = fractionalIndexBetween(null, null);
    const second = fractionalIndexBetween(null, null);

    expect(first).toBe(second);
    expect(first.length).toBeGreaterThan(0);
    expect(first).toMatch(KEY_PATTERN);
    expect(FRACTIONAL_INDEX_ALPHABET).toContain(first);
  });

  it("appends strictly increasing keys after the max bound", () => {
    let previous = fractionalIndexBetween(null, null);
    const keys = new Set<string>([previous]);

    for (let iteration = 0; iteration < 100; iteration += 1) {
      const next = fractionalIndexBetween(previous, null);
      expect(next).toMatch(KEY_PATTERN);
      expect(next > previous).toBe(true);
      expectByteOrder(previous, next);
      expect(keys.has(next)).toBe(false);
      keys.add(next);
      previous = next;
    }

    expect(previous.length).toBeLessThan(20);
  });

  it("prepends strictly decreasing keys before the min bound and rejects the absolute minimum", () => {
    let following = fractionalIndexBetween(null, null);
    const keys = new Set<string>([following]);

    for (let iteration = 0; iteration < 100; iteration += 1) {
      const previous = fractionalIndexBetween(null, following);
      expect(previous).toMatch(KEY_PATTERN);
      expect(previous < following).toBe(true);
      expectByteOrder(previous, following);
      expect(keys.has(previous)).toBe(false);
      keys.add(previous);
      following = previous;
    }

    expect(() => fractionalIndexBetween(null, "0")).toThrow(PageValidationError);
    try {
      fractionalIndexBetween(null, "0");
    } catch (error) {
      expect(error).toBeInstanceOf(PageValidationError);
      expect((error as PageValidationError).code).toBe("page_validation_error");
    }
  });

  it("returns keys strictly between two bounds", () => {
    const lower = "1";
    const upper = "z";
    const key = fractionalIndexBetween(lower, upper);

    expect(key).toMatch(KEY_PATTERN);
    expect(lower < key).toBe(true);
    expect(key < upper).toBe(true);
    expectByteOrder(lower, key);
    expectByteOrder(key, upper);
  });

  it("keeps repeated midpoint insertions strictly ordered, unique and short", () => {
    const lower = fractionalIndexBetween(null, null);
    const upper = fractionalIndexBetween(lower, null);
    const keys = new Set<string>([lower, upper]);
    let previousKey = upper;

    for (let iteration = 0; iteration < 100; iteration += 1) {
      const inserted = fractionalIndexBetween(lower, previousKey);
      expect(inserted).toMatch(KEY_PATTERN);
      expect(lower < inserted).toBe(true);
      expect(inserted < previousKey).toBe(true);
      expect(lower < inserted && inserted < upper).toBe(true);
      expectByteOrder(lower, inserted);
      expectByteOrder(inserted, upper);
      expect(keys.has(inserted)).toBe(false);
      keys.add(inserted);
      previousKey = inserted;
    }

    expect(previousKey.length).toBeLessThan(200);
  });

  it("rejects invalid bounds with typed validation errors", () => {
    const invalidCalls: Array<() => string> = [
      () => fractionalIndexBetween("W", "V"),
      () => fractionalIndexBetween("V", "V"),
      () => fractionalIndexBetween("V", "F"),
      () => fractionalIndexBetween("", "V"),
      () => fractionalIndexBetween("V", ""),
      () => fractionalIndexBetween("V!", null),
      () => fractionalIndexBetween(null, "V "),
      () => fractionalIndexBetween(null, "-"),
      () => fractionalIndexBetween(123 as unknown as string, null),
      () => fractionalIndexBetween(null, {} as unknown as string),
      () => fractionalIndexBetween("V", 5 as unknown as string),
    ];

    for (const call of invalidCalls) {
      expect(call).toThrow(PageValidationError);
      try {
        call();
      } catch (error) {
        expect(error).toBeInstanceOf(PageValidationError);
        expect((error as PageValidationError).code).toBe("page_validation_error");
        expect((error as PageValidationError).name).toBe("PageValidationError");
      }
    }
  });

  it("is deterministic for the same bounds", () => {
    expect(fractionalIndexBetween(null, "V")).toBe(fractionalIndexBetween(null, "V"));
    expect(fractionalIndexBetween("V", null)).toBe(fractionalIndexBetween("V", null));
    expect(fractionalIndexBetween("V", "z")).toBe(fractionalIndexBetween("V", "z"));
    expect(fractionalIndexBetween("V", "Vz")).toBe(fractionalIndexBetween("V", "Vz"));
  });

  it("keeps JS string ordering consistent with byte ordering for generated keys", () => {
    const keys = ["0", "9", "A", "Z", "a", "z", fractionalIndexBetween(null, null)];
    for (const key of keys) {
      expectByteOrder(key, fractionalIndexBetween(key, null));
      expectByteOrder(key, "zzzz");
    }
  });
});
