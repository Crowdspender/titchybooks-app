import { createHash, createSign, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  coseP256Coordinates,
  derToRawP256,
  verifyEs256Assertion,
} from '../../src/lib/auth/es256-signature';

/**
 * ES256 assertion verification that does not rely on the pinned
 * @simplewebauthn/server DER conversion.
 *
 * A DER INTEGER is minimally encoded, so r or s is legitimately shorter than
 * the 32-byte P-256 width whenever the value is below 2^248. The pinned library
 * strips one leading zero byte and pads nothing, so it hands WebCrypto a raw
 * signature of the wrong length and reports a genuine signature as unverified —
 * roughly one real assertion in ninety. These tests pin the corrected behaviour,
 * and they assert that the loop actually reaches a short component so the
 * regression cannot silently stop being exercised.
 */

function cborHeader(major: number, value: number): Buffer {
  const prefix = major << 5;
  if (value < 24) return Buffer.from([prefix | value]);
  if (value < 0x100) return Buffer.from([prefix | 24, value]);
  if (value < 0x10000) {
    const encoded = Buffer.alloc(3);
    encoded[0] = prefix | 25;
    encoded.writeUInt16BE(value, 1);
    return encoded;
  }
  const encoded = Buffer.alloc(5);
  encoded[0] = prefix | 26;
  encoded.writeUInt32BE(value, 1);
  return encoded;
}

function cborInt(value: number): Buffer {
  return value >= 0 ? cborHeader(0, value) : cborHeader(1, -1 - value);
}

function cborBytes(value: Uint8Array): Buffer {
  return Buffer.concat([cborHeader(2, value.length), Buffer.from(value)]);
}

function cborMap(entries: ReadonlyArray<readonly [Buffer, Buffer]>): Buffer {
  return Buffer.concat([cborHeader(5, entries.length), ...entries.flatMap(([key, value]) => [key, value])]);
}

function coseKey(
  x: Buffer,
  y: Buffer,
  overrides: { kty?: number; crv?: number; alg?: number } = {},
): Buffer {
  return cborMap([
    [cborInt(1), cborInt(overrides.kty ?? 2)],
    [cborInt(3), cborInt(overrides.alg ?? -7)],
    [cborInt(-1), cborInt(overrides.crv ?? 1)],
    [cborInt(-2), cborBytes(x)],
    [cborInt(-3), cborBytes(y)],
  ]);
}

function newKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  return {
    privateKey,
    x: Buffer.from(jwk.x, 'base64url'),
    y: Buffer.from(jwk.y, 'base64url'),
  };
}

const AUTH_DATA = (() => {
  const head = Buffer.alloc(37);
  createHash('sha256').update('localhost', 'utf8').digest().copy(head, 0);
  head[32] = 0x05;
  return head;
})();

const CLIENT_DATA = Buffer.from(
  JSON.stringify({
    type: 'webauthn.get',
    challenge: 'Y2hhbGxlbmdl',
    origin: 'http://localhost:3100',
    crossOrigin: false,
  }),
  'utf8',
);

function signatureBase(): Buffer {
  return Buffer.concat([AUTH_DATA, createHash('sha256').update(CLIENT_DATA).digest()]);
}

function derInteger(value: Buffer): Buffer {
  return Buffer.concat([Buffer.from([0x02, value.length]), value]);
}

function derSequence(...items: Buffer[]): Buffer {
  const content = Buffer.concat(items);
  return Buffer.concat([Buffer.from([0x30, content.length]), content]);
}

/** Reads only the component lengths of SEQUENCE { INTEGER r, INTEGER s }. */
function derComponentLengths(der: Uint8Array): { r: number; s: number } {
  let offset = 2;
  const read = () => {
    if (der[offset] !== 0x02) throw new Error('expected an INTEGER');
    const length = der[offset + 1];
    offset += 2 + length;
    return length;
  };
  const r = read();
  const s = read();
  return { r, s };
}

