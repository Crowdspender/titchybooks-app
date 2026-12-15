# Roots-only administrator appointment runbook

Operator procedure for appointing the first financial administrator through the
production-supported roots-only bootstrap protocol.

Script: `scripts/auth-roots-ceremony.mts`
Protocol: `src/lib/auth/bootstrap.ts` (`proposeBootstrapManifest`, `activateBootstrapManifest`)

---

## 0. Standing blockers — read before starting

| # | Blocker | Effect |
|---|---|---|
| B1 | **Release composition is undecided.** The working tree's `src/lib/auth/audit.ts` calls `public.auth_audit_lock` / `public.auth_audit_append`, which **do not exist in production**. Only `origin/master`'s `audit.ts` (direct Prisma on `SecurityAuditEvent` + `SecurityAuditChainHead`) is production-supported. | The appointment cannot run against a production build until the owner decides which modules ship. |
| B2 | The working tree's `bootstrap.ts` carries `LEGACY_BOOTSTRAP_DISABLED` guards that refuse any non-`LOCAL` or pinned deployment. **These guards are preserved and must not be removed, weakened or bypassed.** | On a build carrying them, `propose`/`activate` refuse outside `LOCAL`. That refusal is correct. |
| B3 | No migrations are authorised. | The ceremony cannot create or alter schema. |

This runbook describes the procedure. It does **not** authorise running it against
production. Owner approval is required before each write step.

---

## 1. Roles

| Role | Count | Must be |
|---|---|---|
| Root key holder | exactly 2 | Independent humans, independent Ed25519 keys, distinct `keyId`s |
| Financial administrator | exactly 1 | A third human. **Must not be either root holder.** |

The administrator-must-not-be-a-root-holder rule is enforced twice:

- **In code** — `assertAppointeeIsNotARootHolder` in the script refuses a proposal
  whose declared root-holder identities or account lists overlap the appointed
  principal.
- **Out of band** — independent identity verification of all three humans (§3).
  The code check can only compare what an operator declared; it cannot verify that
  two humans are genuinely different people.

## 2. Preconditions

1. Owner has approved the release composition and a production build exists that
   uses the production-supported `audit.ts` (blocker B1 resolved).
2. `AUTH_ENVIRONMENT` is set to the target environment and is not `LOCAL` unless
   this is genuinely a local rehearsal.
3. `AUTH_BOOTSTRAP_ROOTS_<ENV>` contains **two** entries, `keyId:base64url(SPKI DER)`,
   one per root holder. The protocol refuses fewer than two.
4. `AUTH_BOOTSTRAP_PIN_JSON` and `AUTH_BOOTSTRAP_PIN_SHA256` are **unset**. The
   script refuses when either is present and will not clear them.
5. `WEBAUTHN_RP_ID_<ENV>` and `WEBAUTHN_ORIGINS_<ENV>` match the manifest exactly.
6. The administrator already has a passkey enrolled on the target account.
7. `AUTH_ROOTS_CEREMONY_DATABASE_URL` is exported for the operator session only.
   It never falls back to `DATABASE_URL` or `DIRECT_URL`.

## 3. Independent identity verification (human control)

Before any signing:

- Verify each root holder's identity against government-issued photo ID, in person
  or over a video call where the document and the face are both visible.
- Verify the administrator's identity the same way, **separately** from both root
  holders.
- Record, for each of the three, the full legal name and the verification method,
  date and verifier. Do not record document numbers in this repository.
- Confirm the administrator's account is the one whose passkey was enrolled in §2.6.

Record each root holder's declared `humanId` and controlled `accounts` in the
proposal file (§4). The script compares these against the appointed principal.

## 4. Assess the existing ADMIN accounts

**Do not assume either existing ADMIN account is suitable.** For each:

- Identify the intended human owner.
- Confirm whether that human is one of the two root holders. If so, they are not
  eligible to be the administrator.
- Confirm identity verification is achievable for that human.
- Confirm the account holds a passkey for the target environment.

No role insertion and no direct SQL provisioning. Authority is granted only by
`activate` (§8).

## 5. Prepare the proposal file

