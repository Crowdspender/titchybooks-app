import { productionPdfResponse } from '@/lib/marketplace/production-downloads';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ id: string; itemId: string }> };
export async function GET(request: Request, context: Context) {
  const { id, itemId } = await context.params;
  return productionPdfResponse(request, id, itemId, true);
}
export const HEAD = GET;
