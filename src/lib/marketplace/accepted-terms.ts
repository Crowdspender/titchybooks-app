import { createHash } from 'node:crypto';
import { readinessCanonicalJson } from './readiness-policy';
import type { ReadinessPolicyKind } from './readiness-policy';

/**
 * Accepted-terms evidence (M09, retrieval half).
 *
 * M09 requires that "the exact accepted versions/evidence can be retrieved
 * afterward" and that "document amounts reconcile to the accepted
 * tax-inclusive GBP snapshot". Both are content-independent: they are about
 * proving what was accepted, not about deciding what the customer was told.
 *
 * This module therefore delivers the retrieval and integrity half now, and
 * deliberately does NOT supply disclosure content. The required-disclosure
 * registry below is derived from
 * `docs/readiness-clarifications-and-decision-register.md` (section 6 and
 * decisions D01/D03/D07); it records WHICH disclosures acceptance evidence
 * must eventually contain. Every entry whose content is an approved policy
 * document is reported as missing until that document exists, because
 * engineering must not invent merchant identity, tax wording, hosted-access
 * terms or consumer acknowledgements.
 *
 * The evidence is derived from `marketplaceOrderView`, not from raw columns.
 * That projection already re-derives the accepted snapshot and throws when the
 * stored license, line amounts, artifact bindings or charge total disagree with
 * it. Building on it means there is exactly one integrity path, so this
 * evidence cannot drift from what the customer-facing order view enforces.
 */

/**
 * Disclosures acceptance evidence must contain before a marketplace sale is
 * lawful to have made. `captured` means the sealed order already records it.
 */
export const ACCEPTANCE_DISCLOSURES = [
  {
    id: 'personal-license',
    policyKind: 'DIGITAL_TERMS',
    decision: 'D03',
    summary: 'The exact personal-use license text and version the buyer accepted.',
    captured: true,
  },
  {
    id: 'included-files',
    policyKind: 'DIGITAL_TERMS',
    decision: 'D03',
    summary: 'Which files the purchase includes (print/fold PDF, optional reading PDF).',
    captured: true,
  },
  {
    id: 'merchant-identity',
    policyKind: 'COMMERCE_CORE',
    decision: 'D01',
    summary: 'The seller/merchant identity the buyer is contracting with.',
    captured: false,
  },
  {
    id: 'tax-and-receipt-behaviour',
    policyKind: 'COMMERCE_CORE',
    decision: 'D01',
    summary: 'Approved digital tax treatment and receipt/invoice behaviour.',
    captured: false,
  },
  {
    id: 'hosted-access-term',
    policyKind: 'DIGITAL_TERMS',
    decision: 'D03',
    summary:
      'The hosted-download availability term, disclosed separately from the license term. ' +
      'The register requires these to be distinct promises.',
    captured: false,
  },
  {
    id: 'supply-acknowledgement',
    policyKind: 'DIGITAL_TERMS',
    decision: 'D03',
    summary: 'The approved consumer supply acknowledgement captured at acceptance.',
    captured: false,
  },
  {
    id: 'cancellation-acknowledgement',
    policyKind: 'DIGITAL_TERMS',
    decision: 'D03',
    summary: 'The approved consumer cancellation acknowledgement captured at acceptance.',
    captured: false,
  },
  {
    id: 'privacy-consent',
    policyKind: 'PRIVACY',
    decision: 'D07',
    summary: 'Privacy consent where applicable, recorded separately from contractual permission.',
    captured: false,
  },
] as const satisfies ReadonlyArray<{
  id: string;
  policyKind: ReadinessPolicyKind;
  decision: string;
  summary: string;
  captured: boolean;
}>;

export type AcceptanceDisclosureId = (typeof ACCEPTANCE_DISCLOSURES)[number]['id'];

export interface DisclosureStatus {
  /** False until every required disclosure is captured from approved policy. */
  complete: boolean;
  captured: AcceptanceDisclosureId[];
  missing: Array<{ id: AcceptanceDisclosureId; policyKind: ReadinessPolicyKind; decision: string; summary: string }>;
}

/**
 * Machine-checkable disclosure completeness. Today this reports `complete:
 * false`, which is the correct answer: the acceptance path records the license
 * and included files, and nothing else that D01/D03/D07 require.
 *
 * This exists so the gap cannot be mistaken for a closed item. It is a
 * reporting function, not a gate: wiring it into `acceptMarketplaceQuote`
 * would change the financial acceptance transaction, and that change belongs
 * with the approved content rather than ahead of it. See the D01/D03 decision
 * brief for the exact attachment point.
 */
