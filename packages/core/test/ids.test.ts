import { newId, parseId } from "@ooorganize/core";
import { describe, expect, it } from "vitest";

const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("newId", () => {
  it("returns a lowercase dashed UUID v4", () => {
    expect(newId()).toMatch(UUID_V4_PATTERN);
  });

  it("returns a unique id for each of 1000 calls", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 1000; i += 1) {
      ids.add(newId());
    }
    expect(ids.size).toBe(1000);
  });
});

describe("parseId", () => {
  it("returns the lowercase dashed form of a dashed uuid", () => {
    expect(parseId("f47ac10b-58cc-4372-a567-0e02b2c3d479")).toBe(
      "f47ac10b-58cc-4372-a567-0e02b2c3d479",
    );
  });

  it("returns the dashed form of an undashed uuid", () => {
    expect(parseId("f47ac10b58cc4372a5670e02b2c3d479")).toBe(
      "f47ac10b-58cc-4372-a567-0e02b2c3d479",
    );
  });

  it("lowercases uppercase input", () => {
    expect(parseId("F47AC10B-58CC-4372-A567-0E02B2C3D479")).toBe(
      "f47ac10b-58cc-4372-a567-0e02b2c3d479",
    );
    expect(parseId("F47AC10B58CC4372A5670E02B2C3D479")).toBe(
      "f47ac10b-58cc-4372-a567-0e02b2c3d479",
    );
  });

  it("returns null for an empty string", () => {
    expect(parseId("")).toBeNull();
  });

  it("returns null when there are too few hex digits", () => {
    expect(parseId("f47ac10b-58cc-4372-a567-0e02b2c3d47")).toBeNull();
    expect(parseId("f47ac10b58cc4372a5670e02b2c3d47")).toBeNull();
  });

  it("returns null when there are too many hex digits", () => {
    expect(parseId("f47ac10b-58cc-4372-a567-0e02b2c3d4790")).toBeNull();
    expect(parseId("f47ac10b58cc4372a5670e02b2c3d4790")).toBeNull();
  });

  it("returns null for non-hex characters", () => {
    expect(parseId("f47ac10b-58cc-4372-a567-0e02b2c3d47z")).toBeNull();
    expect(parseId("z47ac10b58cc4372a5670e02b2c3d479")).toBeNull();
  });

  it("returns null for misplaced dashes", () => {
    expect(parseId("f47ac10b5-8cc4-372a-5670-e02b2c3d479")).toBeNull();
    expect(parseId("f47ac10b58cc-4372-a567-0e02b2c3-d479")).toBeNull();
  });

  it("returns null when the uuid is surrounded by whitespace", () => {
    expect(parseId(" f47ac10b-58cc-4372-a567-0e02b2c3d479 ")).toBeNull();
    expect(parseId("\nf47ac10b58cc4372a5670e02b2c3d479")).toBeNull();
  });
});
