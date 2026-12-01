import { prisma } from '@/lib/prisma';
import { catalogProduct } from '@/lib/marketplace/catalog';
import { marketplaceError, marketplaceJson } from '@/lib/marketplace/http';
export const dynamic = 'force-dynamic';
export async function GET(_request: Request, context: { params: Promise<{ slug: string }> }) {
  try {
    const { slug } = await context.params;
    return marketplaceJson({ product: await prisma.$transaction(tx => catalogProduct(tx, slug)) });
  } catch (error) { return marketplaceError(error); }
}
