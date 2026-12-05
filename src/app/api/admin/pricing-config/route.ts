import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { loadPricingConfig, savePricingConfig } from "@/lib/pricing/config";
import { pricingConfigInputSchema } from "@/lib/pricing/schema";
import { PRIVATE_RESPONSE_HEADERS } from "@/lib/constants";

export const dynamic = "force-dynamic";


export async function GET() {
  const session = await auth();
  if (!session?.user?.id || session.user.role !== "ADMIN") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403, headers: PRIVATE_RESPONSE_HEADERS });
  }

  const cfg = await loadPricingConfig();
  return NextResponse.json({ config: cfg }, { headers: PRIVATE_RESPONSE_HEADERS });
}

export async function PUT(request: Request) {
  const session = await auth();
  if (!session?.user?.id || session.user.role !== "ADMIN") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403, headers: PRIVATE_RESPONSE_HEADERS });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400, headers: PRIVATE_RESPONSE_HEADERS });
  }

  const parsed = pricingConfigInputSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0].message, issues: parsed.error.issues },
      { status: 400, headers: PRIVATE_RESPONSE_HEADERS }
    );
  }

  try {
    const saved = await savePricingConfig(parsed.data, session.user.id);
    return NextResponse.json({ config: saved }, { headers: PRIVATE_RESPONSE_HEADERS });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Save failed" },
      { status: 400, headers: PRIVATE_RESPONSE_HEADERS }
    );
  }
}
