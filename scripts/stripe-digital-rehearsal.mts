import { randomUUID } from 'node:crypto';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from 'node:fs/promises';
import { applyTestEnvironment, offlineTestEnvironment } from './test-environment.mts';

// Only offline preparation/qualification exists in Phase A. There is no key,
// environment flag, grant file, restart, or CLI option that activates later phases.
applyTestEnvironment(offlineTestEnvironment());
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { refuse, RehearsalRefused } = await import('./stripe-digital-rehearsal/journal.mts');
try {
  const args = process.argv.slice(2), mode = args[0];
  if (!mode || mode === 'status') {
    if (args.length > 1) refuse('UNEXPECTED_ARGUMENT');
    console.log(JSON.stringify({ phase: 'A', operationalSupport: 'NOT_IMPLEMENTED_OR_QUALIFIED',
      databaseAccess: false, providerCalls: 0, laterPhases: 'SEPARATE_APPROVAL_REQUIRED' }));
  } else {
    if (!['prepare', 'qualify'].includes(mode)) refuse('LATER_PHASE_NOT_IMPLEMENTED_OR_AUTHORIZED');
    if (args.length !== 1) refuse('UNEXPECTED_ARGUMENT');
    const { stageOffline, buildOffline } = await import('./stripe-digital-rehearsal/composition.mts');
    const { phaseAReportSchema } = await import('./stripe-digital-rehearsal/evidence.mts');
    const runId = randomUUID();
    console.log(JSON.stringify({ evidence: 'OFFLINE_STAGING_STARTED', runId }));
    const staged = await stageOffline(root, runId);
    if (mode === 'prepare') console.log(JSON.stringify({ evidence: 'OFFLINE_STAGING_ONLY', runId,
      sourceHash: staged.manifest.sourceHash, stagedHash: staged.manifest.stagedHash, patchAreas: staged.manifest.areas }));
    else {
      const result = await buildOffline(root, staged.output, staged.manifest);
      const report = phaseAReportSchema.parse({ schema: 1, phase: 'A', evidence: 'OFFLINE_ENGINEERING_ONLY', runId,
        sourceHash: staged.manifest.sourceHash, stagedHash: staged.manifest.stagedHash, sourceUnchanged: result.sourceUnchanged,
        buildQualified: result.buildQualified, buildHash: result.buildHash, buildExitCode: result.exitCode, guardDenials: result.guardDenials,
        databaseAccess: false, providerCalls: 0, paymentAcceptance: 'NOT_EXECUTED', syntheticIntegration: 'NOT_EXECUTED',
        browserVerification: 'NOT_EXECUTED', operationalSupport: 'NOT_IMPLEMENTED_OR_QUALIFIED',
        remainingApprovals: ['B_LOCAL_SETUP', 'C_SANDBOX_CLI', 'D_ONE_PAYMENT', 'E_STOP_PRESERVE'] });
      const file = await open(join(dirname(staged.output), 'offline-report.json'), 'wx', 0o600);
      try { await file.writeFile(JSON.stringify(report, null, 2)); await file.sync(); } finally { await file.close(); }
      console.log(JSON.stringify(report));
      if (!result.buildQualified) { console.error(result.diagnostics); process.exitCode = 1; }
    }
  }
} catch (error) {
  console.error(error instanceof RehearsalRefused ? error.code : 'OFFLINE_QUALIFICATION_FAILED');
  process.exitCode = 1;
}
