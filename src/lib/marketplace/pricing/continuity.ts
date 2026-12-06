import { randomUUID } from 'node:crypto';
import { Prisma, type PricingProfileVersion } from '@prisma/client';
import { SubmissionError } from '@/lib/editor/submission-store';
import { digest } from '@/lib/pricing/offer';
import { pricingComponentFingerprints } from './profiles';

/**
 * History-aware scoped quote continuity.
 *
 * Acceptance previously compared the whole retained declaration against today's
 * selection, so any composite replacement invalidated every quote it touched —
 * including a DIGITAL quote whose own economics had not moved. That equality is
 * replaced here by per-key, per-scope semantic continuity:
 *
 *   - Every basket depends on a server-derived set of (dependencyKey, scope)
 *     pairs. Applicability comes from the basket's own lines, never from an
 *     administrator label.
 *   - Each pair carries a monotonic generation. A relevant content change, an
 *     explicit withdrawal, or a re-enable advances it, so A -> B -> A and
 *     revoke -> re-enable both invalidate even though the final digest is equal.
 *   - An equivalent composite replacement (for example a shipping-only change
 *     activated for both formats) records new provenance without advancing any
 *     generation a DIGITAL basket depends on, so its quote survives.
 *
 * The digests are deliberately basket-independent: `PricingDependencyState` has
 * one row per (key, scope), so a digest derived from the quote's own selection
 * could never be compared against it. Each digest is therefore projected from
 * every currently active scoped version, and the quote records the generation
 * and digest that were current when it was issued.
 *
 * SQL owns the same model (`marketplace_applicable_dependency_keys`,
 * `guard_quote_dependency_evidence`, `marketplace_require_quote_dependency_evidence`).
 * The pairs below must match it exactly; `applicableDependencyRefs` is the single
 * place that mapping lives.
 */

/** The evidence contract this build issues and accepts. */
export const CONTINUITY_EVIDENCE_SCHEMA_VERSION = 2;

export type DependencyKey =
  | 'SHARED_ECONOMICS'
  | 'DIGITAL_ECONOMICS'
  | 'PHYSICAL_ECONOMICS'
  | 'SHIPPING'
  | 'SELECTOR'
  | 'AUTHORITY';
export type DependencyScope = 'ALL' | 'DIGITAL' | 'PHYSICAL';
export interface DependencyRef {
  key: DependencyKey;
  scope: DependencyScope;
}

/**
 * Every pair continuity state may hold. A pair that no governed activation has
 * established yet simply has no row, and a quote that would need it fails closed.
 */
const ALL_DEPENDENCY_REFS: readonly DependencyRef[] = Object.freeze([
  { key: 'SHARED_ECONOMICS', scope: 'ALL' },
  { key: 'SELECTOR', scope: 'ALL' },
  { key: 'AUTHORITY', scope: 'ALL' },
  { key: 'DIGITAL_ECONOMICS', scope: 'DIGITAL' },
  { key: 'AUTHORITY', scope: 'DIGITAL' },
  { key: 'PHYSICAL_ECONOMICS', scope: 'PHYSICAL' },
  { key: 'SHIPPING', scope: 'PHYSICAL' },
  { key: 'AUTHORITY', scope: 'PHYSICAL' },
]);

export const refId = (ref: DependencyRef) => `${ref.key}/${ref.scope}`;

/**
 * Server-owned applicability. DIGITAL needs the shared economics, the shared
 * selector history and the shared authority, plus its own economics and
 * authority. PHYSICAL additionally needs physical economics and shipping. A
 * mixed basket takes the union. Production controls are already capability
 * scoped by `controlDependencies` and never appear here.
 */
export function applicableDependencyRefs(formats: readonly ('DIGITAL' | 'PHYSICAL')[]): DependencyRef[] {
  const digital = formats.includes('DIGITAL');
  const physical = formats.includes('PHYSICAL');
  return ALL_DEPENDENCY_REFS.filter(ref => ref.scope === 'ALL'
    || (ref.scope === 'DIGITAL' && digital)
    || (ref.scope === 'PHYSICAL' && physical));
}

