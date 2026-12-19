const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNDASHED_UUID_PATTERN = /^[0-9a-f]{32}$/i;

/** Returns the canonical (lowercase, dashed) form of a UUID, or null. */
export function canonicalUuid(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  if (UUID_PATTERN.test(value)) {
    return value.toLowerCase();
  }
  if (UNDASHED_UUID_PATTERN.test(value)) {
    const hex = value.toLowerCase();
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  }
  return null;
}

/**
 * Generates a random UUID v4 with `crypto.getRandomValues`. Unlike
 * `crypto.randomUUID`, `getRandomValues` is available on plain-HTTP LAN
 * addresses.
 */
export function newUuid(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Builds a UUID whose value depends only on the seed. Used for replacement
 * blocks so replicas that repair the same conflict pick the same id.
 */
export function deterministicUuid(seed: string): string {
  const hash = (salt: number): number => {
    let value = (2166136261 ^ salt) >>> 0;
    for (let index = 0; index < seed.length; index += 1) {
      value ^= seed.charCodeAt(index);
      value = Math.imul(value, 16777619);
    }
    value ^= value >>> 16;
    value = Math.imul(value, 2246822507);
    value ^= value >>> 13;
    value = Math.imul(value, 3266489909);
    value ^= value >>> 16;
    return value >>> 0;
  };
  const bytes = new Uint8Array(16);
  const words = [hash(0), hash(0x9e3779b9), hash(0x85ebca6b), hash(0xc2b2ae35)];
  for (let index = 0; index < 4; index += 1) {
    const word = words[index] ?? 0;
    bytes[index * 4] = word & 0xff;
    bytes[index * 4 + 1] = (word >>> 8) & 0xff;
    bytes[index * 4 + 2] = (word >>> 16) & 0xff;
    bytes[index * 4 + 3] = (word >>> 24) & 0xff;
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
