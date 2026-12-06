import { describe, expect, it } from 'vitest';
import { trustedClientKey } from '../../src/lib/auth/client-key';

/**
 * A client-supplied forwarding header is not authoritative identity. A request
 * that names someone else's address must not be able to spend that address's
 * budget, and an attacker must not be able to evade their own by rotating the
 * header, so only a platform-set header is trusted and everything else shares
 * one anonymous flood bucket.
 */
function request(headers: Record<string, string>): Request {
  return new Request('http://localhost/api/account/security/factors', { headers });
}

describe('trusted client key', () => {
  it('falls back to one anonymous bucket when no platform header is present', () => {
    expect(trustedClientKey(request({}))).toBe('ip:untrusted');
    expect(trustedClientKey(new Request('http://localhost/'))).toBe('ip:untrusted');
  });

  it('ignores a client-supplied forwarding header', () => {
    // The header an attacker can set must never move them into another bucket.
    expect(trustedClientKey(request({ 'x-forwarded-for': '203.0.113.7' }))).toBe('ip:untrusted');
    expect(trustedClientKey(request({ 'forwarded': 'for=203.0.113.7' }))).toBe('ip:untrusted');
    expect(trustedClientKey(request({ 'cf-connecting-ip': '203.0.113.7' }))).toBe('ip:untrusted');
  });

  it('uses the platform header and takes only the first hop', () => {
    expect(trustedClientKey(request({ 'x-vercel-forwarded-for': '203.0.113.7' }))).toBe('ip:203.0.113.7');
    expect(trustedClientKey(request({ 'x-vercel-forwarded-for': ' 203.0.113.7 , 198.51.100.2 ' })))
      .toBe('ip:203.0.113.7');
    expect(trustedClientKey(request({ 'x-real-ip': '203.0.113.8' }))).toBe('ip:203.0.113.8');
  });

  it('prefers the platform header over the proxy header', () => {
    expect(trustedClientKey(request({
      'x-vercel-forwarded-for': '203.0.113.7',
      'x-real-ip': '198.51.100.2',
    }))).toBe('ip:203.0.113.7');
  });

  it('accepts IPv6 as well as IPv4', () => {
    expect(trustedClientKey(request({ 'x-real-ip': '2001:db8::1' }))).toBe('ip:2001:db8::1');
    expect(trustedClientKey(request({ 'x-real-ip': '::1' }))).toBe('ip:::1');
    expect(trustedClientKey(request({ 'x-real-ip': '::ffff:127.0.0.1' }))).toBe('ip:::ffff:127.0.0.1');
  });

  it('refuses a value that is not an address, so a header cannot be used as a bucket name', () => {
    for (const value of [
      'example.com',
      '203.0.113.7; drop',
      '203.0.113.7 198.51.100.2',
      'not-an-ip',
      '1',
      'ab',
      '',
      '   ',
      'z'.repeat(46),
      '203.0.113.7/24',
      '<script>',
    ]) {
      expect(trustedClientKey(request({ 'x-real-ip': value })), value).toBe('ip:untrusted');
    }
  });

  it('does not fall back to the proxy header when the platform header is present but empty', () => {
    // An empty platform header means the platform reported no address; quietly
    // reading the proxy header instead would let a caller choose their bucket.
    expect(trustedClientKey(request({ 'x-vercel-forwarded-for': '', 'x-real-ip': '203.0.113.8' })))
      .toBe('ip:untrusted');
  });

  it('gives two requests from one address the same bucket', () => {
    const first = trustedClientKey(request({ 'x-vercel-forwarded-for': '203.0.113.7' }));
    const second = trustedClientKey(request({ 'x-vercel-forwarded-for': '203.0.113.7, 198.51.100.2' }));
    expect(first).toBe(second);
  });
});
