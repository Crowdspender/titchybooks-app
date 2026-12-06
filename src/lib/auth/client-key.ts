/**
 * Coarse client bucket for rate limiting.
 *
 * A client-supplied forwarding header is not authoritative identity: a request
 * that names someone else's address must not be able to spend that address's
 * budget, and an attacker must not be able to evade their own by rotating the
 * header. Only a platform-set header is trusted; everything else shares one
 * anonymous bucket, which is a flood cap rather than an identity claim.
 */
export function trustedClientKey(request: Request): string {
  const trusted =
    request.headers.get("x-vercel-forwarded-for") ?? request.headers.get("x-real-ip");
  const first = trusted?.split(",")[0]?.trim();
  return first && /^[0-9a-f.:]{3,45}$/i.test(first) ? `ip:${first}` : "ip:untrusted";
}
