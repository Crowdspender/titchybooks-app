# Operations runbook

Production topology: the Next.js app on Vercel, PostgreSQL on Neon, object
storage on S3, and GitHub Actions driving the queue drain. This runbook covers
the current operational surfaces. It is not a production-readiness certificate.
Local Batch 7 work is approved; staging/provider acceptance, production writes,
shipping-tariff activation, refunds, and a physical pilot need separate
approval.

## Health and alerting

| Surface                 | Auth                                 | Healthy                                 | Unhealthy                             |
| ----------------------- | ------------------------------------ | --------------------------------------- | ------------------------------------- |
| `GET /api/health`       | none                                 | `200` with `checks.database = "up"`     | `503` with `checks.database = "down"` |
| `GET /api/queue/health` | `Authorization: Bearer $CRON_SECRET` | `200`                                   | `503` with `reasons[]`                |
| `/admin/queue`          | ADMIN session                        | queue cards, failed jobs, drain history | red banner with reasons               |
| `/admin/orders`         | ADMIN session                        | order table                             | amber "Payment reconciliation" banner |

- Point an external uptime monitor at `/api/health` (1-minute interval). Alert
  on any non-200 response or timeout.
- `.github/workflows/drain.yml` checks `/api/queue/health` after every drain. A
  failing step triggers GitHub Actions notifications. The endpoint returns `503`
  for `drain-never-ran`, `drain-stalled`, `last-run-error`, or `due-backlog`.
- Thresholds default to 15 minutes without a drain and 30 minutes of runnable
  backlog. Override with `QUEUE_STALE_DRAIN_MS` and `QUEUE_BACKLOG_ALERT_MS`
  (minimum 60 seconds).
- `/admin/queue` shows the 20 most recent failed AI and render jobs with their
  error messages and attempt counts. Failed jobs have already exhausted their
  automatic retries; fix the root cause before asking the user to resubmit.
  Render jobs owned by a `FAILED` submission can be retried from the editor.

## Marketplace diagnostics and alerts

Every marketplace failure emits one structured JSON line through
`src/lib/marketplace/diagnostics.ts`, and every error response carries the same
`X-Correlation-Id` header. A customer can quote that id and an operator can find
the exact record.

One id covers a whole operation. `runWithCorrelation` holds it for the duration
of a request or a webhook delivery, so the attempt, the webhook, the
reconciliation it triggers, the refund or payout it touches and the notification
it sends are one trace rather than several. An inbound `X-Correlation-Id` is
honoured when it is header-safe and replaced when it is not.

Instrumented surfaces: `src/lib/marketplace/http.ts` (every marketplace route),
`src/app/api/stripe/webhook/route.ts`,
`src/lib/orders/payment-reconciliation.ts`, `src/lib/orders/payment-alerts.ts`,
`src/lib/marketplace/refund-dispatch.ts`, `src/lib/marketplace/commissions.ts`,
`src/lib/marketplace/purchased-downloads.ts`,
`src/lib/marketplace/production-downloads.ts`, `src/lib/email.ts`
(notifications), `src/lib/marketplace/notifications.ts` (commerce outbox) and
`src/lib/queue-trigger.ts` (queue wake).

### What is never logged

- No request body, provider payload, or free-text error message. An unexpected
  error's message is unbounded and can embed a storage key, a customer email, a
  token or a card fragment, so only `errorName` and real `at …` call frames are
  recorded. Zod puts a dump of the rejected input on `stack`; those lines are
  not call frames and are dropped.
- Keys matching secret or personal-data names are replaced with `[redacted]`
  regardless of their value, and value shapes (email address, bearer token, JWT,
  `sk_`/`rk_`/`whsec_` keys, URL credentials, query-string values, 15-19 digit
  card numbers) are replaced wherever they appear.
- Provider correlation identifiers that are not secrets (`cs_`, `pi_`, `evt_`,
  `re_`, `dp_`) and 13-digit epoch-millisecond timestamps stay readable, so a
  failure remains traceable.

Severity is chosen per failure, not derived from the status code: a deliberately
closed marketplace gate answers `503` and is correlated at `info` with no
responder, while an unexpected failure is `error` with a responder role and a
recovery step. Authentication, authorization and throttling are `warn`.

### Alerts

Thresholds are operator-owned. Each condition names the environment variables
that carry the approved count and window. **While they are unset the evaluation
reports `unconfigured`, never `ok`**, so an unapproved threshold can neither
silently pass nor silently fire. A present but malformed value fails fast rather
than disabling the alert.

| Alert id                  | Responder role    | Threshold env (count / window)                                              |
| ------------------------- | ----------------- | --------------------------------------------------------------------------- |
| `stale-payment-attempt`   | `commerce-oncall` | `ALERT_STALE_ATTEMPT_COUNT` / `ALERT_STALE_ATTEMPT_WINDOW_MS`               |
| `unknown-payment-attempt` | `commerce-oncall` | `ALERT_UNKNOWN_ATTEMPT_COUNT` / `ALERT_UNKNOWN_ATTEMPT_WINDOW_MS`           |
| `settlement-exception`    | `commerce-oncall` | `ALERT_SETTLEMENT_EXCEPTION_COUNT` / `ALERT_SETTLEMENT_EXCEPTION_WINDOW_MS` |
| `refund-backlog`          | `finance-review`  | `ALERT_REFUND_BACKLOG_COUNT` / `ALERT_REFUND_BACKLOG_WINDOW_MS`             |
| `expiry-backlog`          | `commerce-oncall` | `ALERT_EXPIRY_BACKLOG_COUNT` / `ALERT_EXPIRY_BACKLOG_WINDOW_MS`             |
| `failed-download`         | `storage-oncall`  | `ALERT_FAILED_DOWNLOAD_COUNT` / `ALERT_FAILED_DOWNLOAD_WINDOW_MS`           |
| `uncertain-payout`        | `finance-review`  | `ALERT_UNCERTAIN_PAYOUT_COUNT` / `ALERT_UNCERTAIN_PAYOUT_WINDOW_MS`         |
| `stale-backup`            | `platform-oncall` | `ALERT_STALE_BACKUP_COUNT` / `ALERT_STALE_BACKUP_WINDOW_MS`                 |
| `queue-heartbeat`         | `platform-oncall` | `ALERT_QUEUE_HEARTBEAT_COUNT` / `ALERT_QUEUE_HEARTBEAT_WINDOW_MS`           |

An alert fires when the observed count reaches the approved count **or** a
single matching row is older than the approved window. Each emitted record
carries the responder role and the first recovery step; the full procedure is
the relevant section of this runbook.

### Observations

`src/lib/marketplace/alert-observations.ts` reads each condition from durable
state that already exists; it never estimates or samples.
`GET
/api/admin/marketplace/alerts` (current ADMIN) evaluates all nine
conditions and returns them. It is read-only: it observes and reports, and never
settles, refunds, releases a hold or dismisses anything.

A fourth status, `unavailable`, exists for a condition that cannot be observed
from the evidence actually reachable. **An unobservable condition is never
reported as `ok`**, and a failed observation is reported as `unavailable` rather
than being swallowed into a passing evaluation. Two conditions are unavailable
today:

| Alert id         | Why it is unavailable                                                                                                                                                                               |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `expiry-backlog` | The shutdown-expiry lane records runs and per-phase observations, but no canonical projection states that an expired session was reclaimed. Observing it would require inventing a completion rule. |
| `stale-backup`   | Backup age is only knowable by listing the `backups/` prefix in the object store, which the application has no authorized access to.                                                                |

Only `firing` and `unavailable` are emitted as log records; a healthy condition
and an unapproved threshold are returned in the response but do not fill the log
stream.

**Responder roles are not people.** `commerce-oncall`, `finance-review`,
`platform-oncall` and `storage-oncall` must be bound to named individuals and
contact routes by the operator before any alert is relied on. No individual
names are recorded in this repository.

Two invariants the alert recovery text encodes deliberately:

- Canonical reconciliation is never a blind create retry. A stale attempt is
  cleared by reconciling canonical provider state, never by creating a
  replacement Checkout session, and a settlement conflict means facts moved
  rather than a retryable write failure.
- An AI generation outage does not make an already-qualified stored PDF
  unsellable. Qualification is sealed and its retained bytes do not depend on
  the AI queue, so a download failure is investigated as storage, not as an
  inability to sell.

### Queue wake path

`src/lib/queue-trigger.ts` is the **primary** path. `wakeQueue` schedules a
bounded dispatch with `after()` from `next/server`, POSTs to
`/api/{queue}/drain` with `Authorization: Bearer $CRON_SECRET`, and takes the
origin only from `NEXTAUTH_URL` — never from a caller-supplied `Host`. That
origin is resolved once at **build time** by `resolveCanonicalOrigin()` in
`next.config.ts` and substituted into the bundle: an explicit `NEXTAUTH_URL`
wins, otherwise a Vercel production build uses `VERCEL_PROJECT_PRODUCTION_URL`
and a preview or development build uses its own `VERCEL_URL`, so a preview can
never inherit the production origin. Because the value is substituted,
**changing it in the Vercel dashboard has no effect until the next build**. If
nothing resolves, `next.config.ts` omits the `env` key rather than inlining
`undefined`, so `process.env` is still read at runtime and the wake is refused.
`continueQueue` re-wakes while runnable or delayed work remains, so a job
spanning several drains is not dropped. `recordDrainRun` persists every
invocation; an observability write failure is logged and swallowed rather than
taking the drain down.

A skipped or failed wake emits `queue-wake-skipped` / `queue-wake-failed` with
`platform-oncall` and the recovery step below. The free-text fetch error is not
logged: it can embed the request URL and an unbounded provider string.