/** A quote cannot record or spend continuity it has never been issued under. */
export class ContinuityAuthorityUnavailable extends SubmissionError {
  readonly code = 'CONTINUITY_AUTHORITY_UNAVAILABLE';
  constructor(message = 'Scoped pricing continuity has not been governed for this basket yet.') {
    super(409, message);
  }
}

/** Acceptance refusal: the recorded evidence no longer matches live continuity. */
export class ContinuityChanged extends SubmissionError {
  readonly code = 'CONTINUITY_CHANGED';
  constructor(message = 'Quote terms changed. Request and review a fresh quote.') {
    super(409, message);
  }
}

interface ActiveScopedVersion {
  profileId: string;
  format: 'DIGITAL' | 'PHYSICAL';
  version: PricingProfileVersion;
}

/**
 * Every currently active scoped version. Read under the pricing configuration
 * fence, which every writer of scoped state already holds.
 */
async function readActiveScopedVersions(tx: Prisma.TransactionClient): Promise<ActiveScopedVersion[]> {
  const rows = await tx.$queryRaw<{ profileId: string; format: 'DIGITAL' | 'PHYSICAL'; versionId: string }[]>`
    SELECT s."profileId", s."format", e."versionId"
      FROM "PricingScopeState" s JOIN "PricingScopeEvent" e ON e."id" = s."eventId"
     WHERE e."action" = 'ACTIVATE'
     ORDER BY s."profileId" COLLATE "C", s."format" COLLATE "C"`;
  if (rows.length > 4000) throw new ContinuityChanged('Scoped pricing state is inconsistent.');
  if (!rows.length) return [];
  const versions = await tx.pricingProfileVersion.findMany({
    where: { id: { in: [...new Set(rows.map(row => row.versionId))] } }, orderBy: { id: 'asc' },
  });
  return rows.map(row => {
    const version = versions.find(candidate => candidate.id === row.versionId && candidate.profileId === row.profileId);
    if (!version) throw new ContinuityChanged('Scoped pricing state references a missing version.');
    return { profileId: row.profileId, format: row.format, version };
  });
}

const sortedUnique = (values: readonly string[]) => [...new Set(values)].sort();

/**
 * The basket-independent projection every generation is derived from.
 *
 * Each digest covers every currently active scoped version rather than the one a
 * particular basket selected, because `PricingDependencyState` holds one digest
 * per (key, scope) and a quote must be able to compare against it.
 */
export interface ContinuityProjection {
  digests: ReadonlyMap<string, string>;
  active: ReadonlyMap<string, boolean>;
}

