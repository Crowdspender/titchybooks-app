# Deliverable C — Exact files and changes required

Separated into work that is authorized now and work that must wait for owner
approval. Nothing in the authorized column touches authentication, database
schema, database roles, migrations, or financial controls.

## C.1 Authorized — completed

### C-2 — Ordinary-lane skip gate

**File:** `.github/workflows/ci.yml` (main working tree, uncommitted overlay)
**Change:** +27 lines, one new step inserted immediately after
`ordinary integration suite`.

The step is named
`require the ordinary suite's skips to match the approved scratch-only set`. It
runs `node --input-type=module` against `test-results/integration.json` and
asserts:

- `success === true`, `numTotalTests > 0`, `numFailedTests === 0`,
  `numTodoTests === 0`
- `testResults.flatMap(file => file.assertionResults).length === numTotalTests`
- the sorted set of assertion `fullName` values with `status !== 'passed'`
  equals exactly the three approved scratch-only titles
- `numPendingTests === approved.length`

**Why this and not a count:** a skipped assertion exits zero, so the ordinary
lane previously had no execution gate at all — unlike the isolated lane, which
already asserted `numPassedTests === numTotalTests`, `numPendingTests === 0` and
`assertions.every(test => test.status === 'passed')`. Asserting the exact set
means neither a new skip nor a silently disabled test can pass, and removing an
approved skip is also a deliberate edit.

**Verification:** seven probes against the real historical ordinary report and
six mutations — all matched expected exit codes. Workflow shape confirmed intact
(three jobs, no `continue-on-error`, no `needs`, no `if`). Temporary harness and
probe reports deleted.

**Effect on `ci.yml`:** the file's diff is now +171/−3, previously +144/−3.

### C.2 test-side fixes — owner-approved, completed

**Scope:** test files and the integration Vitest config only. No `src/`,
`prisma/`, authentication, database-role, migration or financial-control change.
The marketplace gate stays pinned off.

| File                                                                 | Change                                                                                                                                                                                                                                                                                                                                                                                                                      | Result                                                           |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `vitest.integration.config.mts` (candidate)                          | Added a string `resolve.alias` entry `'next/server': 'next/server.js'` and `test.server.deps.inline: ['next-auth']`. `next@16.4.5` ships no `exports` map and `next-auth@5.0.0-beta.32` is `"type": "module"` and statically imports the extensionless `next/server` from `next-auth/lib/env.js`; left external, Node loads `next-auth` directly and the alias never applies.                                               | `stripe-webhook.test.ts` **0 tests → 5/5 pass** (Class E closed) |
| `tests/integration/auth-governance.test.ts` (candidate)              | Five fixed clocks `new Date('2026-01-01T00:00:00.000Z')` replaced with `new Date(operator.session.authenticatedAt.getTime() + 1_000)`.                                                                                                                                                                                                                                                                                      | **5 failed → 43/43 pass** (Class C closed)                       |
| `tests/integration/admin-step-up-guard.test.ts` (candidate)          | Governed session `id`, `privileged: true` and `ADMIN` role defaults; then, under the owner's B25 approval, the six remaining tests were corrected — error class and code, a genuinely backdated session for the elapsed window, denial evidence located by actor + scope + result code with pre-attempt row ids excluded, and the missing-session and wrong-account scenarios split into two independently exercised tests. | **13 failed → 0 failed; 16/16 pass** (Class C closed)            |
| `tests/fixtures/admin-factor-provisioning.ts` (candidate, untracked) | The `one_open_per_account` assertion re-pointed from the partial-index name to the unique-violation code and key: ``/Code: `23505`[\s\S]*Key \("targetUserId"\)=/``.                                                                                                                                                                                                                                                        | Authorized assertion passes; the remaining scenario is B26       |

**Full-lane verification** — `test-results/integration-a1.log` and
`test-results/integration-a1.json`:

```
Test Files  4 failed | 35 passed (39)
     Tests  320 failed | 575 passed | 3 skipped (898)
```

Down from `8 failed | 32 passed (40)` /
`339 failed | 551 passed | 3 skipped (893)`. **−19 failures, +24 passing, no
regressions.** All 320 remaining failures are Class A.

**B26 exclusion applied:** the qualification lane is invoked with
`--exclude tests/integration/admin-factor-provisioning.test.ts`. The test,
fixture, migration, service, CLI and schema are preserved and untouched.

## C.2 Authorized — proposed, not yet started

These are test-side and tooling-only. None changes `src/`, `prisma/`,
authentication, database roles or financial controls. The marketplace gate stays
pinned off.

| File                                                                                                          | Change                                                                                                                 | Closes              |
| ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `tests/integration/{marketplace-quotes,marketplace-profiles,pricing-continuity,marketplace-listings}.test.ts` | Re-scope to assert 503 refusal plus no business or provider side effects, including alternate routes — per plan Gate 3 | Class A — 320 tests |

The Class A re-scoping changes **what the suite proves**, not what the source
does. It should be confirmed before it is written; see P1 below.

## C.3 Awaiting owner approval — do not start