`.github/workflows/drain.yml` is the **backup**. It runs every 5 minutes and
asserts the exact HTTP `200` for `/api/ai/drain`, `/api/render/drain` and
`/api/queue/health`. It fails on `302` (Vercel Deployment Protection answering
with an SSO redirect), `401` (`CRON_SECRET` mismatch) and `503` (stale
scheduler, backlog past the threshold, or an errored last run), so a silently
no-op drain cannot report green.

Recovery when a queue is unhealthy: read `reasons[]` from `/api/queue/health`;
confirm `CRON_SECRET` is byte-identical between GitHub and Vercel; check whether
`drain.yml` is failing at the health step; then re-run the workflow with
`workflow_dispatch`. Do not infer a current queue failure from an older run.

The same workflow also drains the commerce notification outbox
(`POST /api/notifications/drain`, exact-200 asserted). That queue has **no**
application-triggered wake and does not need one: an intent is durable and
retryable, so a missed tick costs delivery latency, never an intent. It is
deliberately not part of `/api/queue/health`, which reports the ai/render
scheduler heartbeat.

Not yet done: no alert threshold has been approved, so no alert fires today;
`expiry-backlog` and `stale-backup` have no observation source; responder roles
are still unbound to named individuals; and no fresh consumption or health
evidence has been gathered from a deployed environment.

## Commerce notification outbox

`CommerceNotification` is a transactional outbox, not a mail queue. The intent
to notify a buyer is written **inside** the transaction that changes the money,
so a mail transport failure can never roll back a paid order and a crash can
never lose a committed intent. Delivery is a separate, retryable step that never
touches paid state.

| Transition                   | Recorded intent      | Dedupe key                           |
| ---------------------------- | -------------------- | ------------------------------------ |
| Marketplace settlement       | `order-paid`         | `order-paid:{settlementId}`          |
| Settlement, per digital item | `download-available` | `download-available:{entitlementId}` |
| Refund resolution            | `refund-resolved`    | `refund-resolved:{refundId}`         |

A replayed webhook appends nothing: `dedupeKey` is unique and the insert uses
`skipDuplicates`, so a retried delivery neither fails the financial transaction
nor creates a second intent.

### Statuses

| Status              | Meaning                                                                                                              |
| ------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `QUEUED`            | Due for delivery; `nextAttemptAt` governs when.                                                                      |
| `SENT`              | Provider accepted it; `providerMessageId` and `sentAt` are retained.                                                 |
| `AWAITING_APPROVAL` | Parked because its kind has no approved customer copy. Durable and visible, never sent.                              |
| `DEAD_LETTER`       | Delivery attempts exhausted, or no recipient address could be resolved. Visible and recoverable; never auto-retried. |

### Delivery, deduplication and retry

`dispatchCommerceNotifications` claims due intents under a 60-second lease using
`FOR UPDATE SKIP LOCKED`, so two concurrent dispatchers cannot claim the same
intent. The provider call carries the dedupe key as Resend's `idempotencyKey`,
so a duplicate claim after a crash is a provider-side no-op rather than a second
email. A failure is classified to an error _name_ only — the provider's free
text can embed an address or a key — and the intent moves to a later attempt
with bounded exponential backoff (1m, 2m, 4m, 8m, capped at one hour). After
`MAX_DELIVERY_ATTEMPTS` (5) it becomes `DEAD_LETTER`.

A recipient address is resolved at dispatch time from the user row and is never
stored on the intent. If the row is gone or has no address, the intent
dead-letters as `RecipientUnavailable` with `commerce-oncall`; never guess a
recipient.

| Diagnostic event                              | Severity | Responder         |
| --------------------------------------------- | -------- | ----------------- |
| `commerce-notification-sent`                  | `info`   | —                 |
| `commerce-notification-retry-scheduled`       | `warn`   | `commerce-oncall` |
| `commerce-notification-dead-lettered`         | `error`  | `commerce-oncall` |
| `commerce-notification-recipient-unavailable` | `error`  | `commerce-oncall` |

### Operator visibility and recovery

| Surface                                     | Auth                                 | Purpose                                                                                                                     |
| ------------------------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/notifications/drain`             | `Authorization: Bearer $CRON_SECRET` | Delivery only. Cannot settle, refund or release a hold.                                                                     |
| `GET /api/admin/marketplace/notifications`  | current ADMIN                        | Read-only counts, oldest queued age and up to 50 dead letters. No recipient address, no rendered body, no provider payload. |
| `POST /api/admin/marketplace/notifications` | current ADMIN                        | `requeue-awaiting-approval` for a kind, or `retry-dead-letter` for one intent. It can never send anything itself.           |

Recovery for a dead letter: read `lastFailure`, fix the transport or content
cause, then `retry-dead-letter` that id. Recovery is an operator action, never
an automatic retry storm.

### No customer copy is invented

`APPROVED_TEMPLATES` in `src/lib/marketplace/notifications.ts` is deliberately
empty. Merchant identity, receipt and tax wording, the hosted-access term and
the cancellation acknowledgements are D01/D03 decisions, so every recorded
intent parks as `AWAITING_APPROVAL` and nothing is delivered. Adding a template
is an operator action taken **after** that approval; requeueing a kind whose
copy is still unapproved is refused with `409`. An approved template renders
only from recorded facts and may never read a recipient address.

Not yet done: no approved template exists, so no commerce notification is
delivered today; the physical-status notices named in M10 are not recorded at
all; no alert threshold covers a dead-letter or awaiting-approval backlog; and
no delivery evidence has been gathered from a deployed environment.

## Payments and reconciliation

Checkout runs through Stripe. Signed webhook deliveries and the explicit admin
reconciliation action read canonical provider state before atomic settlement. A
signature or `checkout=success` return URL is not proof of the accepted charge.
`STRIPE_WEBHOOK_SECRET` must match the endpoint in the correct Stripe
account/mode.

| Surface                               | Auth           | Purpose                                                                                                                                |
| ------------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/orders/:id/pay`            | owner or ADMIN | Recover/reuse a durable attempt for a pending order; never reprice the accepted quote.                                                 |
| `POST /api/stripe/webhook`            | signature      | Persist minimized unique deliveries, then reconcile Checkout/payment/refund/dispute state.                                             |
| `GET /api/admin/orders/:id/payment`   | current ADMIN  | Read retained attempts, events and payment projection without provider calls.                                                          |
| `POST /api/admin/orders/:id/payment`  | current ADMIN  | `RECONCILE` reads canonical Stripe state; `RELEASE_HOLD` requires current fingerprint, 10–1000-character explanation and confirmation. |
| `GET /api/admin/payment-alerts`       | current ADMIN  | Open historical/settlement alerts and retained event review issues.                                                                    |
| `PATCH /api/admin/payment-alerts/:id` | current ADMIN  | Dismiss an alert only; does not settle, refund or release an order hold.                                                               |

- A `PaymentAttempt` is committed before provider issuance, with frozen amount,
  currency, request and deterministic idempotency. On an ambiguous provider
  response, retry/reconcile that attempt; never create an untracked replacement.
  If the attempt cannot be safely recovered, use the manual-review path.
- The signature-verified event is durably recorded before provider reads.
  Unsupported events are `IGNORED`; unknown references remain `UNMATCHED`.
  Mismatches/overpayment stay visible as `REVIEW`. Transient reconciliation
  failures return non-2xx for Stripe retry and retain failure evidence.
- All known attempts participate, including valid earlier sessions. A superseded
  or metadata-only reference is not unconditional permission to settle.
  Amount/currency/account/mode and provider identities must agree. Duplicate or
  late events never reset fulfillment or create a second Vault entry.
- Settlement and Vault creation share a transaction. A Vault-write failure rolls
  back database settlement; provider success remains recoverable. After any
  uncertain commit, read fresh order/history/Vault state before retrying. Repair
  the cause, then reconcile or retry an evidenced manual settlement; do not
  invent a payment or silently mark the order paid.
- `stale-session` and `unpaid-completion` alerts may reflect historical handler
  outcomes, not current canonical truth. Reconcile and check Stripe history
  before deciding on fulfillment or a refund. `vault-entry-failed` also requires
  a fresh read because settlement may have rolled back. Alerts deduplicate
  recurrences; dismissal is not suppression of future issues.
- Refund initiation remains in Stripe Dashboard with separate authorization.
  Reconcile partial/full/pending/failed refunds and dispute outcomes afterward.
  Cancellation is not a refund. Review a held unstarted order before production;
  preserve already shipped orders and physical Vault copies.
- A retained `CheckoutCancellationRequest` is recovered by one operator action,
  never by bounded issuance. Recovery ends `CLOSED_UNPAID` (every dispatch
  observed, no refund) or `PAYMENT_WON` (canonical settlement). A dispatch whose
  provider invocation returned `UNKNOWN` keeps that result permanently, so
  `CLOSED_UNPAID` is no longer reachable and recovery stays in
  `PENDING_RECOVERY`. That is deliberate fail-closed manual review, not a
  retryable error: do not delete or rewrite the dispatch result. Read
  `unknownDispatches` and the recovery observations on the admin payment view,
  establish canonical provider truth in Stripe, then reconcile. A proved charge
  still resolves the request as `PAYMENT_WON`; without one, refund or release
  through the authorized order path and record the decision.
- A payment-created `STORED` Vault row is an entitlement/record, not physical
  receipt evidence. Catalog visibility requires separate owner `publicConsent`.
  Record actual receipt, storage and withdrawal through the agreed operator
  procedure; never infer these from payment or a checkout return URL.

### Origin-specific manual settlement

Manual settlement and canonical reconciliation are **not** interchangeable, and
which one is even possible is decided by `origin`, not by operator preference.

**Marking an order `PAID` by hand is legacy-only.**
`PATCH /api/admin/orders/:id` reads `origin` before doing anything else and
answers `409` with `OrderOriginMismatch` for a `MARKETPLACE` order; its success
response is always `legacyPrintOrder(...)`.
`closeCheckoutSessionForManualSettlement` independently throws
`PaymentReviewRequired` for a non-legacy order, so the guard does not live only
in the route. A marketplace order therefore has no manual paid override at all:
marketplace money must arrive through canonical Stripe reconciliation.

