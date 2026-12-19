/** Removes NUL and unpaired surrogate code units that text and JSONB columns cannot store. */
export function sanitizeText(value: string): string {
  let hasUnsafe = value.includes("\u0000");
  if (!hasUnsafe) {
    for (let index = 0; index < value.length; index += 1) {
      const code = value.charCodeAt(index);
      if (code >= 0xd800 && code <= 0xdfff) {
        hasUnsafe = true;
        break;
      }
    }
  }
  if (!hasUnsafe) {
    return value;
  }
  let result = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0) {
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += value[index] ?? "";
        result += value[index + 1] ?? "";
        index += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    result += value[index] ?? "";
  }
  return result;
}

/** Deeply applies {@link sanitizeText} to strings, arrays, object values and object keys. */
export function sanitizeValue<T>(value: T): T {
  if (typeof value === "string") {
    return sanitizeText(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item)) as T;
  }
  if (typeof value === "object" && value !== null) {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      result[sanitizeText(key)] = sanitizeValue(entry);
    }
    return result as T;
  }
  return value;
}