```json
{
  "content": {
    "environment": "PRODUCTION",
    "rpId": "app.titchybooks.com",
    "origins": ["https://app.titchybooks.com"],
    "principals": [
      {
        "displayName": "<administrator full legal name>",
        "accounts": ["<administrator account id>"],
        "credentials": [
          {
            "accountId": "<administrator account id>",
            "credentialId": "<base64url credential id, exactly as stored>",
            "publicKeyDigest": "<64-hex publicKeyDigest() of the stored COSE key>",
            "rpId": "app.titchybooks.com",
            "environment": "PRODUCTION"
          }
        ],
        "capabilities": [
          { "capability": "FINANCIAL_APPROVAL", "expiresAt": null },
          { "capability": "FINANCIAL_EXECUTION", "expiresAt": null },
          { "capability": "PRICING_MANAGE", "expiresAt": null },
          { "capability": "PRICING_APPROVE", "expiresAt": null },
          { "capability": "ORDER_ADMINISTRATION", "expiresAt": null }
        ]
      }
    ]
  },
  "rootHolders": [
    { "keyId": "<root A keyId>", "humanId": "<root A full legal name>", "accounts": [] },
    { "keyId": "<root B keyId>", "humanId": "<root B full legal name>", "accounts": [] }
  ]
}
```

Constraints the protocol enforces and will refuse:

- `rpId` and `origins` must match the environment configuration exactly.
- An account may be bound to only one governed identity.
- A credential must belong to an account the identity binds, and to this RP/environment.
- `credentialId` must be base64url; `publicKeyDigest` must be 64 lowercase hex.
- A capability may be granted once per identity; `expiresAt` must be null or a future instant.
- Incident authority may not be combined with anything else.
- A recovery-approval capability may not coexist with a financial capability.

## 6. Plan — read-only, no database

```bash
npx tsx scripts/auth-roots-ceremony.mts plan \
  --proposal proposal.json \
  --revision <n>
```

Prints `manifestDigest`, `approvalDigest`, and for each root the **exact UTF-8
payload bytes** to sign. This step contacts no database and writes nothing.

Determine `<n>` with a read-only query against the target database:

```sql
SELECT COALESCE(MAX("revision"), 0) + 1 FROM "AuthBootstrapManifest" WHERE "environment" = 'PRODUCTION';
```

If the revision is wrong at propose time the protocol refuses with
`MANIFEST_REVISION` and reports the correct value.

## 7. Both roots sign, offline

Each root holder signs the payload printed for **their own `keyId`**:

```
titchybooks:auth-bootstrap-approval:v1\n<approvalDigest>\n<keyId>
```

The `keyId` is inside the signed bytes, so a signature cannot be replayed under a
different root. Produce an Ed25519 signature and record it as base64url.

The private key must never be pasted into a terminal, a file in this repository, or
a chat. Only the base64url signature is transferred.

Assemble:

```json
{ "approvals": [
  { "keyId": "<root A keyId>", "signature": "<base64url>" },
  { "keyId": "<root B keyId>", "signature": "<base64url>" }
] }
```

## 8. Propose — first write

```bash
AUTH_ROOTS_CEREMONY_DATABASE_URL=<operator-only url> \
npx tsx scripts/auth-roots-ceremony.mts propose \
  --proposal proposal.json \
  --approvals approvals.json \
  --correlation-id <id> \
  --confirm-database <expected database name>
```

The script prints the resolved database identity (`database`, `user`, `host`,
`port`) and **refuses** unless `--confirm-database` matches. It never prints the
connection string.

`propose` records the approved manifest. **It grants no authority.** The retention
guard on `AuthBootstrapManifest` makes every approval column immutable, so a
manifest row exists only once both approvals have verified.

## 9. Activate — grants authority

```bash
AUTH_ROOTS_CEREMONY_DATABASE_URL=<operator-only url> \
npx tsx scripts/auth-roots-ceremony.mts activate \
  --manifest-id <id from propose> \
  --correlation-id <id> \
  --confirm-database <expected database name>
```