**Reconciliation and hold release serve both origins, with marketplace-only
gates.** `POST /api/admin/orders/:id/payment` does not branch on origin at the
route, but `recordAdminReconciliation` and `releasePaymentHold` each call
`requirePublicationAdmin` inside their own transaction **only when
`origin === 'MARKETPLACE'`**. A legacy reconciliation is therefore authorized by
the route's `currentOperator()` check alone, which reads the session role and
then re-reads the role from the database.

**Marketplace attempts carry extra term validation.** While reconciling a
marketplace order, every attempt must carry provider metadata
`origin === 'MARKETPLACE'` with matching `orderId` and `attemptId`,
`currency === 'GBP'`, and `expectedMinorAmount` equal to the order's. Any
mismatch contributes `marketplace-attempt-terms-mismatch` and holds the
projection for review instead of settling. A marketplace reconciliation that
carries an audit event must also find that event owned by the order with source
`ADMIN_RECONCILIATION` and a string `operatorId`, and re-checks that operator's
role inside the publish transaction.

**Legacy pre-migration sessions import as review, never as settlement.**
`importLegacyPaymentAttempt` refuses any non-legacy order and imports an
unissued historical session as `status: 'REVIEW'` with idempotency key
`legacy-unissued:<orderId>:<sessionId>` and
`providerRequest.origin = 'LEGACY_STRIPE_SESSION'`. That record must never be
reissued; only a new recorded successor can issue.

**Operator consequence.** An ambiguous marketplace payment has no manual
override. Reconcile against Stripe: if a charge is proved, resolve the retained
`CheckoutCancellationRequest` as `PAYMENT_WON`; without one, refund or release
through the authorized order path and record the decision. Never work around the
`409` by editing an order's origin.

## AI book lifecycle

An AI book is one `AiBookJob` row: `CONCEPT → CONTENT → COMPOSE → RENDER → QA`.
Customers never see those stages; they see a phase derived once in
`src/lib/ai/job-status.ts` (`queued`, `generating`, `repairing`,
`waiting-for-render`, `reviewing`, `needs-review`, `completed`, `failed`).

| Endpoint                                              | Purpose                                                                                                                                                     |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/ai/books`                                  | Start a job. `requestKey` makes a retry idempotent (`200` duplicate, `202` new, `409` key reused for different text, `429` inside the 10 s spacing window). |
| `GET /api/ai/books`                                   | The caller's 20 most recent jobs, including ones with no draft yet.                                                                                         |
| `GET /api/ai/books/:id`                               | Typed phase, attempts, repair budget, queue signal and artifact flags. `qaReport` is returned to admins only.                                               |
| `GET /api/ai/books/:id/downloads?kind=print\|reading` | Streams the same authorized print/reading attachment service as submission downloads. Requires owner/admin and an `APPROVED` submission.                    |

- A book counts as finished only when the submission is `APPROVED` **and** both
  `pdfS3Key` and `readingPdfS3Key` exist. Print-only submissions from before the
  dual-artifact profile stay readable; the reading PDF is reported unavailable
  rather than substituted. Missing/unavailable artifact responses are explicit;
  verify the requested kind and status, not merely the existence of a PDF key.
- `FAILED` at stage `QA` is a `needs-review` outcome, not a transient failure:
  the repair budget is spent, the draft is left `PENDING` for moderation, and
  resubmitting the same prompt would be rejected again.
- Ownership and approval are enforced inside every read: the list endpoint
  filters by `userId`, and job detail, render status and downloads all reject
  foreign or anonymous callers instead of filtering after the fact.
- Bounds are per job, not per queue: `AI_BOOK_MAX_REPAIRS` content-repair
  cycles, `AI_BOOK_LIFETIME_MS` total lifetime from first claim, and
  `AI_MAX_ACTIVE_JOBS` concurrent jobs per user. Generation switches are
  `AI_TEXT_BOOKS_ENABLED` (on) and `AI_ILLUSTRATED_BOOKS_ENABLED` (off until the
  illustrated release gate passes).
- An AI template is offered for autonomous use only when it passes the shared
  preflight (`src/lib/ai/template-readiness.ts`). Publishing stays manual-only:
  the admin publish action returns the issues, sets `aiReady = false`, and the
  template remains usable for hand-edited books. Publish with
  `{ "requireAiReady": true }` to make an incomplete template a `422` instead.

## Scoped versus legacy pricing

Two pricing models coexist. They are not interchangeable, and confusing them is
the most likely way to believe the marketplace is sellable when it is not.

**Legacy Studio ordering** (`POST /api/orders`, `legacyPrintOrder`) is the
historical self-print path. It prices in HUF through `totalHuf`, `unitPriceHuf`
and related columns, and its orders carry `origin = LEGACY_PRINT`. The
`Order_marketplace_not_yet_enabled` constraint added by
`20261122120000_marketplace_compatibility_foundation` is still installed and
still permits only legacy origins; two later migrations state that it
deliberately remains. Nothing in the current work removed it, and removing it is
an M15 activation step, not a repair.

**Marketplace pricing is scoped and generation-aware.** Activation and
deactivation happen per sales format (`DIGITAL`, `PHYSICAL`) and are recorded as
immutable `PricingScopeEvent` rows carrying an incremented `generation` and a
`previousEventId`, alongside per-format `PricingScopeFence` revisions.
`activateScopedPricingVersion` runs two fenced transactions: qualification
between them, then a final re-check of role, profile revision, configuration
digest, scope generations and next selection before any retained write. Both
transactions call `lockPricingConfiguration` and `requirePublicationAdmin`, so
the operator's role is re-verified inside each one rather than trusted from the
request.

Four consequences an operator must know:

- **A scope that was never activated is a deliberate refusal, not a fault.**
  `ScopedPricingUnconfigured` answers 409 and is distinct from a changed or
  inconsistent retained state, so admin and catalog screens can still render and
  be repaired.
- **Deactivation does not erase accepted evidence.** Historical verification
  (`verifyScopedPricingDeclaration`) reads retained events rather than current
  activation, so a quote accepted before a deactivation still verifies.
- **A mixed basket requires one coordinated composite.** If the DIGITAL and
  PHYSICAL selections resolve to different version ids, or the activation
  evidence was not reviewed for both formats, selection conflicts rather than
  blending prices from unrelated configurations.
- **Pricing qualification is not sales authority.** A scoped declaration is
  immutable provenance inside a quote snapshot and grants nothing by itself.
  Sales authority comes only from the readiness/trust path, which currently
  reports `TRUST_UNAVAILABLE` for every scope.

The admin pricing route never falls back to legacy whole-profile activation;
that path grants no sales or catalog authority.

## Governed authentication and privileged access

Added 5 December 2026 for the coordinated authentication and pricing candidate.
Nothing in this section is authorized for production: no trust root, signer
appointment or checkpoint input is set, and no privileged enrolment can succeed
until an operator supplies them under separate approval.

### The environment is declared, never inferred

`AUTH_ENVIRONMENT` must be `LOCAL`, `PREVIEW` or `PRODUCTION`. It is
deliberately not derived from the `Host` header, `NODE_ENV`, `VERCEL_ENV` or any
forwarded header, because a spoofed `Host` must never be able to move a ceremony
into an environment whose credentials it could then use. An unset or
unrecognised value resolves to `null`, which **disables** every privileged
ceremony — passkey enrolment, elevation, recovery, approval — rather than
falling back to another environment's configuration.

`WEBAUTHN_RP_ID_<ENV>` is a bare hostname. `WEBAUTHN_ORIGINS_<ENV>` is a
comma-separated list of exact origins, each with scheme and port and nothing
else; a trailing slash or a path is refused, and `PRODUCTION` origins must be
https. The three environments are independent: an undeclared or unconfigured
environment can never borrow another environment's values. All production values
are intentionally empty in this repository.

### Where authority comes from

An `ADMIN` role is **necessary but never sufficient**. A privileged action
requires all three of:

1. an `AuthPrincipalAccount` binding between the account and a governed
   principal, created only by a bootstrap manifest ceremony;
2. an `AuthGrant` naming the capability, which the database now refuses to
   insert without bootstrap manifest provenance;
3. a live `AuthElevation` produced by a verified WebAuthn assertion.

`AUTH_BOOTSTRAP_ROOTS_<ENV>` is a comma-separated list of
`keyId:base64url(SPKI DER)` entries. Only Ed25519 roots are accepted, so an
approval signature cannot be downgraded to a weaker or ambiguous scheme. An
unset, malformed or incomplete value yields an empty list, which every caller
must read as "no approval can be verified" and never as a default. These are the
externally governed two-person approval roots for initial privileged enrolment
and permission grants. They are **not** application credentials and must never
be generated inside the application or by an AI agent.

`prisma/seed.ts` writes an ordinary account only. It asserts, inside the
creating transaction, that the account holds no `AuthPrincipalAccount`,
`WebAuthnCredential`, `AuthElevation` or `AuthSession`, and rolls the account
back otherwise. Seeding an `ADMIN` password therefore establishes no governed
privilege. It also refuses to run at all when `AUTH_ENVIRONMENT` is undeclared.

### The five protected surfaces

`requireElevatedCapability` in `src/lib/marketplace/step-up-guard.ts` gates
every mutation on:

| Surface               | Route                                    | Reads                            |
| --------------------- | ---------------------------------------- | -------------------------------- |
| `marketplace/finance` | `POST /api/admin/marketplace/finance`    | ungated                          |
| `marketplace/pricing` | `POST /api/admin/marketplace/pricing`    | ungated                          |
| `orders/[id]`         | **every** `PATCH /api/admin/orders/[id]` | `GET` readable without elevation |
| `orders/[id]/payment` | `POST /api/admin/orders/[id]/payment`    | ungated                          |
| `pricing-config`      | `PUT /api/admin/pricing-config`          | ungated                          |

Two refusals are distinct and must not be conflated in an incident:
`StepUpRequiredError` (403) means the actor is authorized but has no live
elevation; `CapabilityDeniedError` (403) means the actor holds no capability at
all. Neither is a 500, and neither reveals which grants other principals hold.
An action that no capability maps to is **denied**, not defaulted. Successful
admission commits its own audit record, and if that record cannot be written the
action is refused — a privileged action may not exist without its evidence.

`reassertElevatedAuthorization` repeats the whole check inside the caller's
transaction, immediately before the final service boundary that performs the
effect. This is what stops an elevation that lapsed — or a credential, session
or grant revoked — between route entry and the mutation from being spent anyway.

Rate limits: 60 privileged mutations per account per minute, a 300/minute flood
cap keyed on a **platform-set** client header only (a client-supplied forwarding
header is not authoritative identity, so a request naming someone else's address
cannot spend that address's budget), and an additional 10/account/minute limit
on the legacy `PUT /api/admin/pricing-config`.

### Elevation

`ELEVATION_WINDOW_MS` is `15 * 60_000` — the owner's approved value. An
elevation is an immutable window created by a verified WebAuthn assertion.
Activity never extends one and nothing overrides it: a new assertion creates a
new row. The window is additionally clipped by the session's own absolute
expiry, and the database enforces the fifteen-minute bound independently of the
application module.

The password-only step-up ceremony has been removed **with no fallback**.
`POST /api/admin/marketplace/step-up` rejects a `password` field by validation
rather than quietly downgrading it, because password re-entry re-proves
knowledge of the same credential the session was established with and is not a
second factor.

### Sessions

A token minted before the session registry existed has no session identity and
therefore cannot authorize a protected action, even though it still grants
ordinary access. Individual sessions, credentials and elevations can be revoked
from the account security console, and revocation takes effect on the next
request rather than at token expiry.

### Recovery

Routine recovery and factor replacement each require **two distinct, currently
authorized humans**; incident recovery additionally requires the named Owner and
an independent non-financial Security Custodian. The capabilities are separate
and cannot substitute for one another: `ACCOUNT_RECOVERY_APPROVAL`,
`FACTOR_REPLACEMENT_APPROVAL`, `INCIDENT_OWNER_APPROVAL`,
`INCIDENT_SECURITY_APPROVAL`.

`READY` is not a durable authorization bypass. Execution re-checks every
approval under lock, consumes each once, re-validates the approved candidate
credential before any write, asserts the activation count, and then requires a
fresh password sign-in and a fresh WebAuthn assertion. Elevation is never minted
by a recovery. An approver must be a governed human identity distinct from the
subject's, must currently hold the capability, and must have completed a fresh
assertion bound to that request's digest **and revision** — so a proof issued
for an earlier revision can never be replayed.

Dual control governs recovery and initial privilege grants only. It is
deliberately **not** a blanket two-person rule for ordinary financial actions,
and a recovery approval can never satisfy a financial capability, bypass
readiness evidence, or extend the elevation window.

### Email verification gate

The cutoff is **acceptance and payment**, not browsing. A buyer may browse and
receive a non-binding quote with an unverified address. The buyer's current
address must be verified before an accepted order is created, before Checkout is
issued or retried, and before a payable URL is returned. This covers existing
unverified accounts, existing unpaid orders, retries, and
administrator-on-behalf issuance. Accepted-request replay, paid access,
reconciliation, webhooks and provider-result retention are unaffected.

No registration or seeding path verifies an address; a new account is unverified
until it proves ownership of the address it holds right now. Every address
writer records `EMAIL_VERIFICATION` audit evidence — registration and seeding
included — and never writes the address itself into the evidence.

### What the database refuses regardless of the application

Row-level retention, append-only and write-once triggers, plus `BEFORE TRUNCATE`
backstops, protect authentication provenance, privileged authority and pricing
continuity. `AuthPrincipalAccount` and `AuthGrant` additionally refuse an INSERT
with no bootstrap manifest provenance. These guards are enforced at the database
boundary, so an application-role write cannot bypass them — but they are not a
substitute for independent custody. A person controlling infrastructure roots
could still defeat the separation; preventing that requires genuinely
independent custody, not two UI roles held by one person. Application-database
audit evidence does not prove independence against an infrastructure root or a
restored database.

### Operator actions

- A privileged ceremony that refuses with an undeclared-environment error is a
  configuration fact, not an outage. Set `AUTH_ENVIRONMENT` for the intended
  environment; do not borrow another environment's values to make it work.
- Never generate a bootstrap root, signer appointment or checkpoint input inside
  the application, from a script, or with an AI agent. They are externally
  governed and must be supplied under separate approval.
- A refusal to elevate is not an incident to be worked around. Re-run the
  ceremony; do not widen a window, add an override, or reintroduce a
  password-only path.
- Verify a restore point by restoring it. A dump that has not been restored is
  not a restore point, and a database rollback does not roll back Stripe.

## S3 bucket configuration

The app uploads directly from the browser with presigned PUTs, so the bucket
must have CORS. The following configurator commands are operator instructions,
not authorization to change a bucket. Inspect the proposal first; apply only
with separate approval and a bucket-administration identity (not the app's
runtime key, which should stay object-scoped):

```bash
# Prints the full configuration without calling AWS.
npm run s3:configure

