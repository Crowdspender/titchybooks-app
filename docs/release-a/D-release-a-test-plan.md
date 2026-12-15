# Deliverable D — Release A test plan

Measurable pass/fail criteria for controlled, invite-only production user
testing on `app.titchybooks.com`. Marketplace financial administration and paid
order activation stay disabled.

## Gate D0 — candidate identity

A single named ref with a recorded binding digest. **Fail if** two overlays
remain, or no digest exists. **Current: FAIL** (B01).

## CI and build

| #   | Criterion             | Pass condition                                                                                                                                                                                          | Current                                      |
| --- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| D1  | Hosted CI             | `test`, `auth-role-isolation` and `restore` (PG16 **and** PG17) all green on the exact candidate SHA on hosted GitHub Actions; `audit:dependencies` exits 0, or an approved named exception is recorded | **FAIL** — never run hosted; audit red       |
| D2  | TypeScript            | `npm run typecheck` exit 0                                                                                                                                                                              | **PASS** (candidate)                         |
| D3  | Production build      | `npm run build` exit 0 **with `NODE_ENV=production`**; CSP and HSTS present on `/(.*)`                                                                                                                  | **UNVERIFIED**                               |
| D4  | Lint                  | `eslint . --max-warnings=0` exit 0                                                                                                                                                                      | **UNVERIFIED**                               |
| D5  | Unit lane             | 133 files / 4170 tests, 0 failed                                                                                                                                                                        | **PASS**                                     |
| D6  | Integration lane      | 39 files under the approved B26 exclusion, 0 failed; the ordinary-lane skip gate passes, so the skip set is exactly the three approved scratch-only titles                                              | **FAIL** — 320 failed, all Class A (**B14**) |
| D7  | Schema audit          | `scripts/test-db.ts schema-audit` exit 0 post-integration                                                                                                                                               | **UNVERIFIED**                               |
| D8  | Browser qualification | 9 specs pass, including a real passkey ceremony, verification enforcement and CSP/HSTS assertions                                                                                                       | **UNVERIFIED**                               |
| D9  | Design qualification  | 4 specs pass; 390 px and 1600 px baselines                                                                                                                                                              | **UNVERIFIED**                               |
| D10 | Restore qualification | PG16 **and** PG17 restore lanes green; the three scratch-only cases executed, not skipped                                                                                                               | **FAIL** — missing current qualification     |

## Core application

| #   | Criterion           | Pass condition                                                                                                                                             | Approval needed                         | Current                                                                                                                |
| --- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| D11 | Registration        | New account created; address **unverified**; no seeding path verifies an address                                                                           | No                                      | **UNVERIFIED** in production                                                                                           |
| D12 | Email verification  | Authenticated `SEND` → `sent: true`; single-use `CONFIRM` → `verified: true`; replay denied; `GET` → `405` with `Allow: POST`; **one real inbox delivery** | **Yes** — production transport          | **FAIL** — route returns 404 on the serving build; no real inbox proof                                                 |
| D13 | Session management  | Individual revocation, revoke-all, epoch advance, 12 h privileged bound, 30 d ordinary bound                                                               | No                                      | **PASS in the integration lane** — `auth-governance` 43/43, `admin-step-up-guard` 16/16; unverified in production      |
| D14 | Passkey             | Enrol, assert, elevate inside 15 min, refuse outside; revoke ends the window                                                                               | **Yes** — production ceremony           | **UNVERIFIED**                                                                                                         |
| D15 | User dashboard      | Own submissions only; cross-user access denied                                                                                                             | No                                      | **UNVERIFIED**                                                                                                         |
| D16 | Studio / editor     | Create, edit, upload, save, resume, submit; draft recovery                                                                                                 | No                                      | **UNVERIFIED**                                                                                                         |
| D17 | Image upload        | Presigned PUT succeeds **in the browser** against the regional S3 endpoint under the deployed CSP                                                          | **Yes** — production S3 and CSP         | **FAIL risk** — B15                                                                                                    |
| D18 | Eight-page booklet  | 8 pages created and previewed                                                                                                                              | No                                      | **UNVERIFIED**                                                                                                         |
| D19 | PDF rendering       | Print and reading artifacts produced; manifest matches revision and key                                                                                    | No                                      | **UNVERIFIED**                                                                                                         |
| D20 | **PDF download**    | Owner downloads own `APPROVED` PDF; non-approved denied; cross-owner denied                                                                                | **No** — outside the Release A1 journey | **EXCLUDED** — **B02** decided: the journey was narrowed rather than an administrator-provisioning architecture chosen |
| D21 | Project persistence | Reload restores state; concurrent edit fences hold                                                                                                         | No                                      | **UNVERIFIED**                                                                                                         |
| D22 | Layouts             | 390 px and 1600 px; no input zoom, overlap or blocked submission                                                                                           | No                                      | **UNVERIFIED**                                                                                                         |
| D23 | Security boundaries | `ADMIN_PRIVATE_HEADERS` on every admin response; `Cache-Control: private, no-store, max-age=0`; no secret or personal data in logs                         | No                                      | **PARTIAL**                                                                                                            |

## Release gates

| #   | Criterion                | Pass condition                                                                                                                                                               | Current                                          |
| --- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| D24 | Marketplace containment  | All four `MARKETPLACE_BUILD_CAPABILITIES` false; `READINESS_DEPLOYMENT_INPUT` null; activation SQL quarantined; every finance route returns 503 with no provider side effect | **PASS in source** — needs deployed verification |
| D25 | Production configuration | Every environment variable verified in the correct scope; `AUTH_BOOTSTRAP_*` absent from all Vercel scopes                                                                   | **FAIL** — B10                                   |
| D26 | Restore point            | PITR branch created and a restore demonstrated on an isolated target                                                                                                         | **FAIL** — B08                                   |
| D27 | Monitoring               | At least `queue-heartbeat` and `stale-payment-attempt` thresholds approved; responder roles bound to named people; `/api/health` monitored at 1 minute                       | **FAIL** — B16                                   |
| D28 | Deployment procedure     | Approved, reversible, with a named rollback path                                                                                                                             | **FAIL** — B01, B09                              |

## Approval split

**No approval needed (local lanes, after the Class C/D/E fixture fixes):** D11,
D13, D15, D16, D18, D19, D21, D22, D23.

**Explicit approval needed:** D12 (real inbox), D14 (production passkey
ceremony), D17 (production S3 and CSP verification).

**Removed from scope:** D20. The owner narrowed the Release A1 journey rather
than choose an administrator-provisioning architecture, so the deferred decision
stays deferred and the provisioning work is preserved untouched.

## The decisive row — decided by scope, not by architecture

**B02 is decided: PDF download is excluded from Release A1.** The owner narrowed
the journey rather than choose between the competing administrator-provisioning
architectures, so the choice the controlling instruction defers remains unmade.

The dependency underneath is unchanged and still real.
`src/lib/pdf/download.ts:82` permits a download only when
`submission.userId === actor.id && submission.status === 'APPROVED'`; otherwise
it requires
`requireAdminException(actor.id, 'submission-pdf:privileged-artifact')`.
Approval runs through `withAdminRoute('submissions/[id]', 'mutation', …)`, so
passkey MFA elevation is mandatory. No administrator has ever been provisioned
in production, and `AUTH_BOOTSTRAP_ROOTS_PRODUCTION` is unverified. PDF download
is therefore **unproven rather than fixed** — it now sits outside the Release A1
journey instead of blocking it, and **B03 remains open** on the untracked
provisioning migration, table, service, CLI, fixture and test.