export function projectContinuity(active: readonly ActiveScopedVersion[]): ContinuityProjection {
  const fingerprints = new Map(active.map(entry => [entry.version.id, pricingComponentFingerprints(entry.version.configuration)]));
  const digitalActive = active.filter(entry => entry.format === 'DIGITAL');
  const physicalActive = active.filter(entry => entry.format === 'PHYSICAL');
  const digitalProfiles = sortedUnique(digitalActive.map(entry => entry.profileId));
  const physicalProfiles = sortedUnique(physicalActive.map(entry => entry.profileId));
  const allProfiles = sortedUnique(active.map(entry => entry.profileId));

  const componentDigest = (entries: readonly ActiveScopedVersion[], kind: 'SHARED_ECONOMICS' | 'DIGITAL_ECONOMICS' | 'PHYSICAL_ECONOMICS' | 'SHIPPING') =>
    digest({ domain: 'titchybooks:pricing-continuity-component:v1', engineVersion: 1, kind,
      content: sortedUnique(entries.map(entry => fingerprints.get(entry.version.id)![kind])) });

  /**
   * Selector history covers the selector semantics every live activation carries —
   * profile identity, kind, code and schedule boundaries — and deliberately not the
   * composite identity or its economics.
   *
   * Omitting the composite identity is what preserves a quote across an equivalent
   * replacement: a shipping-only version activated for both formats keeps the same
   * selector semantics, so this digest does not move. Including every live entry
   * rather than only coordinated composites is what makes a relevant selector
   * change visible, and de-duplicating across formats is what keeps a format-only
   * withdrawal from advancing a basket that still has live authority in its own
   * scope.
   */
  const selectorTuples = new Map<string, { profileId: string; kind: string; code: string | null; startsAt: string | null; endsAt: string | null }>();
  for (const entry of active) {
    const tuple = { profileId: entry.profileId, kind: entry.version.kind, code: entry.version.code,
      startsAt: entry.version.startsAt?.toISOString() ?? null, endsAt: entry.version.endsAt?.toISOString() ?? null };
    selectorTuples.set(JSON.stringify(tuple), tuple);
  }
  const selector = digest({ domain: 'titchybooks:pricing-continuity-selector:v1', engineVersion: 1,
    content: [...selectorTuples.values()].sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0)) });

  const authority = (scope: DependencyScope, profiles: readonly string[]) =>
    digest({ domain: 'titchybooks:pricing-continuity-authority:v1', engineVersion: 1, scope, content: profiles });

  const digests = new Map<string, string>([
    [refId({ key: 'SHARED_ECONOMICS', scope: 'ALL' }), componentDigest(active, 'SHARED_ECONOMICS')],
    [refId({ key: 'SELECTOR', scope: 'ALL' }), selector],
    [refId({ key: 'AUTHORITY', scope: 'ALL' }), authority('ALL', allProfiles)],
    [refId({ key: 'DIGITAL_ECONOMICS', scope: 'DIGITAL' }), componentDigest(digitalActive, 'DIGITAL_ECONOMICS')],
    [refId({ key: 'AUTHORITY', scope: 'DIGITAL' }), authority('DIGITAL', digitalProfiles)],
    [refId({ key: 'PHYSICAL_ECONOMICS', scope: 'PHYSICAL' }), componentDigest(physicalActive, 'PHYSICAL_ECONOMICS')],
    [refId({ key: 'SHIPPING', scope: 'PHYSICAL' }), componentDigest(physicalActive, 'SHIPPING')],
    [refId({ key: 'AUTHORITY', scope: 'PHYSICAL' }), authority('PHYSICAL', physicalProfiles)],
  ]);

  // Authority exists only where a governed activation established it. A pair whose
  // scope has no live activation is withdrawn, which both fails closed for new
  // evidence and advances the generation so an older quote cannot be spent.
  const activeFlags = new Map<string, boolean>([
    [refId({ key: 'SHARED_ECONOMICS', scope: 'ALL' }), active.length > 0],
    [refId({ key: 'SELECTOR', scope: 'ALL' }), active.length > 0],
    [refId({ key: 'AUTHORITY', scope: 'ALL' }), allProfiles.length > 0],
    [refId({ key: 'DIGITAL_ECONOMICS', scope: 'DIGITAL' }), digitalActive.length > 0],
    [refId({ key: 'AUTHORITY', scope: 'DIGITAL' }), digitalProfiles.length > 0],
    [refId({ key: 'PHYSICAL_ECONOMICS', scope: 'PHYSICAL' }), physicalActive.length > 0],
    [refId({ key: 'SHIPPING', scope: 'PHYSICAL' }), physicalActive.length > 0],
    [refId({ key: 'AUTHORITY', scope: 'PHYSICAL' }), physicalProfiles.length > 0],
  ]);

  return { digests, active: activeFlags };
}

export async function readContinuityProjection(tx: Prisma.TransactionClient): Promise<ContinuityProjection> {
  return projectContinuity(await readActiveScopedVersions(tx));
}

