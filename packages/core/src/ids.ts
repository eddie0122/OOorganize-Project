import { randomUUID } from "node:crypto";

const DASHED_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNDASHED_UUID_PATTERN = /^[0-9a-f]{32}$/i;

export function newId(): string {
  return randomUUID();
}

export function parseId(input: string): string | null {
  if (DASHED_UUID_PATTERN.test(input)) {
    return input.toLowerCase();
  }
  if (UNDASHED_UUID_PATTERN.test(input)) {
    const hex = input.toLowerCase();
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  }
  return null;
}
