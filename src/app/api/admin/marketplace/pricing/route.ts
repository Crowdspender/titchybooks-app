import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { boundedRequestBytes, marketplaceActor, marketplaceError, marketplaceJson } from '@/lib/marketplace/http';
import { correlationIdFromRequest } from '@/lib/marketplace/diagnostics';
import { requireElevatedCapability, reassertElevatedAuthorization, reassertElevatedAuthorizationNow } from '@/lib/marketplace/step-up-guard';
import { publishPricingVersion, savePricingDraft, savePricingScenario } from '@/lib/marketplace/pricing/profiles';
import { activateScopedPricingVersion, deactivateScopedPricingVersion } from '@/lib/marketplace/pricing/scopes';
import { MarketplacePricingError } from '@/lib/marketplace/pricing/money';

export const dynamic = 'force-dynamic';
const schema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('DRAFT'), data: z.unknown() }).strict(),
  z.object({ action: z.enum(['PUBLISH', 'ACTIVATE', 'DEACTIVATE', 'SCENARIO']), profileId: z.string().min(1).max(160), data: z.unknown() }).strict(),
]);
export async function POST(request: Request) {
  try {
    const actor = await marketplaceActor(true);
    const input = schema.parse(JSON.parse((await boundedRequestBytes(request, 192 * 1024)).toString('utf8')));
    // Pricing governs what customers are charged and what authors are paid, so
    // it is financial administration. PUBLISH/ACTIVATE/DEACTIVATE are the
    // binding decisions; DRAFT/SCENARIO are gated too, because a staged draft
    // is the input a later publish consumes and gating only the publish step
    // would leave a session-only attacker able to prepare it.
    const authorization = await requireElevatedCapability({
      actorId: actor.id,
      surface: 'marketplace/pricing',
      action: input.action,
      correlationId: correlationIdFromRequest(request),
    });
    // Activation and deactivation are scoped, generation-aware decisions. They
    // manage their own fenced transactions and never fall back to the legacy
    // whole-profile activation, which grants no sales or catalog authority.
    if (input.action === 'ACTIVATE') {
      await reassertElevatedAuthorizationNow(authorization, 'marketplace/pricing', input.action);
      return marketplaceJson(await activateScopedPricingVersion(actor.id, input.profileId, input.data));
    }
    const result = await prisma.$transaction(async tx => {
      await reassertElevatedAuthorization(tx, authorization, 'marketplace/pricing', input.action);
      switch (input.action) {
        case 'DRAFT': return { profile: await savePricingDraft(tx, actor.id, input.data) };
        case 'PUBLISH': return publishPricingVersion(tx, actor.id, input.profileId, input.data);
        case 'DEACTIVATE': return deactivateScopedPricingVersion(tx, actor.id, input.profileId, input.data);
        case 'SCENARIO': return { scenario: await savePricingScenario(tx, actor.id, input.profileId, input.data) };
      }
    });
    return marketplaceJson(result);
  } catch (error) {
    if (error instanceof MarketplacePricingError) return marketplaceJson({ error: error.message, code: error.code }, error.code === 'PROFITABILITY_LIMIT' ? 409 : 400);
    return marketplaceError(error);
  }
}