describe('ES256 assertion signature verification', () => {
  it('verifies every genuine signature, including short components', async () => {
    const pair = newKeyPair();
    const key = coseKey(pair.x, pair.y);
    const base = signatureBase();
    let shortComponents = 0;

    for (let index = 0; index < 1000; index += 1) {
      const der = createSign('SHA256').update(base).sign(pair.privateKey);
      const lengths = derComponentLengths(der);
      if (lengths.r !== 32 || lengths.s !== 32) shortComponents += 1;

      await expect(
        verifyEs256Assertion({
          authenticatorData: AUTH_DATA,
          clientDataJSON: CLIENT_DATA,
          signature: new Uint8Array(der),
          credentialPublicKey: key,
        }),
      ).resolves.toBe(true);
    }

    // The defect only exists for a component narrower than the curve width, so
    // the loop must actually produce one or this test proves nothing.
    expect(shortComponents).toBeGreaterThan(0);
  }, 120_000);

  it('refuses a signature made by a different key', async () => {
    const pair = newKeyPair();
    const other = newKeyPair();
    const der = createSign('SHA256').update(signatureBase()).sign(other.privateKey);

    await expect(
      verifyEs256Assertion({
        authenticatorData: AUTH_DATA,
        clientDataJSON: CLIENT_DATA,
        signature: new Uint8Array(der),
        credentialPublicKey: coseKey(pair.x, pair.y),
      }),
    ).resolves.toBe(false);
  });

  it('refuses a signature over different bytes', async () => {
    const pair = newKeyPair();
    const key = coseKey(pair.x, pair.y);
    const der = createSign('SHA256').update(signatureBase()).sign(pair.privateKey);
    const tampered = Buffer.from(AUTH_DATA);
    tampered[36] = 0x01;

    await expect(
      verifyEs256Assertion({
        authenticatorData: tampered,
        clientDataJSON: CLIENT_DATA,
        signature: new Uint8Array(der),
        credentialPublicKey: key,
      }),
    ).resolves.toBe(false);
  });

  it('refuses a key that is not an ES256 P-256 COSE key', async () => {
    const pair = newKeyPair();
    const der = createSign('SHA256').update(signatureBase()).sign(pair.privateKey);

    for (const key of [
      coseKey(pair.x, pair.y, { alg: -35 }),
      coseKey(pair.x, pair.y, { crv: 2 }),
      coseKey(pair.x, pair.y, { kty: 3 }),
      coseKey(pair.x.subarray(0, 31), pair.y),
      coseKey(pair.x, pair.y.subarray(0, 31)),
    ]) {
      await expect(
        verifyEs256Assertion({
          authenticatorData: AUTH_DATA,
          clientDataJSON: CLIENT_DATA,
          signature: new Uint8Array(der),
          credentialPublicKey: key,
        }),
      ).resolves.toBe(false);
    }
  });

  it('pads a short component to the curve width', () => {
    const raw = derToRawP256(derSequence(derInteger(Buffer.from([0x01])), derInteger(Buffer.alloc(32, 0x2b))));

    expect(raw).not.toBeNull();
    expect(raw).toHaveLength(64);
    // r is one byte wide, so it must be left-padded rather than left-aligned.
    expect([...(raw as Uint8Array).subarray(0, 31)]).toEqual(new Array(31).fill(0));
    expect((raw as Uint8Array)[31]).toBe(0x01);
    expect([...(raw as Uint8Array).subarray(32)]).toEqual(new Array(32).fill(0x2b));
  });

  it('strips the sign padding a positive DER INTEGER carries', () => {
    const value = Buffer.alloc(32, 0x2b);
    value[0] = 0x80;
    const raw = derToRawP256(derSequence(derInteger(Buffer.concat([Buffer.from([0x00]), value])), derInteger(Buffer.alloc(32, 0x2b))));

    expect(raw).not.toBeNull();
    expect(raw).toHaveLength(64);
    expect((raw as Uint8Array)[0]).toBe(0x80);
  });

  it('refuses every malformed or out-of-range DER encoding', () => {
    const cases: Record<string, Uint8Array> = {
      empty: new Uint8Array([]),
      'not a sequence': new Uint8Array([0x31, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01]),
      'indefinite length': new Uint8Array([0x30, 0x80, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01]),
      'non-minimal length': new Uint8Array([0x30, 0x81, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01]),
      truncated: derSequence(derInteger(Buffer.from([0x01])), derInteger(Buffer.alloc(32, 0x2b))).subarray(0, 10),
      'trailing bytes': new Uint8Array([
        ...derSequence(derInteger(Buffer.from([0x01])), derInteger(Buffer.from([0x02]))),
        0x00,
      ]),
      'negative component': derSequence(derInteger(Buffer.from([0x80])), derInteger(Buffer.alloc(32, 0x2b))),
      'zero component': derSequence(derInteger(Buffer.from([0x00])), derInteger(Buffer.alloc(32, 0x2b))),
      'oversized component': derSequence(derInteger(Buffer.alloc(33, 0x01)), derInteger(Buffer.alloc(32, 0x2b))),
      'missing second component': derSequence(derInteger(Buffer.alloc(32, 0x2b))),
    };

    for (const [label, signature] of Object.entries(cases)) {
      expect(derToRawP256(signature), label).toBeNull();
    }
  });

  it('reads the coordinates of a well-formed COSE key and refuses anything else', () => {
    const pair = newKeyPair();
    const coordinates = coseP256Coordinates(coseKey(pair.x, pair.y));

    expect(coordinates).not.toBeNull();
    expect([...(coordinates as { x: Uint8Array }).x]).toEqual([...pair.x]);
    expect([...(coordinates as { y: Uint8Array }).y]).toEqual([...pair.y]);

    expect(coseP256Coordinates(coseKey(pair.x, pair.y, { alg: -35 }))).toBeNull();
    expect(coseP256Coordinates(coseKey(pair.x, pair.y, { crv: 2 }))).toBeNull();
    expect(coseP256Coordinates(coseKey(pair.x, pair.y, { kty: 3 }))).toBeNull();
    expect(coseP256Coordinates(new Uint8Array([]))).toBeNull();
    expect(coseP256Coordinates(Buffer.from([0x00]))).toBeNull();
  });
});
