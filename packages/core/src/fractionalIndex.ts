import { PageValidationError } from "./pageErrors.js";

/**
 * Fractional indexing over a 62-character alphabet ordered by ASCII/byte value:
 * digits, then uppercase letters, then lowercase letters (`COLLATE "C"` order
 * matches JavaScript `<`/`>` code-unit comparison for these characters).
 *
 * Keys are non-empty strings of alphabet characters. The lexicographic order
 * of strings (where a shorter prefix is smaller) defines document order.
 *
 * The algorithm is the standard base-62 midpoint/fractional approach:
 * - Both bounds `null`: return the middle digit (`"V"`), a deterministic short
 *   initial key.
 * - Append (`after === null`): increment the last digit that is not the maximum
 *   (dropping any suffix of maximum digits), or append the middle digit when
 *   every digit is the maximum. This keeps keys short as items are appended.
 * - Prepend (`before === null`): find the first position whose digit can be
 *   reduced, halving the digit (and using `"0" + middle digit` when only one
 *   digit remains below it). Keys of all minimum digits fall back to the
 *   shorter prefix (`"0"` is the absolute minimum; prepending before `"0"`
 *   throws a typed validation error instead of producing an invalid key).
 * - Between bounds: take the common prefix and the first differing digits; pick
 *   a digit strictly between them, or extend a bound with a middle digit when
 *   the digits are adjacent. Prefix relationships are handled by appending a
 *   reduced digit (or a zero plus a middle digit) to the shorter key.
 *
 * Every generated pair keeps room for another insertion, so repeated midpoint
 * insertion between the same pair stays strictly ordered, unique and only
 * grows the key by a few characters per step. Bounds that have no key between
 * them (adjacent keys) and invalid bounds are rejected with
 * `PageValidationError`.
 */
export const FRACTIONAL_INDEX_ALPHABET =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

const BASE = FRACTIONAL_INDEX_ALPHABET.length;
/** Middle digit index (31) used for initial keys and extension digits. */
const MIDDLE_INDEX = Math.floor(BASE / 2);
const MIDDLE_DIGIT = FRACTIONAL_INDEX_ALPHABET[MIDDLE_INDEX] as string;
const MIN_DIGIT_INDEX = 0;
const MAX_DIGIT_INDEX = BASE - 1;

function validateKey(value: unknown, label: string): string | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new PageValidationError(`${label} position must be a string or null.`);
  }
  if (value.length === 0) {
    throw new PageValidationError(`${label} position must not be empty.`);
  }
  for (let index = 0; index < value.length; index += 1) {
    if (FRACTIONAL_INDEX_ALPHABET.indexOf(value[index] as string) === -1) {
      throw new PageValidationError(`${label} position must use only base-62 index characters.`);
    }
  }
  return value;
}

function digitAt(key: string, index: number): number {
  const char = key[index];
  if (char === undefined) {
    throw new PageValidationError("Position index is out of range.");
  }
  const value = FRACTIONAL_INDEX_ALPHABET.indexOf(char);
  if (value === -1) {
    throw new PageValidationError("Position must use only base-62 index characters.");
  }
  return value;
}

/** Returns a key strictly greater than `key` with room for further insertions. */
function keyAfter(key: string): string {
  for (let index = key.length - 1; index >= 0; index -= 1) {
    const digit = digitAt(key, index);
    if (digit < MAX_DIGIT_INDEX) {
      return key.slice(0, index) + (FRACTIONAL_INDEX_ALPHABET[digit + 1] as string);
    }
  }
  return key + MIDDLE_DIGIT;
}

/** Returns a key strictly less than `key`, or throws at the absolute minimum. */
function keyBefore(key: string): string {
  for (let index = 0; index < key.length; index += 1) {
    const digit = digitAt(key, index);
    if (digit > MIN_DIGIT_INDEX) {
      const prefix = key.slice(0, index);
      if (digit === 1) {
        return `${prefix}0${MIDDLE_DIGIT}`;
      }
      return prefix + (FRACTIONAL_INDEX_ALPHABET[Math.floor(digit / 2)] as string);
    }
  }
  if (key.length > 1) {
    // All digits are the minimum; the shorter prefix is a smaller valid key.
    return key.slice(0, -1);
  }
  throw new PageValidationError("Cannot create a position before the minimum position.");
}

/** Returns a key strictly between valid `before` and `after` (`before < after`). */
function keyBetween(before: string, after: string): string {
  if (after.startsWith(before)) {
    const rest = after.slice(before.length);
    if (rest.length === 0) {
      throw new PageValidationError("Position bounds must be strictly ordered.");
    }
    const first = digitAt(rest, 0);
    if (first >= 2) {
      return before + (FRACTIONAL_INDEX_ALPHABET[Math.floor(first / 2)] as string);
    }
    if (first === 1) {
      return `${before}0${MIDDLE_DIGIT}`;
    }
    // `rest` starts with the minimum digit; look for the first non-minimum digit.
    let nonMinimum = -1;
    for (let index = 0; index < rest.length; index += 1) {
      if (digitAt(rest, index) > MIN_DIGIT_INDEX) {
        nonMinimum = index;
        break;
      }
    }
    if (nonMinimum === -1) {
      // `after` is `before` followed by zero digits. With one zero digit they
      // are adjacent and no key exists; otherwise return a shorter zero suffix.
      if (rest.length === 1) {
        throw new PageValidationError("Position bounds have no valid key between them.");
      }
      const zeroCount = Math.max(1, Math.min(rest.length - 1, Math.floor(rest.length / 2)));
      return before + "0".repeat(zeroCount);
    }
    const digit = digitAt(rest, nonMinimum);
    const prefix = before + rest.slice(0, nonMinimum);
    if (digit >= 2) {
      return prefix + (FRACTIONAL_INDEX_ALPHABET[Math.floor(digit / 2)] as string);
    }
    return `${prefix}0${MIDDLE_DIGIT}`;
  }

  let index = 0;
  while (index < before.length && index < after.length && before[index] === after[index]) {
    index += 1;
  }
  if (index >= before.length || index >= after.length) {
    throw new PageValidationError("Position bounds must be strictly ordered.");
  }
  const beforeDigit = digitAt(before, index);
  const afterDigit = digitAt(after, index);
  if (beforeDigit >= afterDigit) {
    throw new PageValidationError("Position bounds must be strictly ordered.");
  }
  if (afterDigit - beforeDigit >= 2) {
    const middleDigit = beforeDigit + Math.floor((afterDigit - beforeDigit) / 2);
    return before.slice(0, index) + (FRACTIONAL_INDEX_ALPHABET[middleDigit] as string);
  }
  // Adjacent differing digits: extending `before` stays below `after`.
  return before + MIDDLE_DIGIT;
}

/**
 * Returns a fractional position key for an item between `before` and `after`.
 * `null` means an open end; `before >= after` or invalid keys throw
 * `PageValidationError`.
 */
export function fractionalIndexBetween(before: string | null, after: string | null): string {
  const lower = validateKey(before, "Before");
  const upper = validateKey(after, "After");
  if (lower === null && upper === null) {
    return MIDDLE_DIGIT;
  }
  if (lower === null) {
    return keyBefore(upper as string);
  }
  if (upper === null) {
    return keyAfter(lower);
  }
  if (!(lower < upper)) {
    throw new PageValidationError("Position bounds must be strictly ordered.");
  }
  return keyBetween(lower, upper);
}