Activation re-validates content, re-checks the digest, re-checks that both approval
roots are still configured, validates the **resulting** authority (not just this
manifest's incremental list), frees the slot of any grant whose validity has
elapsed, and then issues grants. A root withdrawn between approval and activation
blocks activation rather than being ignored.

## 10. Verify

Read-only checks, no credentials or PII in the output:

- The manifest is `activatedAt` non-null at the expected revision.
- The principal has exactly the intended capabilities.
- An audit event `BOOTSTRAP_MANIFEST_APPROVED` exists with both root key ids.
- The administrator can authenticate with the passkey and reach the financial
  surface only after the 15-minute elevation window.

## 11. Revocation

Revocation is the withdrawal path. Expiry alone is **not** an emergency control: a
grant whose validity has elapsed still occupies its single active slot until
something revokes it, and a later manifest revision only adds to the governed set.

```bash
# Named capabilities
AUTH_ROOTS_CEREMONY_DATABASE_URL=<operator-only url> \
npx tsx scripts/auth-roots-ceremony.mts revoke \
  --principal <principalId> \
  --capabilities FINANCIAL_EXECUTION,PRICING_APPROVE \
  --reason EMERGENCY_REVOCATION \
  --detail "<operator rationale>" \
  --correlation-id <id> \
  --confirm-database <expected database name>

# Every active grant for one principal
npx tsx scripts/auth-roots-ceremony.mts revoke \
  --principal <principalId> --all \
  --reason EMERGENCY_REVOCATION --detail "<rationale>" \
  --correlation-id <id> --confirm-database <expected database name>
```

Reasons: `APPOINTMENT_WITHDRAWN`, `EMERGENCY_REVOCATION`, `OPERATOR_REVOKED`.

Guarantees: `AuthGrant_retain` makes `revokedAt`/`revokedReason` write-once, so a
revocation cannot be rewritten or undone. The audit event commits in the same
transaction as the mutation. A revocation that would silently do nothing fails
closed with `GRANT_NOT_ACTIVE` rather than being recorded as a success. Revocation
is a library operation, not an HTTP surface, and is not reachable from a request body.

## 12. Recovery and re-appointment

If the administrator is lost, compromised or withdrawn:

1. Revoke every active grant (§11, `--all`). Do not attempt to "fix" the account.
2. Repeat §3 for the replacement administrator.
3. Repeat §5–§9. Re-appointment allocates the **next** revision; earlier revisions
   are retained, never overwritten.
4. Verify §10.

The two root holders are the recovery path. There is no other.

## 13. Refusals that must hold

Every one of these is a terminal refusal, not a warning:

- Fewer than two configured roots — `BOOTSTRAP_ROOTS_UNCONFIGURED`
- The same root signing twice — `BOOTSTRAP_ROOTS_NOT_DISTINCT`
- A signature from an unconfigured root — `BOOTSTRAP_ROOT_UNKNOWN`
- A signature that does not verify — `BOOTSTRAP_APPROVAL_INVALID`
- A root withdrawn between approval and activation — `BOOTSTRAP_ROOT_WITHDRAWN`
- Content that does not match its digest — `MANIFEST_TAMPERED`
- Recorded approvals that do not cover the manifest — `MANIFEST_APPROVAL_STALE`
- A wrong revision — `MANIFEST_REVISION`
- Incident authority combined with another capability — `INCIDENT_SEPARATION`
- A past capability expiry — `CAPABILITY_EXPIRY`
- A pinned configuration present — refused by the script and by the protocol
- A database identity mismatch — refused by the script before any write
- A build carrying `LEGACY_BOOTSTRAP_DISABLED` outside `LOCAL` — `LEGACY_BOOTSTRAP_DISABLED`

## 14. Rehearsal

`scripts/rehearse-roots-ceremony.mts` rehearses appointment, the refusals,
revocation, expiry and re-appointment against the real protocol functions with an
in-memory transaction double. It refuses to start if any database variable is set.

It is **not** a database rehearsal: it does not exercise activation, database
triggers, unique indexes, advisory locks or the audit chain. A database-backed
rehearsal remains outstanding and depends on blocker B1.
