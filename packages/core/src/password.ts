import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { AuthValidationError } from "./errors.js";

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 200;

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SALT_BYTES = 16;
const KEY_BYTES = 64;
const VERSION = "1";
const B64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
// Basic shape check: non-whitespace local part, '@', domain with a dot.
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function deriveKey(
  password: string,
  salt: Buffer,
  N: number,
  r: number,
  p: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEY_BYTES, { N, r, p }, (error, derivedKey) => {
      if (error !== null) {
        reject(error);
        return;
      }
      resolve(derivedKey);
    });
  });
}

/** Hashes a password with scrypt and a fresh random salt. */
export async function hashPassword(password: string): Promise<string> {
  if (
    typeof password !== "string" ||
    password.length < PASSWORD_MIN_LENGTH ||
    password.length > PASSWORD_MAX_LENGTH
  ) {
    throw new AuthValidationError(
      "invalid_password",
      `Password must be ${PASSWORD_MIN_LENGTH}-${PASSWORD_MAX_LENGTH} characters.`,
    );
  }
  const salt = randomBytes(SALT_BYTES);
  const key = await deriveKey(password, salt, SCRYPT_N, SCRYPT_R, SCRYPT_P);
  return [
    "scrypt",
    VERSION,
    String(SCRYPT_N),
    String(SCRYPT_R),
    String(SCRYPT_P),
    salt.toString("base64url"),
    key.toString("base64url"),
  ].join("$");
}

/**
 * Verifies a password against a stored scrypt hash. Returns false (never throws)
 * for malformed or unknown-version hashes and out-of-range password inputs.
 */
export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  try {
    if (typeof password !== "string" || password.length < 1 || password.length > 200) {
      return false;
    }
    if (typeof hash !== "string") {
      return false;
    }
    const parts = hash.split("$");
    if (parts.length !== 7) {
      return false;
    }
    const [scheme, version, nRaw, rRaw, pRaw, saltRaw, keyRaw] = parts;
    if (
      scheme !== "scrypt" ||
      version !== VERSION ||
      nRaw !== String(SCRYPT_N) ||
      rRaw !== String(SCRYPT_R) ||
      pRaw !== String(SCRYPT_P) ||
      saltRaw === undefined ||
      keyRaw === undefined ||
      !B64URL_PATTERN.test(saltRaw) ||
      !B64URL_PATTERN.test(keyRaw)
    ) {
      return false;
    }
    const salt = Buffer.from(saltRaw, "base64url");
    const expected = Buffer.from(keyRaw, "base64url");
    if (salt.length !== SALT_BYTES || expected.length !== KEY_BYTES) {
      return false;
    }
    const derived = await deriveKey(password, salt, SCRYPT_N, SCRYPT_R, SCRYPT_P);
    return derived.length === expected.length && timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** Trims, lowercases and validates an email address. */
export function normalizeEmail(email: string): string {
  if (typeof email !== "string") {
    throw new AuthValidationError("invalid_email", "Enter a valid email address.");
  }
  const normalized = email.trim().toLowerCase();
  if (
    normalized.length > 254 ||
    !EMAIL_PATTERN.test(normalized) ||
    hasControlCharacters(normalized)
  ) {
    throw new AuthValidationError("invalid_email", "Enter a valid email address.");
  }
  return normalized;
}
