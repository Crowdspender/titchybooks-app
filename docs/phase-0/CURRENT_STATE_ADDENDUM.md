# Phase 0 — Current-State Addendum

Date: December 4, 2026.

**This is an addendum, not a revision.** The phase-0 documents in this directory
are dated November 17, 2026 and describe the architecture as it stood before
implementation. They are preserved as the historical record of what was proposed
and approved in principle. Nothing in them has been rewritten to describe the
current tree, because a document that silently tracks HEAD stops being evidence
of what was decided.

Read this file alongside them to know what is true now.

## What changed since the phase-0 documents were written

### Implemented and verified locally

| Area                   | Phase-0 status                                       | Current status                                                                                                                                                     |
| ---------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Scoped pricing         | Composite pricing only                               | Generation-aware scoped activation/deactivation in admin, catalog, quote and checkout (M05)                                                                        |
| Quote invalidation     | Blanket global control revision                      | Capability-scoped dependency vector; a shipping-only or production-only change no longer invalidates an unchanged digital quote (M06)                              |
| Session revocation     | Password reset left JWTs usable                      | Session bound to the account's current credential hash; a reset or revocation invalidates every previously issued session (M04)                                    |
| Commerce notifications | Account/contact email only                           | Durable transactional outbox with dedupe key, lease, bounded retry, dead-letter and operator recovery (M10)                                                        |
| Monitoring             | No commerce diagnostics                              | Redacted correlation-scoped diagnostics, nine alert conditions with operator-owned thresholds, observation layer that reports `unavailable` rather than `ok` (M11) |
| Storage retention      | One bucket-wide noncurrent-expiration rule           | Class-scoped retention; a destructive rule can never select the retained `publications/` prefix, and the script refuses to emit one (M03)                          |
| Restore qualification  | Scratch-only, not in CI                              | Disposable per-major PostgreSQL lane in CI for PG16 and PG17, with owned-target and naming safeguards (M13)                                                        |
| Health                 | Database connectivity only                           | Public liveness probe unchanged; new CRON_SECRET-guarded dependency probe reporting reachability separately from authority                                         |
| Accepted terms         | License snapshot stored, not retrievable as evidence | Retrieval endpoint plus stable evidence digest and a machine-checkable disclosure-gap registry (M09, retrieval half)                                               |

### Deliberately unchanged

- All four `MARKETPLACE_BUILD_CAPABILITIES` values are still `false`.
- `READINESS_DEPLOYMENT_INPUT` in `readiness-deployment.ts` is still `null`, so
  every sales scope still reports `TRUST_UNAVAILABLE`.
- `Order_marketplace_not_yet_enabled` still permits only `LEGACY_PRINT` origins.
  No migration removing it has been authored or applied.
- `APPROVED_TEMPLATES` in `notifications.ts` is still empty, so every commerce
  notification intent parks as `AWAITING_APPROVAL`.
- No alert threshold is approved, so every alert condition reports
  `unconfigured` rather than passing or firing silently.
- The legacy Studio ordering path is untouched.

### Known remaining gaps

- `expiry-backlog` and `stale-backup` alert conditions have no observation
  source. They report `unavailable` with the reason, which is the honest answer:
  observing them would require inventing a completion rule or reading the object
  store without authorized access.
- Acceptance records the personal-use license and included files only. Six
  disclosures required by D01/D03/D07 are not captured;
  `acceptanceDisclosureStatus()` reports `complete: false` and a unit test
  asserts it.
- The dependency health probe is not wired into `.github/workflows/drain.yml`.
  Adding a failing condition to a production operational workflow is an operator
  decision.

## Where the authoritative current state lives

- Gate results for the current tree: `docs/operations-runbook.md`, section
  "Current tree gate status".
- Outstanding owner decisions, with options and recommendations:
  `docs/launch-decision-briefs.md`.
- Decision register (G01/G02, D01–D08, P01–P05, F01–F05):
  `docs/readiness-clarifications-and-decision-register.md`.
- The implementation plan: the Marketplace Production Readiness plan.

## A note on the phase-0 estimates

The phase-0 roadmap's 30–46 person-week range and the readiness plan's 47–77
person-day mandatory digital range were written at different times against
different scopes and are not directly comparable. Neither is a quotation. The
readiness plan is the current planning basis; the phase-0 figures are retained
as the record of what was estimated when the architecture was approved.
