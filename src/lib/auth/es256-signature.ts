import { createHash, webcrypto } from "crypto";
import { toBase64Url } from "./base64url";

// ES256 assertion signature verification that does not depend on the pinned
// @simplewebauthn/server conversion.
//
// v9.0.3 turns an ASN.1 DER ECDSA signature into the raw r||s form WebCrypto
// requires by removing one leading zero byte and doing nothing else. A DER
// INTEGER is minimally encoded, so r or s is legitimately shorter than the
// 32-byte P-256 width whenever the value is below 2^248 — roughly one genuine
// signature in a hundred. Those signatures are reported as unverified even
// though they are valid, which would refuse about one real assertion in ninety
// and lock an operator out of step-up elevation at random.
//
// Everything here is consulted only after the library has already accepted the
// challenge, origin, RP ID, user-verification flag and counter rules, so it
// re-checks the single thing the library gets wrong and can never widen what a
// ceremony accepts. It refuses anything it cannot parse rather than guessing.

const P256_COORDINATE_BYTES = 32;
const COSE_KTY = 1;
const COSE_ALG = 3;
const COSE_CRV = -1;
const COSE_X = -2;
const COSE_Y = -3;
const COSE_KTY_EC2 = 2;
const COSE_CRV_P256 = 1;
const COSE_ALG_ES256 = -7;

interface DerLength {
  length: number;
  next: number;
}

/** Reads a DER length, refusing the indefinite and non-minimal encodings. */
function readDerLength(bytes: Uint8Array, offset: number): DerLength | null {
  const first = bytes[offset];
  if (first === undefined) return null;
  if (first < 0x80) return { length: first, next: offset + 1 };

  const count = first & 0x7f;
  // Indefinite length is not DER, and a P-256 signature never needs more than
  // two length bytes.
  if (count === 0 || count > 2) return null;
  if (offset + 1 + count > bytes.length) return null;

  let length = 0;
  for (let index = 0; index < count; index += 1) {
    length = length * 256 + bytes[offset + 1 + index];
  }
  // DER requires the shortest form.
  if (length < 0x80) return null;
  return { length, next: offset + 1 + count };
}

interface DerInteger {
  value: Uint8Array;
  next: number;
}

function readDerInteger(bytes: Uint8Array, offset: number): DerInteger | null {
  if (bytes[offset] !== 0x02) return null;
  const length = readDerLength(bytes, offset + 1);
  if (!length || length.length === 0) return null;

  const start = length.next;
  const end = start + length.length;
  if (end > bytes.length) return null;
  return { value: bytes.subarray(start, end), next: end };
}

/**
 * The magnitude of a DER INTEGER, or null when it is negative or zero.
 *
 * A positive INTEGER may carry a leading zero byte so that its most significant
 * bit is not read as a sign bit; both that byte and any other leading zero are
 * removed here, which is exactly the step the pinned library omits.
 */
function integerMagnitude(value: Uint8Array): Uint8Array | null {
  if (value.length === 0) return null;
  // A leading byte with the sign bit set and no zero in front of it is a
  // negative INTEGER, which is never a valid ECDSA component.
  if ((value[0] & 0x80) !== 0) return null;

  let start = 0;
  while (start < value.length && value[start] === 0x00) start += 1;
  const magnitude = value.subarray(start);
  // Zero is not a valid ECDSA component either.
  if (magnitude.length === 0) return null;
  return magnitude;
}

function padToCoordinate(magnitude: Uint8Array): Uint8Array | null {
  if (magnitude.length > P256_COORDINATE_BYTES) return null;
  const padded = new Uint8Array(P256_COORDINATE_BYTES);
  padded.set(magnitude, P256_COORDINATE_BYTES - magnitude.length);
  return padded;
}

/**
 * Converts a DER ECDSA signature into the fixed-width raw r||s form WebCrypto
 * requires, padding each component to the P-256 width.
 *
 * Returns null for anything that is not a well-formed two-integer sequence, so
 * a malformed signature is refused rather than reinterpreted.
 */
export function derToRawP256(signature: Uint8Array): Uint8Array | null {
  if (signature.length === 0 || signature[0] !== 0x30) return null;

  const sequence = readDerLength(signature, 1);
  if (!sequence) return null;

  const end = sequence.next + sequence.length;
  if (end !== signature.length) return null;

  const r = readDerInteger(signature, sequence.next);
  if (!r) return null;
  const s = readDerInteger(signature, r.next);
  if (!s || s.next !== end) return null;

  const rMagnitude = integerMagnitude(r.value);
  const sMagnitude = integerMagnitude(s.value);
  if (!rMagnitude || !sMagnitude) return null;

  const rawR = padToCoordinate(rMagnitude);
  const rawS = padToCoordinate(sMagnitude);
  if (!rawR || !rawS) return null;

  const raw = new Uint8Array(P256_COORDINATE_BYTES * 2);
  raw.set(rawR, 0);
  raw.set(rawS, P256_COORDINATE_BYTES);
  return raw;
}