| Item                                                                              | Files                                                                                                                                                                 | Why approval is required                                                                                                    |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Any new migration                                                                 | `prisma/migrations/20270104170000_admin_factor_provisioning_request/` (candidate)                                                                                     | Outside the Dec 7 boundary — V1                                                                                             |
| Any new table                                                                     | `prisma/schema.prisma` — `AdminFactorProvisioningRequest` (candidate)                                                                                                 | V2                                                                                                                          |
| New authentication architecture                                                   | `src/lib/auth/admin-access.ts`, `admin-factor-provisioning.ts`, `cross-user-audit.ts` (candidate)                                                                     | V3                                                                                                                          |
| New CLI commands                                                                  | `scripts/admin-factor-provisioning.mts`, `scripts/candidate-qualification.mjs` (candidate)                                                                            | V4                                                                                                                          |
| The deferred bootstrap architecture                                               | `src/lib/auth/bootstrap-*.ts` (14 modules), 8 models, 8 migrations, `scripts/auth-bootstrap.mts`, `tests/browser-bootstrap/`, `playwright.bootstrap.config.ts` (main) | V6 — explicitly deferred                                                                                                    |
| Database-role and boundary work                                                   | `src/lib/auth/database-boundary.ts`, `database-policy.ts`, `bootstrap-roles.ts`; the `bootstrap_test` provisioning in `ci.yml`                                        | V7                                                                                                                          |
| Making the contract check a tracked gate (C-1)                                    | New tracked script + one `ci.yml` step                                                                                                                                | Authorized scope, but adds a tracked file and a workflow step; not authorized in this round                                 |
| Confirming the restore lane's guards (C-3)                                        | Read-only investigation of `scripts/test-restore.mts`                                                                                                                 | Authorized scope, not authorized in this round                                                                              |
| Correcting the six `admin-step-up-guard` tests (B25)                              | `tests/integration/admin-step-up-guard.test.ts` (candidate)                                                                                                           | **Approved by the owner and completed** — test-only; no authentication, authorization or audit-writing source logic changed |
| Excluding `admin-factor-provisioning.test.ts` from Release A1 qualification (B26) | Invocation-level `--exclude`                                                                                                                                          | **Approved by the owner and applied** — test, fixture, migration, service, CLI and schema preserved and untouched           |
| Wiring the B26 exclusion into `.github/workflows/ci.yml`                          | `.github/workflows/ci.yml`                                                                                                                                            | **Not authorized** — workflow changes beyond the C-2 gate remain separately gated                                           |
| Any production environment change                                                 | Vercel project settings                                                                                                                                               | Explicitly forbidden without approval                                                                                       |
| Any commit, push, deployment or migration                                         | —                                                                                                                                                                     | Explicitly forbidden                                                                                                        |

## C.4 Proposed corrections requiring owner review

| #      | Proposal                                                                                                               | Why it needs approval                                                                                   |
| ------ | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| **P1** | Re-scope the 320 Class A tests to assert refusal plus no business or provider side effects, including alternate routes | This is plan Gate 3's actual requirement. It changes the assertion set, so the owner should confirm it. |
| **P2** | Decide whether any marketplace-finance coverage should exist behind a separately approved activation                   | The gate must stay pinned off for Release A. No enable path may be added.                               |
| **P3** | Do not carry `20270104170000_admin_factor_provisioning_request` into Release A                                         | It is V1 and V2 — a new migration and a new table.                                                      |
| **P4** | Decide whether `auth-role-isolation.test.ts` returns to the Release A candidate                                        | Without it the two-database contract cannot be satisfied.                                               |

## C.5 Root-cause classification of the remaining failures

Current state after the completed C.2 test-side fixes and the approved B26
exclusion — 39 files, 898 tests, 575 passed, 320 failed, 3 skipped:

| Required bucket                                 | Class | Files                                                                                                          | Tests                                                  |
| ----------------------------------------------- | ----- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Deliberately disabled marketplace functionality | A     | `marketplace-quotes` (287), `marketplace-profiles` (19), `pricing-continuity` (13), `marketplace-listings` (1) | **320**                                                |
| Test fixture defects                            | C     | —                                                                                                              | **0** (closed)                                         |
| Test fixture defects (assertion shape)          | D     | —                                                                                                              | **0** (closed; the residual scenario is B26, excluded) |
| Test tooling problems                           | E     | —                                                                                                              | **0** (closed)                                         |
| **Genuine application defects**                 | —     | —                                                                                                              | **0**                                                  |

**No genuine application defect was found.** Every failure was a fixture, a
deliberate gate, or tooling; the only failures left are the 320 that assert the
disabled marketplace financial gate's own refusal.

### Progression

| Run                                             | Files | Failed  | Passed  | Skipped | Total |
| ----------------------------------------------- | ----- | ------- | ------- | ------- | ----- |
| Class B baseline                                | 40    | 339     | 551     | 3       | 893   |
| After the Class E, C and D fixes                | 40    | 327     | 568     | 3       | 898   |
| After the B25 corrections and the B26 exclusion | 39    | **320** | **575** | 3       | 898   |
