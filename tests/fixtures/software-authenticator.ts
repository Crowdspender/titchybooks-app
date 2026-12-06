import { createHash, createSign, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';
import { toBase64Url } from '@/lib/auth/base64url';

// A software CTAP2 authenticator for the database lanes.
//
// Nothing here stubs a factor. The private key signs real ES256 assertions over
// the exact authenticator data and client data a hardware authenticator would
// produce, and the server verifies those signatures against the stored public
// key. Every rejection the regression matrix requires — a foreign signing key,
// a wrong RP ID, a wrong origin, a missing user verification, a counter that
// goes backwards — is produced by genuinely changing what is signed or
// asserted, never by a test-only bypass in application code.

const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;
const FLAG_BACKUP_ELIGIBLE = 0x08;
const FLAG_BACKUP_STATE = 0x10;
const FLAG_ATTESTED_CREDENTIAL_DATA = 0x40;

/** Minimal CBOR encoder: only the shapes a WebAuthn attestation object needs. */
function header(major: number, value: number): Buffer {
  const prefix = major << 5;
  if (value < 24) return Buffer.from([prefix | value]);
  if (value < 0x100) return Buffer.from([prefix | 24, value]);
  if (value < 0x10000) {
    const encoded = Buffer.alloc(3);
    encoded[0] = prefix | 25;
    encoded.writeUInt16BE(value, 1);
    return encoded;
  }
  const encoded = Buffer.alloc(5);
  encoded[0] = prefix | 26;
  encoded.writeUInt32BE(value, 1);
  return encoded;
}

function cborInt(value: number): Buffer {
  return value >= 0 ? header(0, value) : header(1, -1 - value);
}

function cborBytes(value: Uint8Array): Buffer {
  return Buffer.concat([header(2, value.length), Buffer.from(value)]);
}

function cborText(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8');
  return Buffer.concat([header(3, bytes.length), bytes]);
}

function cborMap(entries: ReadonlyArray<readonly [Buffer, Buffer]>): Buffer {
  return Buffer.concat([header(5, entries.length), ...entries.flatMap(([key, value]) => [key, value])]);
}

/** COSE_Key for an ES256 P-256 public key. */
function cosePublicKey(x: Buffer, y: Buffer): Buffer {
  return cborMap([
    [cborInt(1), cborInt(2)], // kty: EC2
    [cborInt(3), cborInt(-7)], // alg: ES256
    [cborInt(-1), cborInt(1)], // crv: P-256
    [cborInt(-2), cborBytes(x)],
    [cborInt(-3), cborBytes(y)],
  ]);
}

function authenticatorData(input: {
  rpId: string;
  flags: number;
  counter: number;
  attested?: { aaguid: Uint8Array; credentialId: Uint8Array; publicKey: Uint8Array };
}): Buffer {
  const head = Buffer.alloc(37);
  createHash('sha256').update(input.rpId, 'utf8').digest().copy(head, 0);
  head[32] = input.flags;
  head.writeUInt32BE(input.counter >>> 0, 33);
  if (!input.attested) return head;

  const length = Buffer.alloc(2);
  length.writeUInt16BE(input.attested.credentialId.length, 0);
  return Buffer.concat([
    head,
    Buffer.from(input.attested.aaguid),
    length,
    Buffer.from(input.attested.credentialId),
    Buffer.from(input.attested.publicKey),
  ]);
}

function clientData(type: 'webauthn.create' | 'webauthn.get', challenge: string, origin: string): Buffer {
  return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }), 'utf8');
}

function attestationObject(data: Buffer): Buffer {
  return cborMap([
    [cborText('fmt'), cborText('none')],
    [cborText('attStmt'), cborMap([])],
    [cborText('authData'), cborBytes(data)],
  ]);
}

export interface CeremonyOverrides {
  /** Sign with a key other than the published one, to prove verification is real. */
  foreignKey?: KeyObject;
  /** Assert or attest for a different relying party. */
  rpId?: string;
  /** Report a different origin in the signed client data. */
  origin?: string;
  userPresent?: boolean;
  userVerified?: boolean;
  backupEligible?: boolean;
  backupState?: boolean;
  /** Override the reported signature counter instead of advancing it. */
  counter?: number;
  /** Sign over client data whose challenge is not the issued one. */
  challenge?: string;
  /** Sign over client data whose type is not the ceremony's. */
  type?: 'webauthn.create' | 'webauthn.get';
}