interface DependencyStateRow {
  dependencyKey: string;
  scope: string;
  generation: number;
  eventId: string;
  active: boolean;
  contentDigest: string;
}

async function readDependencyStates(tx: Prisma.TransactionClient): Promise<Map<string, DependencyStateRow>> {
  const rows = await tx.$queryRaw<DependencyStateRow[]>`
    SELECT s."dependencyKey", s."scope", s."generation", s."eventId", s."active", e."contentDigest"
      FROM "PricingDependencyState" s JOIN "PricingDependencyEvent" e ON e."id" = s."eventId"
     ORDER BY s."dependencyKey" COLLATE "C", s."scope" COLLATE "C"`;
  const states = new Map<string, DependencyStateRow>();
  for (const row of rows) {
    if (!ALL_DEPENDENCY_REFS.some(ref => ref.key === row.dependencyKey && ref.scope === row.scope)) continue;
    states.set(`${row.dependencyKey}/${row.scope}`, row);
  }
  return states;
}

type DependencyAction = 'ACTIVATED' | 'WITHDRAWN' | 'REENABLED' | 'CONTENT_CHANGED' | 'SELECTOR_CHANGED';

function transitionAction(key: DependencyKey, previous: DependencyStateRow | undefined, nextActive: boolean): DependencyAction {
  if (key === 'SELECTOR') return 'SELECTOR_CHANGED';
  if (key === 'AUTHORITY') {
    if (!nextActive) return 'WITHDRAWN';
    return previous && !previous.active ? 'REENABLED' : 'CONTENT_CHANGED';
  }
  if (!nextActive) return 'WITHDRAWN';
  return previous ? 'CONTENT_CHANGED' : 'ACTIVATED';
}

/**
 * Derives the changed semantic keys from an admitted scoped transition and
 * advances exactly those generations.
 *
 * Called inside the transition's own fenced transaction, after the scoped state
 * rows are written. A pair that has never been established is created at
 * generation 0 — that is the governed activation establishing continuity
 * authority, never a migration inventing one. A pair whose digest and authority
 * are unchanged is not touched at all, which is what preserves an unaffected
 * quote across an equivalent composite replacement.
 */
export async function syncDependencyContinuity(
  tx: Prisma.TransactionClient,
  input: { actorId: string | null; reason: string; profileId?: string | null; versionId?: string | null },
): Promise<{ advanced: DependencyRef[] }> {
  const projection = await readContinuityProjection(tx);
  const states = await readDependencyStates(tx);
  const advanced: DependencyRef[] = [];

  for (const ref of ALL_DEPENDENCY_REFS) {
    const id = refId(ref);
    const previous = states.get(id);
    const nextDigest = projection.digests.get(id);
    const nextActive = projection.active.get(id) === true;
    if (nextDigest === undefined) throw new ContinuityChanged('Scoped pricing continuity projection is incomplete.');

    if (!previous) {
      // Establishing authority is a governed act; a pair that is not live is not
      // created, so nothing is invented for a scope nobody has activated.
      if (!nextActive) continue;
      const eventId = randomUUID();
      await tx.$executeRaw`INSERT INTO "PricingDependencyEvent"
        ("id", "dependencyKey", "scope", "generation", "previousEventId", "contentDigest", "action", "profileId", "versionId", "actorId", "reason")
        VALUES (${eventId}, ${ref.key}, ${ref.scope}, 0, NULL, ${nextDigest}, ${transitionAction(ref.key, undefined, true)}::text,
          ${input.profileId ?? null}, ${input.versionId ?? null}, ${input.actorId}, ${input.reason})`;
      await tx.$executeRaw`INSERT INTO "PricingDependencyState" ("dependencyKey", "scope", "generation", "eventId", "active", "updatedAt")
        VALUES (${ref.key}, ${ref.scope}, 0, ${eventId}, true, CURRENT_TIMESTAMP)`;
      advanced.push(ref);
      continue;
    }

    if (previous.contentDigest === nextDigest && previous.active === nextActive) continue;

    const eventId = randomUUID();
    await tx.$executeRaw`INSERT INTO "PricingDependencyEvent"
      ("id", "dependencyKey", "scope", "generation", "previousEventId", "contentDigest", "action", "profileId", "versionId", "actorId", "reason")
      VALUES (${eventId}, ${ref.key}, ${ref.scope}, ${previous.generation + 1}, ${previous.eventId}, ${nextDigest},
        ${transitionAction(ref.key, previous, nextActive)}::text, ${input.profileId ?? null}, ${input.versionId ?? null},
        ${input.actorId}, ${input.reason})`;
    await tx.$executeRaw`UPDATE "PricingDependencyState"
      SET "generation" = ${previous.generation + 1}, "eventId" = ${eventId}, "active" = ${nextActive},
          "updatedAt" = CURRENT_TIMESTAMP
      WHERE "dependencyKey" = ${ref.key} AND "scope" = ${ref.scope}`;
    advanced.push(ref);
  }

  return { advanced };
}