# Applies it (idempotent).
npm run s3:configure -- --apply
```

The script sets:

- all four public-access blocks on, ACLs disabled (`BucketOwnerEnforced`);
- SSE-S3 (`AES256`) default encryption and versioning;
- CORS for `CORS_ALLOWED_ORIGINS` (comma-separated origins, no paths) with
  `GET`, `PUT`, `HEAD` and exposed `ETag`;
- lifecycle: abort incomplete multipart uploads after 7 days, expire `backups/`
  after 35 days and reclaim its noncurrent versions after 30 days, and reclaim
  noncurrent versions of each regenerable namespace after 30 days;
- a bucket policy that denies every request made over plain HTTP.

### Retention is per object class, never bucket-wide

The bucket previously carried one bucket-wide `NoncurrentVersionExpiration`
rule. Any version that became noncurrent — an overwrite, a delete marker, an
operational rewrite — was expired 30 days later, including versions under
`publications/`. Those are the bytes an immutable edition, order, entitlement
and public listing reference by exact S3 version id, so that rule could destroy
a sold artifact. It has been replaced by class-scoped rules, and
`scripts/s3-retention-policy.ts` refuses to emit any rule set in which a
destructive rule is bucket-wide or selects `publications/` — including partial
prefixes such as `pub`, `publications`, and `publications/<versionId>`.

| Namespace                                                             | Class                                             | Current version                          | Noncurrent versions                        |
| --------------------------------------------------------------------- | ------------------------------------------------- | ---------------------------------------- | ------------------------------------------ |
| `publications/`                                                       | Retained editions, retained sources, public media | never expired                            | never expired                              |
| `ai-covers/`, `assets/`, `pdfs/`, `previews/`, `renders/`, `uploads/` | Regenerable or attempt-scoped                     | never expired                            | expired after `S3_NONCURRENT_VERSION_DAYS` |
| `backups/`                                                            | Database backup copies                            | expired after `S3_BACKUP_RETENTION_DAYS` | expired after `S3_NONCURRENT_VERSION_DAYS` |

`publications/` is the only namespace whose exact version id is recorded in the
database (`PublicationArtifact.storageVersionId`,
`PublicationSourceReference.storageVersionId`,
`PublicationPublicMedia.storageVersionId`). Every other key is either minted per
attempt or content-addressed, so a noncurrent version there is unreferenced and
safe to reclaim.

Current versions outside `backups/` are never expired by lifecycle: `renders/`
holds the published PDF and page previews that submissions and orders reference.
Retention windows are operator-owned, not hard-coded: set
`S3_NONCURRENT_VERSION_DAYS`, `S3_BACKUP_RETENTION_DAYS` and
`S3_MULTIPART_ABORT_DAYS` to the D06-approved values. An invalid value fails
before any AWS call. The defaults only preserve the behaviour this bucket
already had.

### Opt-in guardrails

Both are off by default because neither is reversible without a deliberate
operator action:

```bash
# Also deny deletion of publications/* for every principal, including root.
npm run s3:configure -- --apply --protect-retained-deletions

