import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import {
  activateBootstrapManifest,
  bootstrapApprovalDigest,
  bootstrapApprovalPayload,
  bootstrapManifestDigest,
  proposeBootstrapManifest,
  publicKeyDigest,
  type BootstrapApprovalSignature,
  type BootstrapManifestContent,
} from '@/lib/auth/bootstrap';
import { resolveWebAuthnConfig } from '@/lib/auth/environment';
import type { AuthCapability } from '@/lib/auth/capabilities';
import { SYNTHETIC_APPROVAL_ROOT_IDS, signSyntheticApproval } from '../../scripts/synthetic-auth-roots.mts';
import { db } from './database';

// Real WebAuthn ceremonies for the browser lane.
//
// Nothing here stubs a factor. A Playwright CDP virtual authenticator performs
// the same navigator.credentials calls a physical authenticator would, the
// server verifies the resulting signature against the stored public key, and the
// credential only becomes usable after the governed bootstrap activation below.
// No production bypass, no test-only success path, and no password fallback
// exists anywhere in this file.

export interface VirtualAuthenticator {
  authenticatorId: string;
  detach(): Promise<void>;
}

/**
 * Attaches a user-verifying, resident-key CTAP2 authenticator to the page.
 *
 * `isUserVerified` and `automaticPresenceSimulation` are what a real
 * biometric/PIN authenticator reports; without them the server's mandatory
 * user-verification requirement would refuse every assertion.
 */
export async function attachVirtualAuthenticator(page: Page): Promise<VirtualAuthenticator> {
  const client = await page.context().newCDPSession(page);
  await client.send('WebAuthn.enable', { enableUI: false });
  const { authenticatorId } = await client.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return {
    authenticatorId,
    async detach() {
      await client.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId }).catch(() => undefined);
      await client.detach().catch(() => undefined);
    },
  };
}

/** Runs navigator.credentials.create() in the page and returns the JSON the server verifies. */
async function createCredential(page: Page, options: unknown) {
  return page.evaluate(async (raw) => {
    const source = raw as {
      challenge: string;
      user: { id: string; name: string; displayName: string };
      excludeCredentials?: Array<{ id: string; type: string; transports?: string[] }>;
      [key: string]: unknown;
    };
    const decode = (value: string) => {
      const padded = value.replace(/-/g, '+').replace(/_/g, '/');
      const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
      return Uint8Array.from(binary, (character) => character.charCodeAt(0));
    };
    const encode = (value: ArrayBuffer | Uint8Array) => {
      const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
      let binary = '';
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    };

    const credential = (await navigator.credentials.create({
      publicKey: {
        ...source,
        challenge: decode(source.challenge),
        user: { ...source.user, id: decode(source.user.id) },
        excludeCredentials: (source.excludeCredentials ?? []).map((entry) => ({
          ...entry,
          id: decode(entry.id),
        })),
      } as unknown as PublicKeyCredentialCreationOptions,
    })) as PublicKeyCredential | null;
    if (!credential) throw new Error('registration produced no credential');

    const response = credential.response as AuthenticatorAttestationResponse;
    return {
      id: credential.id,
      rawId: encode(credential.rawId),
      type: credential.type,
      clientExtensionResults: credential.getClientExtensionResults(),
      authenticatorAttachment: credential.authenticatorAttachment ?? undefined,
      response: {
        clientDataJSON: encode(response.clientDataJSON),
        attestationObject: encode(response.attestationObject),
        transports: response.getTransports?.() ?? [],
      },
    };
  }, options);
}

/** Runs navigator.credentials.get() in the page and returns the JSON the server verifies. */
async function getAssertion(page: Page, options: unknown) {
  return page.evaluate(async (raw) => {
    const source = raw as {
      challenge: string;
      allowCredentials?: Array<{ id: string; type: string; transports?: string[] }>;
      [key: string]: unknown;
    };
    const decode = (value: string) => {
      const padded = value.replace(/-/g, '+').replace(/_/g, '/');
      const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
      return Uint8Array.from(binary, (character) => character.charCodeAt(0));
    };
    const encode = (value: ArrayBuffer | Uint8Array) => {
      const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
      let binary = '';
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    };

    const credential = (await navigator.credentials.get({
      publicKey: {
        ...source,
        challenge: decode(source.challenge),
        allowCredentials: (source.allowCredentials ?? []).map((entry) => ({
          ...entry,
          id: decode(entry.id),
        })),
      } as unknown as PublicKeyCredentialRequestOptions,
    })) as PublicKeyCredential | null;
    if (!credential) throw new Error('assertion produced no credential');

    const response = credential.response as AuthenticatorAssertionResponse;
    return {
      id: credential.id,
      rawId: encode(credential.rawId),
      type: credential.type,
      clientExtensionResults: credential.getClientExtensionResults(),
      authenticatorAttachment: credential.authenticatorAttachment ?? undefined,
      response: {
        clientDataJSON: encode(response.clientDataJSON),
        authenticatorData: encode(response.authenticatorData),
        signature: encode(response.signature),
        userHandle: response.userHandle ? encode(response.userHandle) : undefined,
      },
    };
  }, options);
}

export interface EnrolledPasskey {
  credentialRecordId: string;
  credentialId: string;
  publicKey: string;
  status: string;
}

/**
 * Completes a real registration ceremony through the account security route.
 *
 * The credential this creates is PENDING and powerless. It cannot satisfy an
 * elevation until activateGovernedPrivileges() below activates it, which is the
 * whole point: enrollment alone must never grant authority.
 */
