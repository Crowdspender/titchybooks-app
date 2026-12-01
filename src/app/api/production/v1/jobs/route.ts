import { productionManifestResponse } from '@/lib/marketplace/production-http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET(request: Request) {
  return productionManifestResponse(request);
}