# Also put a legal hold on every existing retained edition version.
npm run s3:configure -- --apply --legal-hold-publications
```

`--legal-hold-publications` requires a bucket created with Object Lock. The
script reads the bucket first and refuses to apply anything when Object Lock is
unavailable, because `PutBucketLifecycleConfiguration` replaces the whole
configuration and a half-applied run is not recoverable by re-running. Legal
holds are applied to object versions only, never to delete markers.

`npm run s3:configure` also prints a least-privilege runtime access policy for
review. It grants delete only on the regenerable namespaces, never on
`publications/`, and never grants the application a write to `backups/`. The
runtime role itself is managed outside this script.

Not yet verified: the real bucket's versioning, lifecycle, Object Lock and IAM
settings, and an isolated restore that reconstructs a representative order,
edition, entitlement and the exact referenced object bytes with matching hashes.
Both need authorized bucket access; the script and its unit tests only prove the
configuration this repository would apply is safe.

Upload finalization never deletes the staging source, and retries reuse the
deterministic content-addressed canonical key, so a failed registration
transaction leaves a reusable object rather than a broken retry. A canonical
object whose registration never succeeded, or a staging object that was never
finalized, is therefore retained indefinitely. If orphans become a concern,
first pause upload finalization and publication, drain all in-flight asset
registration requests, and keep finalization paused for the entire sweep. Then
inventory and sweep `assets/<userId>/canonical/` keys with no matching
`Asset.s3Key` row and staging keys past the upload retry window. Revalidate each
candidate immediately before deletion; never sweep while registration is active.
This is a manual operator task, not an automatic lifecycle rule.

## Database backups and restore

Two independent layers:

1. **Neon point-in-time restore (primary).** Confirm the retention window in the
   Neon console (project settings). Before any destructive migration, note the
   current timestamp so a branch can be restored to it.
2. **Nightly logical dump (secondary).** `.github/workflows/backup.yml` runs at
   02:30 UTC, writes a custom-format `pg_dump`, verifies it with
   `pg_restore
   --list`, and keeps it as a 30-day workflow artifact. It
   requires the `DATABASE_URL` repository secret. To copy dumps off GitHub as
   well, set the `BACKUP_S3_BUCKET` and `AWS_REGION` repository variables
   (matching the destination bucket) plus the `AWS_ACCESS_KEY_ID` /
   `AWS_SECRET_ACCESS_KEY` secrets. The lifecycle rule on the app bucket expires
   copies under `backups/` after 35 days and reclaims their noncurrent versions
   after 30 days; add an equivalent rule if the backup bucket is a different
   one.

A successful `pg_restore --list` proves archive readability, not restorability.
Logical dumps do not contain S3 objects or cluster roles. The workflow's
`--no-owner --no-privileges` deliberately omits ownership/ACL restoration; real
provider-managed identity permissions need an approved, provider-specific drill.
Preserve all schemas, including `neon_auth`; do not treat its objects as app
NextAuth tables or remove them because Prisma does not declare them.

Local disposable rehearsal (no remote credentials/providers):

```powershell
# Set TEST_DATABASE_URL to the approved local test DB first; never DATABASE_URL.
# Also designate the restore target explicitly. restoreTarget() refuses to infer
# one from a shared default port: it asserts a non-empty RESTORE_CONTAINER
# matching ^[a-z0-9][a-z0-9_.-]{0,62}$ and a RESTORE_MAJOR of exactly 16 or 17.
$env:RESTORE_CONTAINER = "<a running container you own>"
$env:RESTORE_MAJOR = "17"
node node_modules/tsx/dist/cli.mjs scripts/test-db.ts restore
```

Omitting either variable fails fast with
`Restore requires an explicitly
designated owned container name` or
`Restore requires an explicitly designated
PostgreSQL 16 or 17 target`. That
refusal is intended, not a defect to work around: the target is re-verified
against the running container before any write, so a guessed or defaulted target
cannot receive a restore. Both variables are inherited by the sanitized test
environment as disposable local designations and are never credentials, so they
are safe to set in a shell or in `.env`.

This command accepts only the designated loopback PG16 port 55432 or PG17 port
55433/container. It creates uniquely named SOURCE and RESTORED scratch
databases, uses dump/restore clients matching the selected server major (16 or
17), migrates/seeds only SOURCE, restores into empty RESTORED with
`--exit-on-error --single-transaction`, compares complete row hashes and
schema/catalog definitions, exercises restored financial guards, and removes
only databases it created. The selected base DB is hashed before and after; it
is never migrated, seeded or restored over. Do not run other DB suites
concurrently. Evidence is under `test-results/batch7-restore-pg16` or
`batch7-restore-pg17`. Synthetic in-memory retained-image/PDF recovery and
corruption checks are labeled local models, not real S3 or printing evidence.
The initial `INCOMPLETE` evidence and console output record planned scratch
names. Normal error cleanup attempts every acknowledged owned name, retains
failures for investigation, and still closes the base connection. Forced process
termination, Ctrl+C, machine shutdown or an uncertain CREATE response can leave
scratch resources; no signal-safe cleanup guarantee is made. Compare the exact
run's planned names with a read-only audit before requesting local cleanup. If
cleanup fails, investigate the exact reported owned scratch name; do not
force-drop arbitrary databases, terminate other connections or widen the target.
The PG17 drill tests the nightly workflow's current client format; PG16 tests
the CI server major separately. A PG17 archive is not a supported PG16
downgrade: its restore setup can require `transaction_timeout`, which PG16 does
not have. Do not filter restore SQL or ignore errors to claim downgrade
compatibility.

For an approved real recovery, retain a fresh pre-incident backup and create a
new isolated Neon PITR branch or empty restore target. Do not use `--clean`
against an existing database. Quiesce separately approved consumers/writes,
verify every schema and retained history (IDs, scenes/pins, approved artifacts,
quotes/FX/attempts/events, orders, Vault consent), then reconcile provider
changes since the restore point before any cutover. Recover referenced private
S3 keys from the approved retained version/copy; verify byte lengths, SHA-256
manifests, image decoding and both PDF geometries. Never overwrite approved
masters merely to repair a download or infer a historical reading PDF that did
not exist.

Inspect restored template inventory without reseeding automatically: seeding can
create an admin/default tariff and update managed templates. Any migration,
reseeding, provider-schema action, deployment or cutover requires separate
approval and a preservation comparison. A dump is not a financial rollback:
Stripe charges/refunds and physical shipments remain external facts.

## Release verification

Run the CI gate locally before tagging a release:

0. Start an isolated test database and point `TEST_DATABASE_URL` at it in
   `.env`. Steps 3, 5 and 7 refuse to run without it, and they never fall back
   to the application `DATABASE_URL`. The URL must be local
   (`127.0.0.1`/`localhost`) and the database name must contain `test`:

   ```bash
   docker run -d --name titchybook-test -p 127.0.0.1:55432:5432 \
     -e POSTGRES_USER=titchybook_test \
     -e POSTGRES_PASSWORD=local_test_only \
     -e POSTGRES_DB=titchybook_test \
     postgres:16
   ```

   ```bash
   # .env (never .env.example, which is committed)
   TEST_DATABASE_URL="postgresql://titchybook_test:local_test_only@127.0.0.1:55432/titchybook_test"
   ```

1. `npm ci` to install exactly the audited lockfile.
2. `npm run audit:dependencies`. The first half
   (`--omit=dev
   --audit-level=low`) must report zero findings: anything
   reachable from production code fails the build. The second half fails on
   _critical_ development findings. Fresh audit output determines advisory
   counts/chains; old snapshots are not current evidence. Do not use a blanket
   `npm audit fix`, which can pull major versions; review dependency changes
   separately. Running an advisory check contacts the registry and needs the
   applicable access approval.

   Production advisories can be published at any time and will turn CI red on
   this step before a single test runs, so re-run it locally rather than
   assuming the last green run still holds.
3. `npm run test:db:migrate` (local test target only; deploy plus schema diff).
4. `node node_modules/eslint/bin/eslint.js . --max-warnings=0`;
   `npm run typecheck`. Direct ESLint avoids npm argument-forwarding
   differences.
5. Run serially per database: `npm run test:pricing`; `npm test`;
   `npm run test:integration`. Repeat DB suites on PostgreSQL 16 and 17.
6. `node node_modules/tsx/dist/cli.mjs scripts/test-db.ts build`; the isolated
   production build must include `ƒ Proxy (Middleware)`. Do not substitute an
   ordinary build that inherits developer application/provider credentials.
7. `npm run test:browser` (isolated production-mode server, port 3100);
   `npm run test:design` separately. Capture saved PDF bytes/checksums/parser
   and actual desktop/mobile browser screenshots, not only successful requests.
8. Run the disposable restore command above on both approved local DB targets.
   Preserve executed output and evidence; recheck cleanup and schema drift with
   `node node_modules/tsx/dist/cli.mjs scripts/test-db.ts schema-audit`. This
   validates the schema, migration status and Prisma-managed public-schema diff
   without deploying migrations. It is not an all-schema/role/PITR audit.

The matching-client restore drill is deliberately local-only: it requires the
explicitly designated Windows development containers/loopback ports. CI's
independent ephemeral PG16 service runs integration migration-preservation and
service-journey tests plus schema audit, but does not execute that drill or
certify PG17 restore. Retain both local PG16/17 restore reports for release
review.

For fixture recovery, first explicitly re-establish the approved local
`TEST_DATABASE_URL`, then run:

```powershell
node node_modules/tsx/dist/cli.mjs scripts/test-db.ts payment-evidence audit
```

This is a read-only snapshot of synthetic users, product counts, limiter counts
and matching scratch names. Match remaining users to the exact seed output; use
`payment-evidence cleanup <adminId> <customerId>` only for the two evidenced
identities, or `cleanup-interrupted <exactId...>` for an evidenced partial seed.
Identity/target guard failures are failures, not proof of cleanup. If users are
already absent, verify product records and stop; do not widen deletion. Registry
cleanup removes exact process-owned user/email/IP limiter keys. Older/shared
limiter buckets survive; inspect provenance before any cleanup and never clear
all buckets merely to produce an empty audit.

All harness entry points sanitize inherited credentials and block Node remote
egress, including server children. Browser route interception alone cannot
isolate server-side SDK calls. Never run ordinary application worker commands
with developer `DATABASE_URL` for a local test. Add explicit test-only values to
`scripts/test-environment.mts` for new required variables; do not copy provider
secrets into fixtures. Request runtimes report configuration problems; workers
refuse invalid production configuration, and weak session secrets fail startup.

### Local Batch 7 evidence — not release approval

The local uncommitted worktree was verified on November 18, 2026. No production
migration, deployment, provider operation, tariff activation, payment/refund,
dependency installation, commit or push was performed. No new product schema was
added in Batch 7. Earlier batch migrations remain subject to production
preflights and separate approval. The immutable stabilization plan was not
edited.

| Executed command (through the sanitized harness)              | Result and boundary                                                                                                                                                  |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scripts/test-db.ts unit`                                     | 645 tests / 35 files passed, including 16 restore-safety cases.                                                                                                      |
| `scripts/test-db.ts pricing`                                  | 40 passed; synthetic/local pricing, not tariff approval.                                                                                                             |
| `scripts/test-db.ts integration` on PG16 and PG17             | 342 tests / 24 files passed on each target, including the composite journey and migration preservation.                                                              |
| `scripts/test-db.ts restore` on PG16 and PG17                 | Matching-client full logical restore, 397 catalog entries, row/sequence hashes, restored guards, local retained bytes, scratch cleanup and base preservation passed. |
| Direct strict ESLint; `npm run typecheck`; `git diff --check` | Passed; the line-ending warning for the existing asset presign file is not a test failure.                                                                           |
| `scripts/test-db.ts build`                                    | Isolated production build passed with `Proxy (Middleware)`.                                                                                                          |
| `scripts/test-db.ts browser`                                  | Final post-build full run: 66 passed in 6.5 minutes, including current fixture cleanup. The separate eight-test auth rerun also passed.                              |
| `scripts/test-db.ts design`                                   | Unchanged full retry: 17 passed. Earlier initial navigation timed out with a blank page; no timeout/test suppression was applied.                                    |
| `scripts/test-db.ts schema-audit` on PG16 and PG17            | Valid schema, 19 migrations up to date, no Prisma-managed diff. Not provider-schema/ACL certification.                                                               |