/**
 * Records the applicable evidence for a freshly issued quote.
 *
 * Every applicable pair must already hold live authority: the database refuses an
 * evidence row that does not match current continuity state, and this refuses it
 * first so the buyer sees an actionable refusal instead of a constraint error.
 */
export async function recordQuoteDependencyEvidence(
  tx: Prisma.TransactionClient,
  quoteId: string,
  formats: readonly ('DIGITAL' | 'PHYSICAL')[],
): Promise<void> {
  const refs = applicableDependencyRefs(formats);
  const states = await readDependencyStates(tx);
  for (const ref of refs) {
    const state = states.get(refId(ref));
    if (!state || !state.active) throw new ContinuityAuthorityUnavailable();
    await tx.checkoutQuoteDependency.create({ data: {
      quoteId, dependencyKey: ref.key, scope: ref.scope, generation: state.generation, contentDigest: state.contentDigest,
    } });
  }
}

/**
 * Acceptance check. Evidence must be exactly the applicable set, and every pair
 * must still match live continuity: same generation, same digest, live authority.
 *
 * This is the application half of `marketplace_require_quote_dependency_evidence`;
 * the database repeats it inside the order seal so a writer that skips this
 * function is still refused.
 */
export async function requireQuoteDependencyContinuity(
  tx: Prisma.TransactionClient,
  quoteId: string,
  formats: readonly ('DIGITAL' | 'PHYSICAL')[],
): Promise<void> {
  const refs = applicableDependencyRefs(formats);
  const recorded = await tx.checkoutQuoteDependency.findMany({ where: { quoteId }, orderBy: [{ dependencyKey: 'asc' }, { scope: 'asc' }] });
  if (recorded.length !== refs.length) throw new ContinuityChanged();
  for (const ref of refs) {
    const row = recorded.find(entry => entry.dependencyKey === ref.key && entry.scope === ref.scope);
    if (!row) throw new ContinuityChanged();
  }
  const states = await readDependencyStates(tx);
  for (const ref of refs) {
    const row = recorded.find(entry => entry.dependencyKey === ref.key && entry.scope === ref.scope)!;
    const state = states.get(refId(ref));
    if (!state || !state.active || state.generation !== row.generation || state.contentDigest !== row.contentDigest) {
      throw new ContinuityChanged();
    }
  }
  // Defence in depth: the state rows above are derived, so also recompute the
  // projection and confirm the recorded digests still describe today's scope.
  const projection = await readContinuityProjection(tx);
  for (const ref of refs) {
    const row = recorded.find(entry => entry.dependencyKey === ref.key && entry.scope === ref.scope)!;
    if (projection.digests.get(refId(ref)) !== row.contentDigest || projection.active.get(refId(ref)) !== true) {
      throw new ContinuityChanged();
    }
  }
}
