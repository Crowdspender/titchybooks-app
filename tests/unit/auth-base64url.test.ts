import { describe, expect, it } from 'vitest';
import { fromBase64Url, isBase64Url, randomBase64Url, toBase64Url } from '../../src/lib/auth/base64url';

/**
 * Credential material is persisted as base64url text, so this codec decides
 * whether two stored values are the same value. Node's base64url decoder is
 * lenient: it ignores characters outside the alphabet and tolerates non-zero
 * trailing bits. A lenient decode would let two distinct stored strings verify
 * against one another, so the canonical-round-trip rejection is pinned here
 * rather than assumed.
 */
describe('base64url codec', () => {
  it('round-trips every byte-length remainder without padding', () => {
    for (const length of [0, 1, 2, 3, 4, 5, 31, 32, 33, 64, 65]) {
      const bytes = new Uint8Array(length);
      for (let index = 0; index < length; index += 1) bytes[index] = (index * 37 + 11) % 256;
      const encoded = toBase64Url(bytes);
      expect(encoded).not.toMatch(/[+/=]/);
      expect([...fromBase64Url(encoded)]).toEqual([...bytes]);
      expect(toBase64Url(fromBase64Url(encoded))).toBe(encoded);
    }
  });

  it('returns a view over exactly the decoded bytes, not the whole pooled buffer', () => {
    // Node allocates small Buffers from a shared ArrayBuffer. Returning
    // `new Uint8Array(buffer.buffer)` would expose neighbouring values and make
    // a credential look like a different credential, so the offset and length
    // must be honoured and two decodes must stay independent.
    const first = fromBase64Url('AQID');
    const second = fromBase64Url('BAUG');
    expect([...first]).toEqual([1, 2, 3]);
    expect([...second]).toEqual([4, 5, 6]);

    first[0] = 0xff;
    expect([...second]).toEqual([4, 5, 6]);
    expect(second[0]).toBe(4);
  });

  it('rejects a value whose trailing bits are not canonical', () => {
    // "AB" decodes leniently to 0x00 and re-encodes as "AA", and "A" decodes to
    // no bytes at all. Accepting either would let two different stored strings
    // denote one credential.
    expect(() => fromBase64Url('AB')).toThrow(/Non-canonical base64url value/);
    expect(() => fromBase64Url('A')).toThrow(/Non-canonical base64url value/);
    expect(isBase64Url('AB')).toBe(false);
    expect(isBase64Url('A')).toBe(false);
    expect(isBase64Url('AA')).toBe(true);
  });

  it('rejects padding, the standard alphabet and any whitespace', () => {
    for (const value of ['AA==', 'a+b', 'a/b', ' AA', 'AA ', 'AA\n', 'AA=', 'éA']) {
      expect(() => fromBase64Url(value)).toThrow(/Invalid base64url value/);
      expect(isBase64Url(value)).toBe(false);
    }
  });

  it('accepts the empty value as an empty byte string', () => {
    expect([...fromBase64Url('')]).toEqual([]);
    expect(isBase64Url('')).toBe(true);
  });

  it('agrees with the decoder on what is canonical', () => {
    for (const value of ['', 'AA', 'AQID', 'BAUG', '-_-_', 'AAAA', 'AB', 'AA==', 'a+b']) {
      let accepted = true;
      try {
        fromBase64Url(value);
      } catch {
        accepted = false;
      }
      expect(isBase64Url(value)).toBe(accepted);
    }
  });

  it('treats a non-string as invalid rather than coercing it', () => {
    for (const value of [null, undefined, 12, {}, [], true]) {
      expect(isBase64Url(value)).toBe(false);
    }
  });

  it('produces the requested number of random bytes', () => {
    for (const length of [1, 16, 32, 64]) {
      const encoded = randomBase64Url(length);
      expect([...fromBase64Url(encoded)]).toHaveLength(length);
    }
  });

  it('never repeats a value across calls', () => {
    const values = new Set(Array.from({ length: 64 }, () => randomBase64Url(32)));
    expect(values.size).toBe(64);
  });

  it('refuses a byte length that is not a positive integer', () => {
    for (const length of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => randomBase64Url(length)).toThrow(/byteLength must be a positive integer/);
    }
  });
});
