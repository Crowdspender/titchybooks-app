import { auth } from '@/auth';
import { purchasedPdfResponse } from '@/lib/marketplace/purchased-downloads';
import { pdfErrorResponse } from '@/lib/pdf/download';
import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ id: string }> };
async function handle(request: Request, context: Context, method: 'GET' | 'HEAD') {
  try {
    const session = await auth();
    return await purchasedPdfResponse(request, (await context.params).id, session?.user?.id ?? null, method);
  } catch {
    const response = pdfErrorResponse(request, 503, 'The PDF request could not be started. Please retry.');
    return method === 'HEAD' ? new NextResponse(null, { status: response.status, headers: response.headers }) : response;
  }
}
export const GET = (request: Request, context: Context) => handle(request, context, 'GET');
export const HEAD = (request: Request, context: Context) => handle(request, context, 'HEAD');
