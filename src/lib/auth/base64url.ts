import { randomBytes } from "crypto";

// @simplewebauthn/server v9 does not re-export ISO base64url helpers from the
// package root (esm/index.d.ts only exposes the ceremony functions, and
// deps.d.ts re-exports base64 from @hexagon/base64 under a different name).
// Persisted credential material is stored as base64url text, so the repository
// needs its own small, strict, tested codec rather than reaching into an
// unexported internal path.

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/;

/**
 * Encodes bytes as unpadded base64url.
 */
export function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64url");
}

/**
 * Decodes unpadded base64url, rejecting anything that is not canonical.
 *
 * Buffer's base64url decoder is deliberately lenient: it ignores characters
 * outside the alphabet and tolerates non-zero trailing bits. A credential ID or
 * public key that round-trips to a different string would let two distinct
 * stored values verify against one another, so the round-trip is checked and a
 * mismatch is an error rather than a silent reinterpretation.
 */
export function fromBase64Url(value: string): Uint8Array {
  if (typeof value !== "string" || !BASE64URL_PATTERN.test(value)) {
    throw new Error("Invalid base64url value");
  }
  const buffer = Buffer.from(value, "base64url");
  if (buffer.toString("base64url") !== value) {
    throw new Error("Non-canonical base64url value");
  }
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

/**
 * Returns `byteLength` cryptographically random bytes as base64url.
 */
export function randomBase64Url(byteLength: number): string {
  if (!Number.isInteger(byteLength) || byteLength <= 0) {
    throw new Error("byteLength must be a positive integer");
  }
  return randomBytes(byteLength).toString("base64url");
}

/**
 * True when the value decodes as canonical base64url.
 */
export function isBase64Url(value: unknown): value is string {
  if (typeof value !== "string" || !BASE64URL_PATTERN.test(value)) return false;
  try {
    return Buffer.from(value, "base64url").toString("base64url") === value;
  } catch {
    return false;
  }
}