export interface RegistrationResponseJSON {
  id: string;
  rawId: string;
  response: { clientDataJSON: string; attestationObject: string; transports: string[] };
  type: 'public-key';
  clientExtensionResults: Record<string, never>;
  authenticatorAttachment: 'platform';
}

export interface AuthenticationResponseJSON {
  id: string;
  rawId: string;
  response: {
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    userHandle: string;
  };
  type: 'public-key';
  clientExtensionResults: Record<string, never>;
  authenticatorAttachment: 'platform';
}

export class SoftwareAuthenticator {
  readonly credentialId: Uint8Array;
  readonly privateKey: KeyObject;
  readonly publicKeyCose: Uint8Array;
  readonly aaguid: Uint8Array;
  counter = 0;

  constructor(
    private readonly options: {
      rpId: string;
      origin: string;
      credentialId?: Uint8Array;
      userHandle?: Uint8Array;
      aaguid?: Uint8Array;
    },
  ) {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
    this.privateKey = privateKey;
    this.publicKeyCose = cosePublicKey(Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url'));
    this.credentialId = options.credentialId ?? randomBytes(32);
    this.aaguid = options.aaguid ?? Buffer.alloc(16);
    this.userHandle = options.userHandle ?? randomBytes(32);
  }
  get rpId(): string {
    return this.options.rpId;
  }

  get origin(): string {
    return this.options.origin;
  }

  /** The user handle this authenticator reports for a discoverable credential. */
  readonly userHandle: Uint8Array;

  private flags(overrides: CeremonyOverrides, attested: boolean): number {
    let flags = 0;
    if (overrides.userPresent !== false) flags |= FLAG_USER_PRESENT;
    if (overrides.userVerified !== false) flags |= FLAG_USER_VERIFIED;
    if (overrides.backupEligible) flags |= FLAG_BACKUP_ELIGIBLE;
    if (overrides.backupState) flags |= FLAG_BACKUP_STATE;
    if (attested) flags |= FLAG_ATTESTED_CREDENTIAL_DATA;
    return flags;
  }

  /** Produces a real registration response for the issued challenge. */
  attestation(challenge: string, overrides: CeremonyOverrides = {}): RegistrationResponseJSON {
    const data = authenticatorData({
      rpId: overrides.rpId ?? this.rpId,
      flags: this.flags(overrides, true),
      counter: overrides.counter ?? this.counter,
      attested: {
        aaguid: this.aaguid,
        credentialId: this.credentialId,
        publicKey: this.publicKeyCose,
      },
    });
    const client = clientData(
      overrides.type ?? 'webauthn.create',
      overrides.challenge ?? challenge,
      overrides.origin ?? this.origin,
    );
    return {
      id: toBase64Url(this.credentialId),
      rawId: toBase64Url(this.credentialId),
      response: {
        clientDataJSON: toBase64Url(client),
        attestationObject: toBase64Url(attestationObject(data)),
        transports: ['internal'],
      },
      type: 'public-key',
      clientExtensionResults: {},
      authenticatorAttachment: 'platform',
    };
  }

  /** Produces a real assertion for the issued challenge, advancing the counter. */
  assertion(challenge: string, overrides: CeremonyOverrides = {}): AuthenticationResponseJSON {
    if (overrides.counter === undefined) this.counter += 1;
    const data = authenticatorData({
      rpId: overrides.rpId ?? this.rpId,
      flags: this.flags(overrides, false),
      counter: overrides.counter ?? this.counter,
    });
    const client = clientData(
      overrides.type ?? 'webauthn.get',
      overrides.challenge ?? challenge,
      overrides.origin ?? this.origin,
    );
    const signature = createSign('SHA256')
      .update(Buffer.concat([data, createHash('sha256').update(client).digest()]))
      .sign(overrides.foreignKey ?? this.privateKey);
    return {
      id: toBase64Url(this.credentialId),
      rawId: toBase64Url(this.credentialId),
      response: {
        clientDataJSON: toBase64Url(client),
        authenticatorData: toBase64Url(data),
        signature: toBase64Url(signature),
        userHandle: toBase64Url(this.userHandle),
      },
      type: 'public-key',
      clientExtensionResults: {},
      authenticatorAttachment: 'platform',
    };
  }
}

/** A second, unrelated signing key, for proving a signature is actually checked. */
export function foreignSigningKey(): KeyObject {
  return generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
}
