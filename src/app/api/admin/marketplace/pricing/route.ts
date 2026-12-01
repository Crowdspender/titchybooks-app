import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { boundedRequestBytes, marketplaceActor, marketplaceError, marketplaceJson } from '@/lib/marketplace/http';
import { activatePricingVersion, deactivatePricingProfile, publishPricingVersion, savePricingDraft, savePricingScenario } from '@/lib/marketplace/pricing/profiles';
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
    if (input.action === 'ACTIVATE') return marketplaceJson({ profile: await activatePricingVersion(actor.id, input.profileId, input.data) });
    const result = await prisma.$transaction(async tx => {
      switch (input.action) {
        case 'DRAFT': return { profile: await savePricingDraft(tx, actor.id, input.data) };
        case 'PUBLISH': return publishPricingVersion(tx, actor.id, input.profileId, input.data);
        case 'DEACTIVATE': return { profile: await deactivatePricingProfile(tx, actor.id, input.profileId, input.data) };
        case 'SCENARIO': return { scenario: await savePricingScenario(tx, actor.id, input.profileId, input.data) };
      }
    });
    return marketplaceJson(result);
  } catch (error) {
    if (error instanceof MarketplacePricingError) return marketplaceJson({ error: error.message, code: error.code }, error.code === 'PROFITABILITY_LIMIT' ? 409 : 400);
    return marketplaceError(error);
  }
}
