import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { authorEarnings, financePageSchema } from '@/lib/marketplace/finance-readers';
import { marketplaceActor, marketplaceError, marketplaceJson } from '@/lib/marketplace/http';

export const dynamic = 'force-dynamic';
export async function GET(request: Request) {
  try {
    const actor = await marketplaceActor();
    const params = new URL(request.url).searchParams;
    const query = z.object({ page: financePageSchema.optional() }).strict().parse(Object.fromEntries(params));
    if (params.getAll('page').length > 1) return marketplaceJson({ error: 'Invalid marketplace request' }, 400);
    const result = await prisma.$transaction(tx => authorEarnings(tx, actor.id, query.page ?? 1), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    return marketplaceJson(result);
  } catch (error) { return marketplaceError(error); }
}