export function acceptanceDisclosureStatus(): DisclosureStatus {
  const captured = ACCEPTANCE_DISCLOSURES.filter(entry => entry.captured).map(entry => entry.id);
  const missing = ACCEPTANCE_DISCLOSURES.filter(entry => !entry.captured)
    .map(({ id, policyKind, decision, summary }) => ({ id, policyKind, decision, summary }));
  return { complete: missing.length === 0, captured, missing };
}

/**
 * The exact subset of a validated marketplace order this evidence needs.
 * `MarketplaceOrderView` satisfies it structurally, so the route passes the
 * projection straight through. Declaring the narrow shape keeps this module
 * testable without a database and keeps it from silently depending on
 * presentation fields it has no business reading.
 */
export interface AcceptedTermsInput {
  id: string;
  quoteAcceptedAt: string;
  currency: 'GBP';
  expectedMinorAmount: number;
  taxPence: number;
  shippingPence: number;
  shippingTaxPence: number;
  basketDiscountPence: number;
  license: { version: string; text: string };
  items: ReadonlyArray<{
    versionId: string;
    listingId: string;
    format: 'DIGITAL' | 'PHYSICAL';
    quantity: number;
    grossPence: number;
    netPence: number;
    taxPence: number;
    includedFiles: readonly string[];
  }>;
}

export interface AcceptedTermsEvidence {
  orderId: string;
  quoteId: string;
  /** When the buyer accepted the quote, and when the order items were sealed. */
  acceptedAt: string;
  sealedAt: string;
  currency: 'GBP';
  /** The accepted tax-inclusive GBP snapshot, exactly as charged. */
  chargePence: number;
  taxPence: number;
  shippingPence: number;
  shippingTaxPence: number;
  basketDiscountPence: number;
  license: { version: string; text: string };
  items: Array<{
    versionId: string;
    listingId: string;
    format: 'DIGITAL' | 'PHYSICAL';
    quantity: number;
    grossPence: number;
    netPence: number;
    taxPence: number;
    includedFiles: string[];
  }>;
  /**
   * Stable digest over the evidence body. Two readers of the same sealed order
   * must compute the same value, and any change to the accepted terms must
   * change it. It is derived from the order's own identifiers and amounts, so
   * it can be quoted in a dispute without disclosing the buyer.
   */
  evidenceDigest: string;
  /**
   * True because `marketplaceOrderView` throws unless the stored line amounts,
   * shipping, tax and charge total reconcile to the accepted snapshot. This
   * field records that the reconciliation was enforced, not merely asserted.
   */
  amountsReconciled: true;
  disclosure: DisclosureStatus;
}

/**
 * Projects the retrieval evidence for one sealed marketplace order. `view` must
 * already come from `marketplaceOrderView`, so every integrity assertion has
 * been enforced before this runs.
 */
export function acceptedTermsEvidence(
  view: AcceptedTermsInput,
  meta: { quoteId: string; sealedAt: Date },
): AcceptedTermsEvidence {
  const body = {
    domain: 'titchybooks:accepted-terms-evidence:v1' as const,
    orderId: view.id,
    quoteId: meta.quoteId,
    acceptedAt: view.quoteAcceptedAt,
    currency: view.currency,
    chargePence: view.expectedMinorAmount,
    taxPence: view.taxPence,
    shippingPence: view.shippingPence,
    shippingTaxPence: view.shippingTaxPence,
    basketDiscountPence: view.basketDiscountPence,
    license: view.license,
    items: [...view.items]
      .sort((a, b) => (a.versionId < b.versionId ? -1 : a.versionId > b.versionId ? 1 : a.format < b.format ? -1 : 1))
      .map(item => ({
        versionId: item.versionId,
        listingId: item.listingId,
        format: item.format,
        quantity: item.quantity,
        grossPence: item.grossPence,
        netPence: item.netPence,
        taxPence: item.taxPence,
        includedFiles: [...item.includedFiles].sort(),
      })),
  };
  return {
    orderId: view.id,
    quoteId: meta.quoteId,
    acceptedAt: view.quoteAcceptedAt,
    sealedAt: meta.sealedAt.toISOString(),
    currency: view.currency,
    chargePence: view.expectedMinorAmount,
    taxPence: view.taxPence,
    shippingPence: view.shippingPence,
    shippingTaxPence: view.shippingTaxPence,
    basketDiscountPence: view.basketDiscountPence,
    license: view.license,
    items: body.items,
    evidenceDigest: createHash('sha256').update(readinessCanonicalJson(body), 'utf8').digest('hex'),
    amountsReconciled: true,
    disclosure: acceptanceDisclosureStatus(),
  };
}