All `scripts/test-db.ts` entries above are invoked as
`node node_modules/tsx/dist/cli.mjs scripts/test-db.ts <action>` with an
explicitly re-established local `TEST_DATABASE_URL` for DB actions. The revised
fulfillment matrix exposes all 36 status pairs as individual cases instead of
placing them under one 30-second test deadline; no transition assertion was
removed. The previous PG17 full run timed out in that combined case. The current
complete PG16/17 reruns passed all cases. First signed-event insert concurrency
uncovered a Prisma empty-update upsert race; recovery reads the committed winner
only for P2002 and still rejects a changed immutable digest. Six simultaneous
first deliveries and the composite's three deliveries passed without duplicate
goods.

| Spec requirement              | Authoritative local executed coverage; outstanding boundary                                                                                                                                                                                        |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1 retained sources           | `asset-safety`, `editor-queue`, composite journey: scenes/pins/jobs and concurrent reference/removal protections; real S3 recovery open.                                                                                                           |
| C2 canceled rejection         | `submission-moderation` unit/browser and editor integration: zero request on cancel, bounded reasons, duplicate/race/error handling.                                                                                                               |
| C3 safe resume                | `dashboard-recovery`, persistence and editor browser: transient/not-found distinction, recovery pointers, reload/conflict/inline navigation.                                                                                                       |
| F1 destinations               | `pricing-offer`, `orders-quote`, order-quote browser: country/postcode/service/exclusion rules; business/carrier approval open.                                                                                                                    |
| F2 frozen retry               | `orders-quote`, payment attempts and composite: original FX/amount/terms despite current pricing changes; real Stripe acceptance open.                                                                                                             |
| F3 canonical payment          | `payment-provider`, `payment-reconciliation`, composite: exact references/amount/currency/mode, first-delivery races, refund/dispute holds and recovery; real provider events open.                                                                |
| F4 atomic settlement          | `order-settlement`, payment reconciliation and migration suites: locks, rollback/retry, legal transitions and one private Vault entry.                                                                                                             |
| F5 private image caching      | `asset-safety`: owner/admin authorization and private/no-store response assertions; real bucket/CDN permissions open.                                                                                                                              |
| F6 validated finalization     | `asset-upload`, `asset-safety`, composite: actual decoded format/bytes/dimensions, corrupt/animated/oversize bounds, canonical retained key; real S3 acceptance open.                                                                              |
| F7 template dependency guards | `asset-safety`, `template-pin-detach`: identical deletion protections and retained pinned/materialized content.                                                                                                                                    |
| F8 matching accepted quote    | `order-quote-ui`, `orders-quote`, order-quote browser: stale/failed/out-of-order offers, durable idempotency/storage ambiguity, explicit acceptance and exact charge.                                                                              |
| F9 authentication             | Auth/reset/role/email unit, integration and real-Next browser: registration/login/logout, reset reuse/concurrency, current-role downgrade, minimized logs and escaped accented names; actual email delivery open.                                  |
| I1 truthful downloads         | PDF unit/integration/design/browser: native saved bytes, checksums/parser, missing/interrupted/error paths; no disk-save success claim. Original remote symptom and common-reader/physical acceptance remain unverified.                           |
| I2 compatible PDF actions     | Shared print/reading download service, AI delegation and historical print-only cases passed; no replacement historical reading PDF.                                                                                                                |
| I3 generation operations      | Worker-process/editor-queue/AI/queue-health and restore tests: persisted claim/fences/retry/publication/local recovery passed; fresh deployment/scheduler/backlog/real storage acceptance open.                                                    |
| I4 correction                 | Submission duplicate and moderation/editor browser plus composite: exact scenes, separate new correction, retained original review/artifacts; template pins covered separately.                                                                    |
| I5 admin states               | Moderation, payment UI and queue-monitor unit/browser: loading/error/retry, actual render state, no false approval/settlement/receipt success.                                                                                                     |
| Coherent existing-product UX  | Editor/navigation/undo/recovery/mobile browser, quote/payment/Vault UI, design geometry: saved/dirty/offline/conflict states, accepted foreign charge plus HUF, persisted payment, separate consent/receipt wording, first-user guidance.          |
| Preservation                  | Migration and restore fixtures retain original IDs/scenes/pins/PDFs, legacy unknown facts, frozen quotes/FX, payments/orders/Vault consent and synthetic `neon_auth`; no preservation claim for an untouched production dataset or provider roles. |

Latest composite reports and saved PDFs:
[PG16 journey](../test-results/batch7-journey-pg16/evidence.json),
[PG17 journey](../test-results/batch7-journey-pg17/evidence.json),
[PG16 restore](../test-results/batch7-restore-pg16/evidence.json),
[PG17 restore](../test-results/batch7-restore-pg17/evidence.json). The journeys
verify native Chromium disk-saved print/reading bytes against the manifest and
parser: one 297×210 mm print page and eight 74×105 mm reading pages. The
accepted EUR 32.60 is recovered with the same durable attempt after ambiguity,
then canonically confirmed, disputed/won, shipped and partially/fully refunded
without erasing fulfillment or duplicating Vault. Auth sessions, email and
S3/Stripe transports are mocked in that composite; it is not a same-book full
NextAuth/real-provider browser journey.

Independent local browser-use inspected the EUR 27.40 / EUR 10.00 partial-refund
order, private Vault receipt caveat, editor title save/reload and admin payment
history. [Editor screenshot](../test-results/batch7-editor-desktop.png) and
[admin history screenshot](../test-results/batch7-admin-orders-payment-history.png)
were inspected. That browser could not resize to the requested mobile viewport
or operate the native rejection prompt; do not claim independent cancellation or
mobile proof from it. Automated browser tests provide those scoped assertions.

Final local read-only audits after the full browser and integration/restore runs
found zero users/product/history/assets/jobs/pricing/drain records and no
matching scratch databases on both targets. PG16 retained two limiter buckets
and PG17 one; their ownership was not established and they were not
blanket-deleted. The historical exact-ID cleanup attempt failed its identity
guard; both-target audits established the old identities were already absent. A
new PG17 seed/exact-two-ID cleanup succeeded and its audit found no remaining
product fixtures. The isolated browser server stopped after its suite; no
ongoing preview availability is claimed.

CI now runs direct strict ESLint and post-integration schema audit and retains
`test-results/`, including journey evidence. This workflow change was not
executed on GitHub. No fresh registry dependency-advisory or external
deployment/provider check was run; historical advisory counts and queue/tariff
observations are not current acceptance evidence. Local passes leave every gate
below open.

### External acceptance and pilot gate

Green local/CI tests are necessary, not release or pilot approval. Retain a
requirement-by-requirement record with actual executed evidence and clearly
unverified items. Still required before a limited manual pilot:

- Exact deployed SHA/schema compatibility and fresh scheduled drain/backlog/
  alert evidence, with controlled queued AI/render consumption and failure
  recovery.
- Separately approved isolated staging with dedicated private S3 bucket/prefix,
  Stripe test account, controlled email recipients and any approved AI smoke.
  Complete same-book registration/create/edit/upload/save/resume/generate/
  reject-correct-resubmit/approve/download/quote/test-checkout-retry/confirmed
  payment/admin fulfillment/refund-dispute/Vault-consent journey, with separate
  author and administrator identities. Mocks do not prove provider acceptance.
- Real private S3 upload/finalization/read/retained-object restore; Neon PITR
  and provider-owned `neon_auth`/permission preservation; approved
  recovery/cutover and reconciliation procedures demonstrated on isolated
  targets.
- Chrome plus Edge/Adobe Reader opening/print-dialog checks; actual-size A4
  landscape printing/folding; clipping, font/accents, image quality and page
  order evidence. Printer/carrier approval for the existing booklet and
  packaging.
- Business-approved country/service/postcode exclusions, packaging/Vault-copy
  weight assumptions, unchanged or separately approved tariffs, refund/
  fulfillment handling and tax/invoice obligations. No automatic tariff reset.
- Named accountable operational owner, finance/refund approver and physical
  Vault operator, with backup/alert/reconciliation coverage. Names must be
  supplied by the business; they are not inferred from repository accounts.

Local Batch 7 approval authorizes none of those external actions. Record each
approval, owner and evidence reference before enabling commercial checkout or
announcing a pilot; missing or indirect evidence leaves the gate open.

## Deploy checklist

This section is a checklist for a separately approved deployment, not permission
to perform one. Inspect the exact migration set and compatibility before
choosing a cutover sequence. The drain scheduler needs fresh
heartbeat/consumption evidence; a row left by an old deployment is insufficient.

### Before deploying

