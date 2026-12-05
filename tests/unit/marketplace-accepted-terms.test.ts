import { describe, expect, it } from 'vitest';
import {
  ACCEPTANCE_DISCLOSURES,
  acceptanceDisclosureStatus,
  acceptedTermsEvidence,
  type AcceptedTermsInput,
} from '@/lib/marketplace/accepted-terms';

const line = (overrides: Partial<AcceptedTermsInput['items'][number]> = {}) => ({
  versionId: 'version-1',
  listingId: 'listing-1',
  format: 'DIGITAL' as const,
  quantity: 1,
  grossPence: 1200,
  netPence: 1000,
  taxPence: 200,
  includedFiles: ['print-fold-pdf', 'reading-pdf'],
  ...overrides,
});

const order = (overrides: Partial<AcceptedTermsInput> = {}): AcceptedTermsInput => ({
  id: 'order-1',
  quoteAcceptedAt: '2026-12-04T00:00:00.000Z',
  currency: 'GBP',
  expectedMinorAmount: 1200,
  taxPence: 200,
  shippingPence: 0,
  shippingTaxPence: 0,
  basketDiscountPence: 0,
  license: { version: 'personal-use-v1', text: 'Personal reading and printing only.' },
  items: [line()],
  ...overrides,
});

const meta = { quoteId: 'quote-1', sealedAt: new Date('2026-12-04T00:00:05.000Z') };

describe('required acceptance disclosures', () => {
  it('reports the register-derived set as incomplete today', () => {
    // This is the honest answer: the acceptance path records the license and
    // the included files, and nothing else that D01/D03/D07 require. The test
    // exists so the gap cannot silently read as a closed item.
    const status = acceptanceDisclosureStatus();
    expect(status.complete).toBe(false);
    expect(status.captured.sort()).toEqual(['included-files', 'personal-license']);
    expect(status.missing.map(entry => entry.id).sort()).toEqual([
      'cancellation-acknowledgement',
      'hosted-access-term',
      'merchant-identity',
      'privacy-consent',
      'supply-acknowledgement',
      'tax-and-receipt-behaviour',
    ]);
  });

  it('ties every required disclosure to an approved decision and policy kind', () => {
    for (const entry of ACCEPTANCE_DISCLOSURES) {
      expect(entry.decision).toMatch(/^D0\d$/);
      expect(entry.policyKind).toMatch(/^(COMMERCE_CORE|DIGITAL_TERMS|PRIVACY)$/);
      expect(entry.summary.length).toBeGreaterThan(10);
    }
  });

  it('keeps the hosted-access term separate from the license term', () => {
    // The register requires these to be distinct promises, so a single
    // "license" entry must never be allowed to satisfy both.
    const ids = ACCEPTANCE_DISCLOSURES.map(entry => entry.id);
    expect(ids).toContain('personal-license');
    expect(ids).toContain('hosted-access-term');
  });
});

describe('accepted-terms evidence', () => {
  it('projects the accepted tax-inclusive GBP snapshot and a stable digest', () => {
    const evidence = acceptedTermsEvidence(order(), meta);
    expect(evidence).toMatchObject({
      orderId: 'order-1',
      quoteId: 'quote-1',
      currency: 'GBP',
      chargePence: 1200,
      taxPence: 200,
      amountsReconciled: true,
      license: { version: 'personal-use-v1' },
    });
    expect(evidence.evidenceDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(acceptedTermsEvidence(order(), meta).evidenceDigest).toBe(evidence.evidenceDigest);
  });

  it('changes the digest when any accepted amount or term changes', () => {
    const base = acceptedTermsEvidence(order(), meta).evidenceDigest;
    expect(acceptedTermsEvidence(order({ expectedMinorAmount: 1201 }), meta).evidenceDigest).not.toBe(base);
    expect(acceptedTermsEvidence(order({ license: { version: 'personal-use-v1', text: 'Different.' } }), meta).evidenceDigest).not.toBe(base);
    expect(acceptedTermsEvidence(order(), { ...meta, quoteId: 'quote-2' }).evidenceDigest).not.toBe(base);
  });

  it('normalizes item and file ordering so equal evidence digests equal', () => {
    const a = acceptedTermsEvidence(order({ items: [line({ versionId: 'version-1' }), line({ versionId: 'version-2' })] }), meta);
    const b = acceptedTermsEvidence(order({ items: [line({ versionId: 'version-2' }), line({ versionId: 'version-1' })] }), meta);
    expect(a.evidenceDigest).toBe(b.evidenceDigest);
    expect(a.items.map(item => item.versionId)).toEqual(['version-1', 'version-2']);
    expect(a.items[0].includedFiles).toEqual(['print-fold-pdf', 'reading-pdf']);
  });

  it('discloses no buyer identity, so the digest can be quoted in a dispute', () => {
    const serialized = JSON.stringify(acceptedTermsEvidence(order(), meta));
    for (const forbidden of ['email', 'userId', 'buyerId', 'name', 'address', 'postcode']) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it('carries the disclosure gap into every evidence projection', () => {
    expect(acceptedTermsEvidence(order(), meta).disclosure.complete).toBe(false);
  });
});
