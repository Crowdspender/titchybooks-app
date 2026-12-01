import { z } from 'zod';
import { policyDependencyManifest, readinessCanonicalJson, readinessHash, type ReadinessScope } from './readiness-policy';
import { readinessExpectedAuthoritySchema, type ReadinessExpectedAuthority } from './readiness-authority';
import { governedScopeCheckpoint, readinessBootstrapSchema, verifyReadinessGovernance,
  type VerifiedReadinessTrust } from './readiness-trust';

/** Independent, server-only deployment/custody input. This build deliberately has
 * no configured authority. No request, admin table, environment flag, local
 * journal, or database restore can replace this source. A future custody adapter
 * requires separate operational qualification; this is not a registration API. */
const READINESS_DEPLOYMENT_INPUT: unknown = null;

const deploymentSchema = z.object({
  bootstrap: readinessBootstrapSchema, registry: z.unknown(), checkpoint: z.unknown(),
  expected: z.array(readinessExpectedAuthoritySchema).min(1).max(3),
}).strict();
export interface ReadinessDeploymentAuthority {
  readonly trust: VerifiedReadinessTrust;
  readonly expected: Readonly<Partial<Record<ReadinessScope, ReadinessExpectedAuthority>>>;
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

/** Pure verification for a separately governed adapter. Calling this does not
 * install a runtime authority. Only public verification material is accepted. */
export function verifyReadinessDeploymentInput(raw: unknown, now: number): ReadinessDeploymentAuthority | null {
  try {
    if (raw === null) return null;
    const input = deploymentSchema.parse(JSON.parse(readinessCanonicalJson(raw)));
    if (new Set(input.expected.map(value => value.scope)).size !== input.expected.length) return null;
    const trust = verifyReadinessGovernance(input.registry, input.checkpoint, input.bootstrap, now);
    const expected: Partial<Record<ReadinessScope, ReadinessExpectedAuthority>> = {};
    const releaseDigest = input.expected[0].releaseDigest;
    for (const value of input.expected) {
      const checkpoint = governedScopeCheckpoint(trust, value.scope, now);
      if (value.environmentId !== checkpoint.environmentId || value.recoveryEpoch !== checkpoint.recoveryEpoch ||
          value.releaseDigest !== releaseDigest ||
          value.dependencyDigest !== readinessHash(policyDependencyManifest(value.scope, value.references))) return null;
      expected[value.scope] = value;
    }
    return freeze({ trust, expected });
  } catch { return null; }
}

/** Reverify freshness on every admission after lock waits. No cached readiness,
 * file reads, network calls, private keys, or invented business-policy defaults. */
export function loadReadinessDeploymentAuthority(now: number): ReadinessDeploymentAuthority | null {
  return verifyReadinessDeploymentInput(READINESS_DEPLOYMENT_INPUT, now);
}
