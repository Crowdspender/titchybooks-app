import { prisma } from '@/lib/prisma';
import { catalogBasket } from '@/lib/marketplace/catalog';
import { boundedRequestBytes, marketplaceError, marketplaceJson } from '@/lib/marketplace/http';
import { clientIp, consumeRateLimit } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';
/** Anonymous selection lookup, not quote acceptance or order creation. */
export async function POST(request: Request) {
  try {
    const rate = await consumeRateLimit(`marketplace:basket:ip:${clientIp(request)}`, { limit: 60, windowMs: 60_000 });
    if (!rate.allowed) return marketplaceJson({ error: 'Too many basket requests. Please try again shortly.' }, 429);
    const input = JSON.parse((await boundedRequestBytes(request, 256 * 1024)).toString('utf8')) as unknown;
    return marketplaceJson(await prisma.$transaction(tx => catalogBasket(tx, input)));
  } catch (error) { return marketplaceError(error); }
}
