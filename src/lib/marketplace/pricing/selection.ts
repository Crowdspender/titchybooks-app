import { z } from 'zod';
import { MarketplacePricingError } from './money';
import { pricingIdentity } from './schema';

export const selectableProfileSchema = z.object({
  id: pricingIdentity, versionId: pricingIdentity, enabled: z.boolean(),
  kind: z.enum(['STANDARD', 'AUTOMATIC', 'CODE']), code: z.string().regex(/^[A-Z0-9_-]{1,40}$/).nullable(),
  startsAt: z.string().datetime().nullable(), endsAt: z.string().datetime().nullable(),
}).strict().superRefine((profile, ctx) => {
  const invalid = (message: string) => ctx.addIssue({ code: 'custom', message });
  if ((profile.kind === 'CODE') !== (profile.code !== null)) invalid('Only code profiles require a code.');
  if (profile.kind === 'STANDARD' && (profile.startsAt || profile.endsAt)) invalid('Standard pricing is not scheduled.');
  if (profile.kind === 'AUTOMATIC' && (!profile.startsAt || !profile.endsAt)) invalid('Automatic promotions require both schedule boundaries.');
  if (profile.startsAt && profile.endsAt && Date.parse(profile.startsAt) >= Date.parse(profile.endsAt)) invalid('The schedule interval must have positive duration.');
});
export type SelectableProfile = z.infer<typeof selectableProfileSchema>;

/** Call while holding the configuration lock before publishing activation changes.
 * Selection repeats the check so inconsistent configuration always fails closed. */
export function validateProfileSelection(raw: unknown): SelectableProfile[] {
  const parsed = z.array(selectableProfileSchema).min(1).max(1_000).safeParse(raw);
  if (!parsed.success) throw new MarketplacePricingError('INVALID_CONFIGURATION', 'Invalid pricing profiles or schedules.');
  const profiles = parsed.data;
  const active = profiles.filter(p => p.enabled);
  const automatic = active.filter(p => p.kind === 'AUTOMATIC').sort((a, b) => Date.parse(a.startsAt!) - Date.parse(b.startsAt!));
  if (active.filter(p => p.kind === 'STANDARD').length !== 1 ||
      new Set(profiles.map(p => p.id)).size !== profiles.length ||
      new Set(profiles.map(p => p.versionId)).size !== profiles.length ||
      new Set(active.filter(p => p.code).map(p => p.code)).size !== active.filter(p => p.code).length ||
      automatic.some((p, i) => i > 0 && Date.parse(p.startsAt!) < Date.parse(automatic[i - 1].endsAt!))) {
    throw new MarketplacePricingError('INVALID_CONFIGURATION', 'Require one Standard profile and nonoverlapping automatic schedules and codes.');
  }
  return profiles;
}
export function selectPricingProfile(raw: unknown, enteredCode: string | null, evaluatedAt: Date) {
  const now = evaluatedAt.getTime();
  if (!Number.isFinite(now)) throw new MarketplacePricingError('INVALID_CONFIGURATION', 'An explicit valid evaluation time is required.');
  const profiles = validateProfileSelection(raw);
  const eligible = (profile: SelectableProfile) => profile.enabled && (!profile.startsAt || Date.parse(profile.startsAt) <= now) && (!profile.endsAt || now < Date.parse(profile.endsAt));
  const code = enteredCode?.trim().toUpperCase();
  let selected;
  if (code) {
    if (!/^[A-Z0-9_-]{1,40}$/.test(code)) throw new MarketplacePricingError('INVALID_CODE', 'The promotional code is invalid or expired.');
    selected = profiles.find(p => p.kind === 'CODE' && p.code === code && eligible(p));
    if (!selected) throw new MarketplacePricingError('INVALID_CODE', 'The promotional code is invalid or expired.');
  } else selected = profiles.find(p => p.kind === 'AUTOMATIC' && eligible(p)) ?? profiles.find(p => p.kind === 'STANDARD' && eligible(p));
  if (!selected) throw new MarketplacePricingError('INVALID_CONFIGURATION', 'No complete pricing profile is available.');
  const nextAutomaticStart = profiles.filter(p => p.enabled && p.kind === 'AUTOMATIC' && Date.parse(p.startsAt!) > now)
    .reduce((next, p) => Math.min(next, Date.parse(p.startsAt!)), Infinity);
  return { profile: selected, evaluatedAt: evaluatedAt.toISOString(), previewExpiresAt: new Date(Math.min(now + 10 * 60_000,
    selected.endsAt ? Date.parse(selected.endsAt) : Infinity, nextAutomaticStart)).toISOString() };
}
