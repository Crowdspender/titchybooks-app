import { prisma } from '@/lib/prisma';
import { catalogSearch } from '@/lib/marketplace/catalog';
import { marketplaceError, marketplaceJson } from '@/lib/marketplace/http';
export const dynamic = 'force-dynamic';
export async function GET(request: Request) {
  try {
    const result = await prisma.$transaction(tx => catalogSearch(tx, Object.fromEntries(new URL(request.url).searchParams)));
    return marketplaceJson(result);
  } catch (error) { return marketplaceError(error); }
}