export async function enrollPasskey(page: Page): Promise<EnrolledPasskey> {
  const origin = new URL(page.url()).origin;
  const optionsResponse = await page.request.post('/api/account/security/factors', {
    headers: { Origin: origin },
    data: { action: 'REGISTER_OPTIONS' },
  });
  const optionsBody = (await optionsResponse.json()) as { options?: unknown; error?: string };
  if (!optionsResponse.ok() || !optionsBody.options) {
    throw new Error(`registration options refused: ${optionsResponse.status()} ${JSON.stringify(optionsBody)}`);
  }

  const attestation = await createCredential(page, optionsBody.options);

  const verifyResponse = await page.request.post('/api/account/security/factors', {
    headers: { Origin: origin },
    data: { action: 'REGISTER_VERIFY', response: attestation },
  });
  const verifyBody = (await verifyResponse.json()) as {
    enrolled?: boolean;
    credentialRecordId?: string;
    status?: string;
    error?: string;
  };
  if (!verifyResponse.ok() || !verifyBody.credentialRecordId) {
    throw new Error(`registration verification refused: ${verifyResponse.status()} ${JSON.stringify(verifyBody)}`);
  }

  const stored = await db.webAuthnCredential.findUnique({
    where: { id: verifyBody.credentialRecordId },
    select: { id: true, credentialId: true, publicKey: true, status: true },
  });
  if (!stored) throw new Error('the enrolled credential row is missing');
  return {
    credentialRecordId: stored.id,
    credentialId: stored.credentialId,
    publicKey: stored.publicKey,
    status: stored.status,
  };
}

export interface ElevationResult {
  verified: boolean;
  expiresAt: string;
  expiresInMs: number;
}

/**
 * Performs a real elevation ceremony against the administrator step-up route.
 * The server verifies the assertion signature, RP, origin and user verification.
 */
export async function elevateWithPasskey(page: Page): Promise<ElevationResult> {
  const origin = new URL(page.url()).origin;
  const optionsResponse = await page.request.post('/api/admin/marketplace/step-up', {
    headers: { Origin: origin },
    data: { action: 'OPTIONS' },
  });
  const optionsBody = (await optionsResponse.json()) as { options?: unknown; error?: string };
  if (!optionsResponse.ok() || !optionsBody.options) {
    throw new Error(`elevation options refused: ${optionsResponse.status()} ${JSON.stringify(optionsBody)}`);
  }

  const assertion = await getAssertion(page, optionsBody.options);

  const verifyResponse = await page.request.post('/api/admin/marketplace/step-up', {
    headers: { Origin: origin },
    data: { action: 'VERIFY', response: assertion },
  });
  const verifyBody = (await verifyResponse.json()) as Partial<ElevationResult> & { error?: string };
  if (!verifyResponse.ok() || verifyBody.verified !== true) {
    throw new Error(`elevation verification refused: ${verifyResponse.status()} ${JSON.stringify(verifyBody)}`);
  }
  return verifyBody as ElevationResult;
}

/**
 * Governed activation: two independent approvals under the synthetic roots the
 * lane environment installs, then activation of the exact enrolled public key.
 *
 * This is the only path that turns a pending credential into an active one and
 * the only path that creates a capability grant. Production roots are absent
 * from this repository, so nothing here can create governed privilege outside an
 * isolated environment.
 */
export async function activateGovernedPrivileges(input: {
  accountId: string;
  credential: EnrolledPasskey;
  capabilities: readonly AuthCapability[];
  displayName?: string;
}) {
  const environment = 'LOCAL' as const;
  const config = resolveWebAuthnConfig(environment);
  if (!config) {
    throw new Error('the browser lane must declare a LOCAL WebAuthn configuration');
  }

  const content: BootstrapManifestContent = {
    environment,
    revision: 1,
    rpId: config.rpId,
    origins: [...config.origins],
    principals: [
      {
        displayName: input.displayName ?? 'Synthetic governed operator',
        accounts: [input.accountId],
        credentials: [
          {
            accountId: input.accountId,
            credentialId: input.credential.credentialId,
            publicKeyDigest: publicKeyDigest(input.credential.publicKey),
            rpId: config.rpId,
            environment,
          },
        ],
        capabilities: input.capabilities.map((capability) => ({ capability, expiresAt: null })),
      },
    ],
  };

  return db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ revision: number }>>`
      SELECT COALESCE(MAX("revision"), 0)::int AS "revision"
        FROM "AuthBootstrapManifest"
       WHERE "environment" = ${environment}::"AuthEnvironment"
    `;
    const revision = (rows[0]?.revision ?? 0) + 1;
    const revisioned: BootstrapManifestContent = { ...content, revision };

    // The approval digest binds environment, revision and manifest content, so
    // the signatures below cannot be replayed into another manifest.
    const manifestDigest = bootstrapManifestDigest(revisioned);
    const approvalDigest = bootstrapApprovalDigest({ environment, revision, manifestDigest });
    const approvals = SYNTHETIC_APPROVAL_ROOT_IDS.map((keyId) => ({
      keyId,
      signature: signSyntheticApproval(bootstrapApprovalPayload(approvalDigest, keyId), keyId),
    })) as unknown as readonly [BootstrapApprovalSignature, BootstrapApprovalSignature];

    const proposed = await proposeBootstrapManifest(tx, {
      content: revisioned,
      approvals,
      correlationId: `synthetic-bootstrap-${randomUUID()}`,
    });
    return activateBootstrapManifest(tx, {
      manifestId: proposed.manifestId,
      correlationId: `synthetic-activation-${randomUUID()}`,
    });
  });
}
