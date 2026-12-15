# Deliverable F — GO / NO-GO

# **NO-GO**

Release A is not ready. The gap is not primarily engineering debt — the source
is in good shape. Two blockers remain structural; a third was resolved by
narrowing the journey, not by fixing it.

## The structural blockers

**1. There is no release candidate.** Two mutually exclusive uncommitted
overlays sit on `22e1e26`. Neither has a commit, a SHA, or a binding digest. The
candidate at `test-results/existing-production-readiness` is a git worktree in
detached HEAD at the same commit as main, carrying 136 changed paths. Main
carries a different 94-path overlay. They share 19 modified paths and encode
different authorization models on them. The only frozen manifest in the
repository describes a different, older candidate bound to `9772279`. Release A
criterion 1 fails at the most basic level.

**2. The deferred decision is now scoped out — but it was not settled.** PDF
download requires an `APPROVED` submission. Approval requires an elevated
administrator. No administrator has ever been provisioned in production,
`AUTH_BOOTSTRAP_ROOTS_PRODUCTION` is unverified, and the provisioning
architecture is exactly what the controlling instruction defers and forbids
choosing between. **Still no choice was made — and none was needed.** The owner
decided **B02** by narrowing the Release A1 journey so PDF download is out of
scope, which keeps the provisioning decision deferred as instructed. PDF
download stays unproven rather than fixed, and **B03 remains open**: the
untracked provisioning migration, table, service, CLI, fixture and test are
preserved untouched but still sit outside the December 7 boundary.

**3. The infrastructure record contradicts itself on the most consequential
fact.** The repository links to Vercel project `titchybooks`. The report states
production is served by `dave-frenchs-projects/titchybooks-app`. The runbook
marks the mapping unverified and a NO-GO condition. A green gate cannot be tied
to a serving deployment.

## Acceptance criteria

| #  | Criterion                                               | Verdict                                          |
| -- | ------------------------------------------------------- | ------------------------------------------------ |
| 1  | One reconciled and identifiable release candidate       | **FAIL**                                         |
| 2  | Successful hosted CI qualification                      | **FAIL** — never run hosted; audit gate red      |
| 3  | Clean TypeScript and production build                   | **PARTIAL** — typecheck clean; build unverified  |
| 4  | Current browser qualification                           | **FAIL** — missing current qualification         |
| 5  | Verified production configuration                       | **FAIL**                                         |
| 6  | Verified restore point and recovery procedure           | **FAIL**                                         |
| 7  | No unintended marketplace financial capabilities        | **PASS in source** — needs deployed verification |
| 8  | No regressions in Studio or existing user functionality | **UNVERIFIED**                                   |
| 9  | Basic monitoring and operational ownership              | **FAIL**                                         |
| 10 | Approved, reversible deployment procedure               | **FAIL**                                         |

## What changed since the last verdict

**B22 is resolved.** The ordinary integration lane previously had no execution
gate — a skipped assertion exits zero, so `.skip` passed the job silently. A new
step in `.github/workflows/ci.yml` now asserts the exact approved skip set
rather than a count, verified against the real historical report and six
mutations.

**B25 is resolved.** The owner approved test-only corrections to
`admin-step-up-guard.test.ts`, and the file now passes **16/16** (it had 13
failing). Expected error class and code were corrected to the `AdminAccessError`
the current `requireAdminAccess` delegation legitimately throws; the
elapsed-window fixture now genuinely backdates both the session and the
elevation relative to the test clock; denial evidence is located by actor, scope
and result code with pre-attempt row ids excluded, and the event's own non-empty
correlation id is asserted distinct from the caller's; and the missing-session
and wrong-account scenarios were split so both are independently exercised. No
authentication, authorization or audit-writing source logic changed, and no
security assertion was weakened — every corrected test additionally proves that
**no new `PRIVILEGED_ADMISSION` row appears**, so a refused attempt is shown to
admit nothing.

**B26 is decided.** `tests/integration/admin-factor-provisioning.test.ts` is
excluded from the Release A1 qualification gate. The test, fixture, migration,
service, CLI and schema are preserved and untouched; no administrator bootstrap
architecture was introduced. **B03 stays open.**

**B02 is decided** by scope narrowing, and **B14** moves from 339 failures to
320 — all of them Class A, the deliberately-disabled marketplace financial gate.

**B21** (the workflow-contract check is untracked and uninvoked, so it cannot
run on a clean hosted checkout) and **B23** (the restore lane bypasses
`scripts/test-db.ts` and its credential guard) remain open and were not
authorized.

## What is genuinely good

Zero genuine application defects across the 320 remaining integration failures.
A fully green unit lane (133 files / 4170 tests). Clean typecheck. A
dormant-marketplace gate correctly implemented as a compiled constant with no
bypass. An unusually rigorous security and audit design. **The source is not the
problem. The release process is.**

## Minimum path to a re-assessment

1. Owner names the release candidate and rules on the December 7 boundary
   (**B01**, **B03**).
2. ~~Owner resolves how Release A obtains an administrator, or narrows the
   journey so PDF download is out of scope~~ — **B02 is decided** by narrowing
   the journey. The provisioning decision itself stays deferred, and **B03** is
   still open.
3. Owner or infra verifies the Vercel project mapping (**B04**).
4. Owner approves a named, time-limited advisory exception or a patched-stack
   design (**B05**).
5. Engineering re-scopes the remaining Class A marketplace tests to assert 503
   refusal with no business or provider side effects (Deliverable C.2, still
   proposed), then re-runs the lane.
6. Engineering runs the split on hosted Actions and completes build, browser,
   design and restore qualification.
7. Owner or infra completes the infrastructure verification against live
   systems.

## Authorization boundary — stopping here

No commit, push, deployment, migration or production configuration change has
been made. No existing uncommitted work was overwritten, discarded or silently
reconciled. No choice was made between the competing administrator-provisioning
architectures. The B25 work was test-only: no authentication, authorization or
audit-writing source logic was modified, and no security assertion was weakened.

**Awaiting owner approval before any restricted action.** The first decision
required is **B01 + B03** — which overlay is the Release A basis, and which
artifact controls. Every other item sequences from that.
