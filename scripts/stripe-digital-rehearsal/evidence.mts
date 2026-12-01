import { z } from 'zod';
import { grantSchema, type Grant } from './journal.mts';

export const phaseAReportSchema = z.object({ schema: z.literal(1), phase: z.literal('A'),
  evidence: z.literal('OFFLINE_ENGINEERING_ONLY'), runId: z.uuid(),
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/), stagedHash: z.string().regex(/^[a-f0-9]{64}$/),
  sourceUnchanged: z.literal(true), buildQualified: z.boolean(), buildHash: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  buildExitCode: z.number().int().nullable(), guardDenials: z.number().int().nonnegative(),
  databaseAccess: z.literal(false), providerCalls: z.literal(0), paymentAcceptance: z.literal('NOT_EXECUTED'),
  syntheticIntegration: z.literal('NOT_EXECUTED'), browserVerification: z.literal('NOT_EXECUTED'),
  operationalSupport: z.literal('NOT_IMPLEMENTED_OR_QUALIFIED'),
  remainingApprovals: z.tuple([z.literal('B_LOCAL_SETUP'), z.literal('C_SANDBOX_CLI'), z.literal('D_ONE_PAYMENT'), z.literal('E_STOP_PRESERVE')]) }).strict().superRefine((r, ctx) => {
    if (r.buildQualified && (r.buildExitCode !== 0 || !r.buildHash || r.guardDenials)) ctx.addIssue({ code: 'custom', message: 'Build qualification lacks bounded evidence' });
  });
export function minimizedGrantEvidence(raw: Grant) {
  const g = grantSchema.parse(raw);
  return Object.freeze({ evidence: 'SYNTHETIC_ONLY', stage: g.stage, creates: g.creates, calls: g.calls,
    responseBytes: g.responseBytes, deliveries: g.deliveries, pending: g.pending, errorCode: g.errorCode,
    requestHash: g.requestHash, wireHash: g.wireHash, paymentAcceptance: 'NOT_EXECUTED' });
}
export function redact(text: string) {
  return text.replace(/(?:[rs]k_(?:live|test)_[A-Za-z0-9]+|whsec_[A-Za-z0-9]+|cs_(?:test|live)_[A-Za-z0-9]+|https:\/\/checkout\.stripe\.com[^\s]*|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, '[REDACTED]');
}
