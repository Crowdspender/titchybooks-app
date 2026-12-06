import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto';

// Synthetic approval roots for isolated qualification only.
//
// Governed bootstrap requires two independent approvals signed under externally
// governed public roots, and production roots are deliberately absent from this
// repository so nothing in it can create governed privilege outside an isolated
// environment. These roots are derived deterministically from a fixed,
// repository-visible context string, so the Playwright configuration can install
// their public halves into the lane environment and the fixture can sign with
// their private halves without any key material being committed or generated at
// a point where the server and the test process could disagree.
//
// Nothing here is a production input. An environment that does not install
// AUTH_BOOTSTRAP_ROOTS_<ENV> still has no roots at all and refuses every
// approval.

const SEED_CONTEXT = 'titchybooks:synthetic-auth-approval-root:v1';

/**
 * PKCS#8 prefix for an Ed25519 private key whose 32-byte seed follows. Node has
 * no raw-seed import, so the DER wrapper is assembled explicitly.
 */
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

/** The two independent synthetic approvers. Distinct ids, distinct keys. */
export const SYNTHETIC_APPROVAL_ROOT_IDS = [
  'synthetic-approver-one',
  'synthetic-approver-two',
] as const;

export interface SyntheticApprovalRoot {
  keyId: string;
  privateKey: KeyObject;
  /** base64url SPKI DER, exactly what configuredBootstrapRoots() expects. */
  publicKeySpkiBase64Url: string;
}

export function syntheticApprovalRoot(keyId: string): SyntheticApprovalRoot {
  const seed = createHash('sha256').update(SEED_CONTEXT).update(keyId).digest();
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const publicKeySpkiBase64Url = createPublicKey(privateKey)
    .export({ format: 'der', type: 'spki' })
    .toString('base64url');
  return { keyId, privateKey, publicKeySpkiBase64Url };
}

/**
 * The exact `keyId:base64url(SPKI DER)` list an isolated environment installs.
 * Only ever used for a LOCAL qualification environment.
 */
export function syntheticApprovalRootsEnv(): string {
  return SYNTHETIC_APPROVAL_ROOT_IDS.map((keyId) => {
    const root = syntheticApprovalRoot(keyId);
    return `${root.keyId}:${root.publicKeySpkiBase64Url}`;
  }).join(',');
}

/** base64url Ed25519 signature over the exact approval payload bytes. */
export function signSyntheticApproval(payload: Buffer, keyId: string): string {
  return sign(null, payload, syntheticApprovalRoot(keyId).privateKey).toString('base64url');
}