interface CborHead {
  major: number;
  argument: number;
  next: number;
}

/** Reads a CBOR head for the item shapes a COSE_Key uses. */
function readCborHead(bytes: Uint8Array, offset: number): CborHead | null {
  const initial = bytes[offset];
  if (initial === undefined) return null;

  const major = initial >> 5;
  const info = initial & 0x1f;
  if (info < 24) return { major, argument: info, next: offset + 1 };
  if (info === 24) {
    if (offset + 1 >= bytes.length) return null;
    return { major, argument: bytes[offset + 1], next: offset + 2 };
  }
  if (info === 25) {
    if (offset + 2 >= bytes.length) return null;
    return { major, argument: (bytes[offset + 1] << 8) | bytes[offset + 2], next: offset + 3 };
  }
  if (info === 26) {
    if (offset + 4 >= bytes.length) return null;
    const argument =
      ((bytes[offset + 1] << 24) >>> 0) +
      (bytes[offset + 2] << 16) +
      (bytes[offset + 3] << 8) +
      bytes[offset + 4];
    return { major, argument, next: offset + 5 };
  }
  // Indefinite lengths and 64-bit arguments never appear in a COSE_Key.
  return null;
}

/**
 * Extracts the P-256 coordinates from a COSE_Key.
 *
 * Returns null unless the key is an EC2 P-256 key declared as ES256, so a
 * credential using any other algorithm is refused rather than verified with the
 * wrong parameters.
 */
export function coseP256Coordinates(
  coseKey: Uint8Array,
): { x: Uint8Array; y: Uint8Array } | null {
  const head = readCborHead(coseKey, 0);
  if (!head || head.major !== 5) return null;

  let offset = head.next;
  let kty: number | null = null;
  let alg: number | null = null;
  let crv: number | null = null;
  let x: Uint8Array | null = null;
  let y: Uint8Array | null = null;

  for (let index = 0; index < head.argument; index += 1) {
    const key = readCborHead(coseKey, offset);
    if (!key || (key.major !== 0 && key.major !== 1)) return null;
    const label = key.major === 0 ? key.argument : -1 - key.argument;
    offset = key.next;

    const value = readCborHead(coseKey, offset);
    if (!value) return null;

    if (value.major === 0 || value.major === 1) {
      const integer = value.major === 0 ? value.argument : -1 - value.argument;
      if (label === COSE_KTY) kty = integer;
      else if (label === COSE_ALG) alg = integer;
      else if (label === COSE_CRV) crv = integer;
      offset = value.next;
      continue;
    }

    if (value.major === 2) {
      const start = value.next;
      const end = start + value.argument;
      if (end > coseKey.length) return null;
      if (label === COSE_X) x = coseKey.subarray(start, end);
      else if (label === COSE_Y) y = coseKey.subarray(start, end);
      offset = end;
      continue;
    }

    // Any other item shape means this is not a key this module understands.
    return null;
  }

  if (kty !== COSE_KTY_EC2 || crv !== COSE_CRV_P256 || alg !== COSE_ALG_ES256) return null;
  if (!x || !y) return null;
  if (x.length !== P256_COORDINATE_BYTES || y.length !== P256_COORDINATE_BYTES) return null;
  return { x, y };
}

/**
 * Verifies an ES256 WebAuthn assertion signature over the exact bytes the
 * authenticator signed: authenticatorData followed by the SHA-256 of the
 * clientDataJSON.
 *
 * Returns false rather than throwing for anything it cannot verify, so the
 * caller keeps a single refusal path.
 */
export async function verifyEs256Assertion(input: {
  authenticatorData: Uint8Array;
  clientDataJSON: Uint8Array;
  signature: Uint8Array;
  credentialPublicKey: Uint8Array;
}): Promise<boolean> {
  const raw = derToRawP256(input.signature);
  if (!raw) return false;

  const coordinates = coseP256Coordinates(input.credentialPublicKey);
  if (!coordinates) return false;

  const signatureBase = Buffer.concat([
    Buffer.from(input.authenticatorData),
    createHash("sha256").update(Buffer.from(input.clientDataJSON)).digest(),
  ]);

  try {
    const key = await webcrypto.subtle.importKey(
      "jwk",
      {
        kty: "EC",
        crv: "P-256",
        x: toBase64Url(coordinates.x),
        y: toBase64Url(coordinates.y),
        ext: false,
      },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    return await webcrypto.subtle.verify(
      { name: "ECDSA", hash: { name: "SHA-256" } },
      key,
      raw,
      signatureBase,
    );
  } catch {
    return false;
  }
}