0. Resolve the deployment mapping explicitly. This checkout is linked to the
   Vercel project named `titchybooks` (`.vercel/project.json`:
   `projectName: "titchybooks"`, `orgId: team_yAFYdX9LdFr8SJm202MKP37T`), while
   the repository is `Crowdspender/titchybooks-app`. **That mapping is
   unverified and must not be assumed correct.** Establishing which Vercel
   project actually serves production, and whether preview deployments inherit
   production payment or storage write authority, needs read access to the
   Vercel and GitHub organisations — it cannot be settled from this repository.
   Do not re-link, rename or repoint a project as part of a deployment; record
   the verified serving project, team, domain and candidate-SHA mapping first.
   Until then a green gate cannot be tied to a serving deployment, which is a
   NO-GO condition.

1. Confirm CI is green on the exact commit being deployed.
   `.github/workflows/ci.yml` runs the whole gate (dependency audit, migrate,
   lint, typecheck, unit, integration, build, browser) against an ephemeral
   Postgres service. Green CI proves only its executed isolated coverage and
   does not certify providers, real restore, printing or business acceptance. It
   needs no repository secrets.
2. Ask production what it is actually missing, rather than trusting a count from
   a plan or a PR description — migrations are added between releases:

   ```bash
   npx prisma migrate status   # against the production DATABASE_URL
   ```

   Whatever it lists as not yet applied is exactly what `migrate deploy` will
   run in step 6.

   `migrate status` only reports the migrations table, not all catalog drift or
   provider-owned objects. Historical audit counts are not current-state proof.
   Inspect pending SQL and all schemas read-only, including provider-managed
   `neon_auth`. **Never run `prisma db push` against production**: undeclared
   objects are not disposable. Do not remove or rewrite provider tables, schemas
   or permissions as part of this stabilization.
3. Capture a restore point.
   `20261110100000_drop_deprecated_user_business_columns` is destructive and has
   no down migration, so before this release set:

   - note the current Neon timestamp so a point-in-time branch can be created at
     it, and
   - run `.github/workflows/backup.yml` manually (`workflow_dispatch`) and wait
     for the verified dump artifact.

   Even additive migrations need uniqueness/data preflights and rehearsed
   preservation. Duplicate Vault/order/provider identifiers require an approved
   remediation decision, not deletion. Confirm backup freshness/restorability
   and the acceptable recovery window; do not assume a nightly dump is
   sufficient.
4. Confirm every Vercel environment variable is present and non-placeholder.
   [`src/lib/env-validation.ts`](../src/lib/env-validation.ts) reports runtime
   problems through request instrumentation. `assertProductionEnv()` throws for
   invalid production workers; the request server serves with reported feature
   failures except for the independently fatal weak-session-secret guard:

   - Required: `DATABASE_URL`, an effective strong
     `AUTH_SECRET`/`NEXTAUTH_SECRET` (or configured rotation list),
     `CRON_SECRET`, `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
     `S3_BUCKET_NAME`.
   - Optional features need approved valid credentials: `OPENAI_API_KEY` (AI),
     `RESEND_API_KEY` (email), `STRIPE_SECRET_KEY`/`STRIPE_WEBHOOK_SECRET`
     (payments). Missing values are reported; do not assume both payment paths
     share one gate.
   - Online shipping additionally requires approved
     `ORDER_SHIPPING_POLICY_JSON`. An absent/unsupported policy uses manual
     quotes. Never use the synthetic test policy in production or activate
     coverage without business approval.
   - Queue timings are validated against each other, not merely for presence:
     `AI_BOOK_LEASE_MS` must exceed `DRAIN_BUDGET_MS` and be at least twice
     `AI_HEARTBEAT_MS`, and `DRAIN_BUDGET_MS` must stay under the drain routes'
     60s `maxDuration`. Boot is refused otherwise, because the failure mode is a
     live drainer being evicted mid-budget and its job double-claimed.

   `CORS_ALLOWED_ORIGINS` must list every production origin; re-run
   `npm run s3:configure -- --apply` if any of them changed.
5. Confirm the GitHub repository secrets and variables the workflows need:

   | Workflow     | Required                                      | Optional                                                                                           |
   | ------------ | --------------------------------------------- | -------------------------------------------------------------------------------------------------- |
   | `drain.yml`  | `PROD_URL` (no trailing slash), `CRON_SECRET` | —                                                                                                  |
   | `backup.yml` | `DATABASE_URL`                                | `BACKUP_S3_BUCKET` + `AWS_REGION` variables, `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` secrets |

   `CRON_SECRET` must be byte-identical to the Vercel value: the drain routes
   fail closed with `401` on a mismatch, which stops both queues silently. Note
   that `PROD_URL` is a GitHub secret only and must **not** be added to Vercel.

### Deploying and verifying

6. Apply migrations explicitly: `npx prisma migrate deploy` against the
   production `DATABASE_URL`. (`npm run build` only regenerates the client.)
7. Verify approved AI-ready template inventory before enabling autonomous AI. If
   absent, choose an explicitly approved publication or reseed action.
   `npx prisma db seed` is a write: it may create an admin/default pricing and
   update managed templates. Snapshot pricing/pins/history first; preserve
   current tariffs and admin-authored templates. Do not seed automatically
   during deployment or restore merely to make an inventory check green.
8. Confirm the AI template inventory is non-empty before announcing the feature:

   ```bash
   psql "$DATABASE_URL" -c 'SELECT count(*) AS ai_ready_templates FROM "Submission" \
     WHERE "isTemplate" = true AND "aiReady" = true AND status = '\''APPROVED'\'';'
   ```

   A count of `0` blocks autonomous AI acceptance. Obtain approval to publish an
   AI-ready template or reseed, rather than modifying restored history silently.
9. For approved payment activation, verify the endpoint/account/test-or-live
   mode and matching signing secret. Subscribe to required Checkout completion,
   expiration, async success/failure; payment-intent success/processing/failure/
   cancellation; charge/refund updates; and charge-dispute lifecycle events.
   Current code reconciles `checkout.session.*`, `payment_intent.*`, `charge.*`
   (including `charge.dispute.*`) and `refund.*`; a two-event subscription does
   not cover refunds, disputes or delayed payments. Demonstrate actual test-mode
   delivery/replay/reconciliation before activation. Canonical reconciliation
   repairs missing deliveries without issuing new payments or refunds.
10. Verify `GET /api/health` returns `200` after deploy, then trigger
    `drain.yml` manually once so `/api/queue/health` has a drain heartbeat. Also
    confirm a logged-out `GET /dashboard` returns `307` to
    `/login?callbackUrl=...`; page protection depends on the `Proxy` entry in
    the build.
11. Check `/admin/queue` after the first scheduled drain, and `/admin/orders` to
    confirm the payment reconciliation banner is empty.
12. Point an external uptime monitor at `/api/health` on a 1-minute interval and
    alert on any non-200. Nothing else in this stack notifies you that the app
    itself is down: `drain.yml` only reports queue health, and only every five
    minutes.

## Incident checklist

- **App 5xx / health 503:** check Neon status and connection limits, then Vercel
  function logs. `/api/health` distinguishes database reachability from
  application errors.
- **Queue unhealthy:** read `reasons[]` from `/api/queue/health`; if
  `drain-stalled`, check the latest `drain.yml` runs and the Vercel
  `CRON_SECRET`; if `due-backlog`, inspect `/admin/queue` for failed or
  long-running jobs.
- **Failed job:** reproduce with the stored `errorMessage` and stage. AI jobs
  persist stage output, so a retry resumes from the last completed stage.
- **Payment review/banner:** inspect retained event outcomes and canonical
  history. Reconcile before fulfillment; dismissal alone changes no payment or
  hold. Authorize refunds separately in Stripe Dashboard and reconcile
  afterward.
- **Reported payment but pending order:** investigate exact account/mode,
  delivery logs, amount/reference mismatches and transient DB/provider failures.
  Use admin reconciliation or approved replay; never mark paid solely on a
  return URL or issue a new Checkout to repair an unknown paid attempt.
- **Accidental deletion/bad migration:** retain incident evidence and a fresh
  backup; obtain approval for isolated PITR/restore verification and cutover.
  Reconcile external Stripe and physical fulfillment after the restore point.
  Reverting code cannot undo destructive SQL or external payments; preserve the
  old compatible application artifact and never invent a down migration.

## Outstanding plan gates

Recorded so that a gated requirement is never mistaken for a finished one. Each
item below is blocked on authority or access outside this repository; none may
be closed by inventing a policy, a threshold or a name.

### Privileged financial administration has no step-up control

`marketplaceActor(true)` in `src/lib/marketplace/http.ts` authorises on a
session plus `role === 'ADMIN'` and nothing else. There is no MFA, no step-up
and no re-authentication anywhere in `src/`, so
`POST /api/admin/orders/:id/payment` (`RECONCILE`, `RELEASE_HOLD`),
`/api/admin/marketplace/finance` and the notification recovery route are
reachable by any current ADMIN session. The credential binding in
`src/lib/session-binding.ts` revokes every session issued before a password
change and ends the session of a deleted account, but it does not re-prove the
operator's identity at the moment of a financial action.

Closing this needs the approved verified-contact requirements and the approved
step-up policy (M01/D01). Until then, treat unrestricted financial
administration as unapproved and restrict who holds ADMIN.

### Promotion is not gated by required checks

`.github/workflows/ci.yml` runs on every `push` and `pull_request` with no
`branches` filter, and nothing in the repository can make its checks _required_.
Requiring the complete gate on the release branch, and prohibiting promotion of
a failed or unapproved candidate, is a GitHub branch-protection setting. Confirm
it is configured on the release branch; a green workflow that is not a required
check does not prevent promotion.

### The browser gate was red because the canonical origin was frozen at build time

`npm run test:browser` failed 2 of 86 tests until this was fixed; it now passes
86/86. Both specs — `tests/browser/editor.spec.ts:191` ("…submits with the
worker paused") and `tests/browser/ai-book.spec.ts:29` — assert durable queued
state, which only exists when no worker drains the queue.

Three facts had to be established before the cause was visible:

1. The wake is a **server-side** fetch. `wakeQueue('render')` at
   `src/app/api/submissions/[id]/submit/route.ts:15` POSTs to
   `/api/render/drain`, so Playwright's `context.route('**/*')` cannot hold it
   back — that interception only covers browser-originated requests. The lane
   therefore drained the queue the instant a job was enqueued, and
   `cleanupFixtures` intermittently deadlocked (Postgres `40P01`) when the
   drain's writes raced its deletes.
2. `testEnvironment()` builds on `offlineTestEnvironment()`, so the browser
   server really does receive a usable `NEXTAUTH_URL` and `CRON_SECRET`. The
   wake was authorised, not refused — which is why no wake diagnostic appeared.
3. The decisive one: `next.config.ts` inlined `NEXTAUTH_URL` through the `env`
   key, which substitutes a **build-time literal** into the server bundle.
   `queueOrigin()` therefore never read a runtime value, so no runtime
   configuration could pause the wake. This is also why omitting `NEXTAUTH_URL`
   from the browser server had no effect at all.

The fix is two changes, and neither weakens production:

- `next.config.ts` no longer inlines `NEXTAUTH_URL`. Server code reads
  `process.env` at runtime, no client bundle reads the variable, and a
  deployment can now correct its own canonical origin without a rebuild.
- `scripts/test-db.ts` sets `NEXTAUTH_URL` to a non-local `http` origin for the
  `server` and `server-quotes` actions. `queueOrigin()` refuses it, so the
  scheduled workflow remains the only drain path in the browser lane.

Verified after the fix: `queue-wake-skipped` is emitted 5 times while
`queue-wake-failed`, `render-failed` and `ai-book-failed` are all 0, so the lane
no longer runs a worker or manufactures render failures. Wake and drain
behaviour itself stays covered by `tests/unit/queue-trigger.test.ts`,
`tests/unit/queue-drain-routes.test.ts` and the integration queue suites.

`npm run test:design` passes 113 tests against the current tree.

### Current tree gate status

Executed against the current uncommitted worktree, all through the sanitized
harness. Every row below was re-run on 4 December 2026 **after** the
private-response cache-header change, so no result is carried forward from an
earlier tree:

| Gate                                   | Result                                                                                                                                                                                         |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npx eslint . --max-warnings=0`        | exit 0                                                                                                                                                                                         |
| `npx tsc --noEmit --incremental false` | exit 0                                                                                                                                                                                         |
| `npm run audit:dependencies`           | exit 0; 7 moderate advisories, all dev-only (`@typescript-eslint/*`), none reaching the critical threshold. The `ws` high-severity advisory that failed the assessment-baseline CI is resolved |
| npm test                               | 112 files / 3311 tests passed                                                                                                                                                                  |
| `npm run test:pricing`                 | 40 passed, 0 failed                                                                                                                                                                            |
| `scripts/test-db.ts schema-audit`      | exit 0; 74 migrations, "Database schema is up to date! No difference detected."                                                                                                                |
| `npm run test:integration`             | 32 files / 743 passed, 3 skipped (746)                                                                                                                                                         |
| `scripts/test-db.ts build`             | exit 0, `Proxy (Middleware)` present                                                                                                                                                           |
| `npm run test:browser`                 | 86 passed                                                                                                                                                                                      |
| `npm run test:design`                  | 113 passed                                                                                                                                                                                     |

