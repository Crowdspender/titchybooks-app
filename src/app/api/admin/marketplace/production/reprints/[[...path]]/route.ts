import { reprintResponse } from '@/lib/marketplace/production-reprints-http';
export const runtime = 'nodejs';
export async function GET(request: Request) { return reprintResponse(request,true); }
export async function HEAD(request: Request) { return reprintResponse(request,true); }
export async function POST(request: Request) { return reprintResponse(request,true); }
