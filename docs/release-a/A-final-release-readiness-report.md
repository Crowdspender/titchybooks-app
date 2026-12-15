# Deliverable A — Final release-readiness report

**Release A:** controlled, invite-only production user testing on
`app.titchybooks.com`.

> **Production audit: 35/100, Blocked.** There is no identifiable release
> candidate, hosted CI has never run, the dependency audit is red with no
> patched path, the Vercel project mapping is contradictory and marked NO-GO,
> and Release A's own PDF-download acceptance criterion depends on an
> administrator that has never been provisioned in production.

## Authorization boundary

This assessment is read-only with one exception: an owner-authorized addition of
a skip gate to `.github/workflows/ci.yml` (see Deliverable C, item C-2). No
commit, push, deployment, migration or production configuration change was made.
No existing uncommitted work was overwritten, discarded or silently reconciled.
No choice was made between the competing administrator-provisioning
architectures.

`docs/launch-readiness-report.md`, and specifically its **December 7 controlling
section**, is treated as authoritative.

## Scoring basis

| Cap | Condition                                                                                             | Applies |
| --- | ----------------------------------------------------------------------------------------------------- | ------- |
| 69  | No rollback path tied to an identifiable candidate; no green gate can be tied to a serving deployment | **Yes** |
| 84  | CI is not green                                                                                       | **Yes** |
| 84  | Launch-critical path not tested end to end                                                            | **Yes** |

The underlying score is below every cap.

## Release A acceptance criteria

| #  | Criterion                                               | Verdict                                                            |
| -- | ------------------------------------------------------- | ------------------------------------------------------------------ |
| 1  | One reconciled and identifiable release candidate       | **FAIL**                                                           |
| 2  | Successful hosted CI qualification                      | **FAIL** — never run hosted; audit gate red                        |
| 3  | Clean TypeScript and production build                   | **PARTIAL** — typecheck clean; build unverified for this candidate |
| 4  | Current browser qualification                           | **FAIL** — missing current qualification                           |
| 5  | Verified production configuration                       | **FAIL**                                                           |
| 6  | Verified restore point and recovery procedure           | **FAIL**                                                           |
| 7  | No unintended marketplace financial capabilities        | **PASS in source** — needs deployed verification                   |
| 8  | No regressions in Studio or existing user functionality | **UNVERIFIED** for this candidate                                  |
| 9  | Basic monitoring and operational ownership              | **FAIL**                                                           |
| 10 | Approved, reversible deployment procedure               | **FAIL**                                                           |

## What is genuinely good

The source is not the problem. Across 339 integration failures, **zero genuine
application defects were identified**. The unit lane is fully green (133 files /
4170 tests) and `tsc --noEmit` is clean. The dormant-marketplace financial gate
is correctly implemented as a compiled constant with no bypass — no environment
variable, header, cookie, database row, toggle or enable endpoint. The audit
chain, session registry, WebAuthn verifier binding and private-response headers
are present and well reasoned. The security and operations documentation is
unusually rigorous.

## Findings by dimension

### Repository and architecture

There is **no candidate SHA**. `test-results/existing-production-readiness/.git`
is an 82-byte file: the candidate is a git worktree of the same repository in
detached HEAD at `22e1e26` — the same commit as main. It carries 136 changed
paths of uncommitted work. The only frozen manifest in the repository,
`docs/candidate-manifest-20261205.json`, describes a **different, older**
candidate bound to `9772279`.

Main's working tree carries a **different** 94-path uncommitted overlay on the
same commit. The two are not supersets of each other: they encode different
authorization models on **19 shared modified paths**, including
`prisma/schema.prisma`, `src/lib/auth/webauthn.ts`,
`src/lib/marketplace/step-up-guard.ts` and six integration tests.

### The decisive dependency

PDF download is gated on administrator approval. `src/lib/pdf/download.ts:82`
permits a download only when
`submission.userId === actor.id && submission.status === 'APPROVED'`; otherwise
it requires
`requireAdminException(actor.id, 'submission-pdf:privileged-artifact')`.
Approval happens in `src/app/api/admin/submissions/[id]/route.ts`, wrapped in
`withAdminRoute('submissions/[id]',
'mutation', …)` — passkey MFA elevation is
mandatory.

**Release A's "PDF rendering and download" criterion therefore cannot be
demonstrated without a provisioned, elevated administrator.** No administrator
has ever been provisioned in production, `AUTH_BOOTSTRAP_ROOTS_PRODUCTION` is
unverified, and the provisioning architecture is exactly what the controlling
instruction defers. This is a finding, not a recommendation.

### CI

The two-database split is structurally sound and now carries an ordinary-lane
skip gate. But it has **never run on hosted GitHub Actions**, branch protection
is unverified, and the first step of the `test` job —
`npm run audit:dependencies` — exits 1, so every later gate never executes. The
workflow-contract checker is untracked and uninvoked, so it cannot run on a
clean hosted checkout.

### Infrastructure

The repository links to Vercel project `titchybooks`; the report states
production is served by `dave-frenchs-projects/titchybooks-app`; the runbook
marks the mapping unverified and NO-GO. Two build-time traps affect Release A
directly: CSP `connect-src` is derived from `S3_BUCKET_NAME` and `AWS_REGION` at
build time, so a regional bucket is blocked if either is absent; and CSP/HSTS
are conditional on `NODE_ENV === 'production'`, which `next build` preserves
rather than forces.

### Operations

No alert threshold is approved, so no alert fires. Responder roles are unbound
to named individuals. `APPROVED_TEMPLATES` is empty, so every commerce
notification parks as `AWAITING_APPROVAL`. `expiry-backlog` and `stale-backup`
have no observation source. No restore point is verified, and
`20261110100000_drop_deprecated_user_business_columns` is destructive with no
down migration.

## Evidence checked

`git status/log/diff/show` on both worktrees; `.vercel/project.json`;
`docs/launch-readiness-report.md`; `docs/operations-runbook.md`;
`docs/deployment-migration-checklist.md`;
`.qoder/plans/Existing_Production_Launch_Readiness_9616e109.md`;
`docs/candidate-manifest-20261205.json`; `.github/workflows/ci.yml`;
`vitest.integration.config.mts`; `scripts/test-db.ts`;
`scripts/test-environment.mts`; `next.config.ts`; `.env.example`;
`src/lib/pdf/download.ts`; `src/app/api/admin/submissions/[id]/route.ts`;
`src/lib/marketplace/financial-gate.ts`; `src/lib/auth/admin-access.ts`;
`src/lib/auth/session-registry.ts`; `src/lib/marketplace/step-up-guard.ts`; the
ANSI-stripped full-lane log and its per-file classification; the historical
ordinary CI report; the Vitest 4.1.12 CLI option table.

## Evidence missing

A hosted GitHub Actions run for the split; a live Neon ledger, checksum, role
and trigger query; the Vercel project, team, domain and candidate-SHA mapping;
production environment variable values and scopes; a real customer-inbox
delivery; any production administrator inventory.

## Next action

Owner decision on **B01 + B03**: name the Release A candidate and rule which
artifact controls. Every other item sequences from that.