The unit count rose from 103 files / 3219 tests to 107 files / 3256 tests with
the dependency-probe and accepted-terms surfaces added on 4 December 2026
(`tests/unit/dependency-health.test.ts`,
`tests/unit/dependency-health-route.test.ts`,
`tests/unit/marketplace-accepted-terms.test.ts` and
`tests/unit/marketplace-accepted-terms-route.test.ts`), and then to **108 files
/ 3267 tests** with `tests/unit/private-response-headers.test.ts` (11 tests)
added in the same pass, and finally to **109 files / 3278 tests** with
`tests/unit/marketplace-step-up.test.ts` (11 tests) added alongside the admin
step-up authentication factor.

The `schema-audit` row is new to this table and matters operationally: two
migration directories in this tree are untracked
(`20270103080000_capability_scoped_quote_control_dependencies`,
`20270103090000_commerce_notification_outbox`), and this gate confirms the
datamodel and the 73-migration history agree with the test database, so there is
no schema drift for the CI migrate-diff gate to fail on.

**The cache-header change is production-affecting and additive.** Thirteen GET
routes now send `Cache-Control: private, no-store`, `Vary: Cookie` and
`X-Content-Type-Options: nosniff` on every response, success and refusal alike.
No status code, body, authorization decision, query or transaction changed.
Route handlers are not edge-cached by default, so the exposure closed is browser
heuristic caching and any intermediary proxy, not the CDN. If a proxy in front
of the deployment was relying on heuristic caching of these responses, expect a
higher origin request rate after deploy — that is the intended correction, not a
regression.

**The guided-pagination timeout is resolved, not deferred.**
`tests/unit/flow.test.ts >
completion pagination after exhausted repairs > keeps six short sections on six
pages without padding or shrinking (guided: true)`
previously exceeded its 5000ms budget under parallel load. The cost was per
call, not one-time font loading: `measureTextBlock` invoked the full
`layoutDesignText` and then discarded the glyph outlines and paths it had just
built, while `shape()` re-resolved the face, glyph, bounding box and kerning
pair for every character of every growing candidate line — quadratic in line
length.

`src/lib/editor/design-text-layout.ts` now memoises per-face glyph indices,
glyphs, bounding boxes and kerning pairs in a `WeakMap`, and a new
`measureDesignText()` shares the same wrapping and shaping while stopping before
the outline loop. `layoutDesignText` output is byte-identical, which the
recorded-fixture `toEqual` assertions in `tests/design-browser/guided.spec.ts`
confirm. Measured effect: the guided variants dropped from 1256ms, 1355ms and
2653ms to 16ms, 29ms and 44ms.

No timeout was raised and no test was silenced. An earlier revision of this
runbook recorded both remedies as owner decisions; that was over-deferral, since
memoisation requires no external authority.

**The browser lane's green result is conditional.** It depends on two changes
that must both stay in place:

- `next.config.ts` no longer inlines `NEXTAUTH_URL` through the `env` key, so
  server code reads it at runtime; and
- `scripts/test-db.ts` withholds the canonical origin from the `server` /
  `server-quotes` actions, which leaves the scheduled workflow as the only drain
  path and keeps durable queued state observable.

Restoring the `env` key would freeze the origin again and return the two
durable-queued-state specs to `PROCESSING with attempts=1`, because the
application-triggered wake could no longer be paused from the harness.

A green local gate is not release approval: promotion still depends on the
required-check setting above, and on the approvals the remaining milestones
need. The "Local Batch 7 evidence" table earlier in this document is a dated
historical record and is not current proof.

### Dependency reachability probe

`GET /api/health/dependencies` (CRON_SECRET bearer, same guard as
`/api/queue/health`) reports whether this instance can reach what it needs:
database, queue drain freshness and backlog, the commerce notification outbox,
commerce alert conditions, and shape-only configuration for the queue wake
origin, storage, mail, marketplace payment and the production credential.

It exists because the public `/api/health` probe answers only "can this instance
reach its database". That is liveness, not readiness: an instance can answer 200
while the marketplace surface is unavailable, a drain has stalled, or the outbox
is dead-lettering. A 200 that hides a degraded application manufactures
confidence.

Three properties matter when reading it:

- **It is not a trust input.** It reads no readiness evidence, verifies no
  signature, and cannot grant or revoke authority. A green response means "this
  instance can reach its dependencies", never "the marketplace is approved to
  sell".
- **An unobservable dependency blocks readiness.** A condition that cannot be
  read is reported `unavailable` with its reason, never `up`, because an
  unreadable signal must not be able to manufacture a green response.
- **Business conditions do not change the HTTP status.** A firing alert, a
  dead-lettered notification or an unconfigured threshold is an operational
  condition, not an instance fault. Folding it into the status would make the
  probe flap and train operators to ignore it.

It is deliberately **not** wired into `.github/workflows/drain.yml`. Adding a
failing condition to a production operational workflow is an operator decision;
the endpoint is ready and the wiring is one step.

### Accepted-terms retrieval

`GET /api/orders/[id]/terms` returns the exact terms a buyer accepted for one
sealed marketplace order: the accepted tax-inclusive GBP snapshot, the license
version and text, per-line amounts and included files, and a stable SHA-256
evidence digest that contains no buyer identity, so it can be quoted in a
dispute. Authorization matches the order-detail route (buyer or administrator).
A legacy Studio order answers 404 rather than having terms fabricated for it.

The response also carries `disclosure.complete`, which is currently `false`: six
disclosures required by D01/D03/D07 are not yet captured. See
`docs/launch-decision-briefs.md`, M09.

### Real storage and restore qualification

`scripts/configure-s3.ts` and `scripts/s3-retention-policy.ts` prove the
configuration this repository _would_ apply is safe, and the unit tests cover
overwrite, delete-marker and noncurrent scenarios. They do not prove the real
bucket's versioning, lifecycle, Object Lock or IAM state, and no isolated
restore has reconstructed a representative order, edition, entitlement and the
exact referenced object bytes with matching hashes. Both need authorized bucket
access.

### Commerce notification delivery

The outbox mechanism is complete and tested; no approved template exists, so
nothing is delivered. See "Commerce notification outbox" above.

### Everything else

Runtime readiness authority (the null deployment input in
`src/lib/marketplace/readiness-deployment.ts`), suspend/reconcile/resume
operations, approved checkout disclosures, the enabled real-app commerce
journey, exact-candidate provider/restore evidence, and the separately approved
activation all remain open. The four `MARKETPLACE_BUILD_CAPABILITIES` values and
the `Order_marketplace_not_yet_enabled` constraint stay closed by design; no
migration removing that constraint has been authored.
