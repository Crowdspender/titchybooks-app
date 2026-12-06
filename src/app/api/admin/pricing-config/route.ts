import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { loadPricingConfig, savePricingConfig } from "@/lib/pricing/config";
import { pricingConfigInputSchema } from "@/lib/pricing/schema";
import { PRIVATE_RESPONSE_HEADERS } from "@/lib/constants";
import { correlationIdFromRequest } from "@/lib/marketplace/diagnostics";
import {
  consumePrivilegedMutationLimit,
  elevatedRefusalResponse,
  requireElevatedCapability,
  reassertElevatedAuthorizationNow,
} from "@/lib/marketplace/step-up-guard";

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
    // The legacy whole-profile configuration still governs what customers are
    // charged, so this PUT is a pricing decision and not a settings save. It
    // carries the additional 10/account/minute limit the plan requires on top of
    // the shared privileged-mutation limits.
    await consumePrivilegedMutationLimit(request, session.user.id, {
      key: `pricing-config:put:${session.user.id}`,
      limit: 10,
      windowMs: 60_000,
    });
    const authorization = await requireElevatedCapability({
      actorId: session.user.id,
      surface: "pricing-config",
      action: null,
      correlationId: correlationIdFromRequest(request),
    });
    await reassertElevatedAuthorizationNow(authorization, "pricing-config", null);
    const saved = await savePricingConfig(parsed.data, session.user.id);
    return NextResponse.json({ config: saved }, { headers: PRIVATE_RESPONSE_HEADERS });
  } catch (error) {
    const refusal = elevatedRefusalResponse(error);
    if (refusal) return refusal;
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Save failed" },
      { status: 400, headers: PRIVATE_RESPONSE_HEADERS }
    );
  }
}
