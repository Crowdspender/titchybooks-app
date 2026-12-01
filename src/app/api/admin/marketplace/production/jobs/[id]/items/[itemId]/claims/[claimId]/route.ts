import { productionItemResponse } from '@/lib/marketplace/production-mutations-http';
export const runtime = 'nodejs';
type Context = { params: Promise<{ id: string; itemId: string; claimId: string }> };
export async function GET(request: Request, context: Context) { return productionItemResponse(request, await context.params, 'history', true); }
export const HEAD = GET;
