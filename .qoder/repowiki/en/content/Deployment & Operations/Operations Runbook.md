# Operations Runbook

<cite>
**Referenced Files in This Document**
- [operations-runbook.md](file://docs/operations-runbook.md)
- [README.md](file://README.md)
- [ci.yml](file://.github/workflows/ci.yml)
- [drain.yml](file://.github/workflows/drain.yml)
- [env-validation.ts](file://src/lib/env-validation.ts)
- [offline-credential-guard.mjs](file://scripts/offline-credential-guard.mjs)
- [stripe-digital-rehearsal-runner.mjs](file://scripts/stripe-digital-rehearsal-runner.mjs)
- [journal.mts](file://scripts/stripe-digital-rehearsal/journal.mts)
- [test-network-guard.mjs](file://scripts/test-network-guard.mjs)
</cite>

## Update Summary
**Changes Made**
- Enhanced formatting and structure of asset cleanup procedures in S3 bucket configuration section
- Improved readability of manual operator task instructions for sweeping orphaned assets
- Added clearer step-by-step breakdown of the orphaned asset sweep process
- Maintained all existing operational guidance while improving presentation clarity

## Table of Contents
1. [Introduction](#introduction)
2. [Project Structure](#project-structure)
3. [Core Components](#core-components)
4. [Architecture Overview](#architecture-overview)
5. [Detailed Component Analysis](#detailed-component-analysis)
6. [Dependency Analysis](#dependency-analysis)
7. [Performance Considerations](#performance-considerations)
8. [Troubleshooting Guide](#troubleshooting-guide)
9. [Conclusion](#conclusion)

## Introduction
This operations runbook documents the production topology, operational surfaces, and incident response procedures for Titchybook. The system runs a Next.js application on Vercel, PostgreSQL on Neon, object storage on S3, and GitHub Actions to drive queue drains. It covers health checks, alerting, payments and reconciliation, the AI book lifecycle, S3 configuration, database backups and restore, release verification, deployment steps, and incident handling.

Local Batch 7 work is approved; staging/provider acceptance, production writes, shipping-tariff activation, refunds, and a physical pilot require separate approval.

**Section sources**
- [operations-runbook.md:1-8](file://docs/operations-runbook.md#L1-L8)

## Project Structure
The repository organizes operational guidance under `docs`, CI workflows under `.github/workflows`, environment validation logic under `src/lib`, and user-facing documentation in `README.md`. The primary operational reference is `docs/operations-runbook.md`; it should be read before changing queues, payments, or deployments.

```mermaid
graph TB
A["docs/operations-runbook.md"] --> B[".github/workflows/drain.yml"]
A --> C[".github/workflows/ci.yml"]
A --> D["src/lib/env-validation.ts"]
E["README.md"] --> A
```

**Diagram sources**
- [operations-runbook.md:1-8](file://docs/operations-runbook.md#L1-L8)
- [ci.yml:46-47](file://.github/workflows/ci.yml#L46-L47)
- [drain.yml:56-56](file://.github/workflows/drain.yml#L56-L56)
- [env-validation.ts](file://src/lib/env-validation.ts)
- [README.md:12-20](file://README.md#L12-L20)

**Section sources**
- [operations-runbook.md:1-8](file://docs/operations-runbook.md#L1-L8)
- [README.md:12-20](file://README.md#L12-L20)

## Core Components
- Health and alerting endpoints and thresholds.
- Payments and reconciliation flows with Stripe.
- AI book lifecycle stages and bounds.
- S3 bucket configuration and retention rules.
- Database backup layers and restore drills.
- Release verification gate and deploy checklist.
- Incident response procedures.
- Offline qualification guards and network isolation.
- Stripe rehearsal harness with provider call journaling.

These components are defined and cross-referenced throughout the runbook and linked to CI, drain workflow, and environment validation behavior.

**Section sources**
- [operations-runbook.md:10-79](file://docs/operations-runbook.md#L10-L79)
- [operations-runbook.md:80-115](file://docs/operations-runbook.md#L80-L115)
- [operations-runbook.md:116-153](file://docs/operations-runbook.md#L116-L153)
- [operations-runbook.md:155-227](file://docs/operations-runbook.md#L155-L227)
- [operations-runbook.md:229-314](file://docs/operations-runbook.md#L229-L314)
- [operations-runbook.md:442-562](file://docs/operations-runbook.md#L442-L562)
- [operations-runbook.md:564-588](file://docs/operations-runbook.md#L564-L588)

## Architecture Overview
The operational surface spans HTTP endpoints, background queue drains, provider integrations (Stripe, OpenAI, email), and persistent stores (PostgreSQL, S3). Health and queue health endpoints provide external monitoring and automated workflow feedback.

```mermaid
graph TB
subgraph "External"
Uptime["Uptime Monitor"]
GHActions["GitHub Actions"]
Stripe["Stripe"]
OpenAI["OpenAI"]
Email["Email Provider"]
end
subgraph "Runtime"
NextApp["Next.js App (Vercel)"]
QueueHealth["Queue Health Endpoint"]
HealthEndpoint["Health Endpoint"]
EnvValidation["Environment Validation"]
OfflineGuard["Offline Credential Guard"]
NetworkGuard["Test Network Guard"]
RehearsalHarness["Stripe Rehearsal Harness"]
GuardedProcs["Guarded Test / Offline Tool Runners"]
end
subgraph "Persistence"
Postgres["PostgreSQL (Neon)"]
S3["S3 Bucket"]
Journal["Provider Call Journal"]
end
Uptime --> HealthEndpoint
GHActions --> QueueHealth
NextApp --> Postgres
NextApp --> S3
NextApp --> Stripe
NextApp --> OpenAI
NextApp --> Email
HealthEndpoint --> Postgres
QueueHealth --> Postgres
EnvValidation --> NextApp
OfflineGuard --> GuardedProcs
NetworkGuard --> GuardedProcs
RehearsalHarness --> Journal
```

**Diagram sources**
- [operations-runbook.md:10-29](file://docs/operations-runbook.md#L10-L29)
- [operations-runbook.md:32-79](file://docs/operations-runbook.md#L32-L79)
- [operations-runbook.md:80-115](file://docs/operations-runbook.md#L80-L115)
- [operations-runbook.md:116-153](file://docs/operations-runbook.md#L116-L153)
- [operations-runbook.md:155-227](file://docs/operations-runbook.md#L155-L227)
- [operations-runbook.md:487-512](file://docs/operations-runbook.md#L487-L512)
- [offline-credential-guard.mjs:1-78](file://scripts/offline-credential-guard.mjs#L1-L78)
- [test-network-guard.mjs:1-123](file://scripts/test-network-guard.mjs#L1-L123)
- [journal.mts:1-178](file://scripts/stripe-digital-rehearsal/journal.mts#L1-L178)

## Detailed Component Analysis

### Health and Alerting
- `/api/health` returns `200` when the database is up and `503` when down.
- `/api/queue/health` requires an `Authorization: Bearer $CRON_SECRET` token and returns `503` with reasons when unhealthy.
- Admin UIs (`/admin/queue`, `/admin/orders`) expose recent failures and reconciliation status.
- Thresholds default to 15 minutes without a drain and 30 minutes of runnable backlog; override via `QUEUE_STALE_DRAIN_MS` and `QUEUE_BACKLOG_ALERT_MS`.
- External uptime monitors should poll `/api/health` at a 1-minute interval.

```mermaid
flowchart TD
Start(["Monitor Poll"]) --> Health["GET /api/health"]
Health --> Healthy{"Response 200?"}
Healthy --> |Yes| Up["Database up"]
Healthy --> |No| Down["Database down"]
Down --> Alert["Alert on non-200"]
Up --> End(["OK"])
Alert --> End
```

**Diagram sources**
- [operations-runbook.md:10-29](file://docs/operations-runbook.md#L10-L29)

**Section sources**
- [operations-runbook.md:10-29](file://docs/operations-runbook.md#L10-L29)

### Payments and Reconciliation
- Checkout uses Stripe; webhook signatures are verified before canonical state reads.
- Payment attempts are durable and idempotent; ambiguous responses trigger retry/reconcile rather than replacement.
- Settlement and Vault creation share a transaction; failures roll back database settlement while preserving provider-side recoverability.
- Refunds and disputes require separate authorization and reconciliation.
- Admin endpoints allow reading retained evidence and performing explicit reconciliation actions.

```mermaid
sequenceDiagram
participant Client as "Client"
participant API as "API Routes"
participant Stripe as "Stripe"
participant DB as "PostgreSQL"
participant S3 as "S3"
Client->>API : "POST /api/stripe/webhook"
API->>API : "Verify signature"
API->>DB : "Persist minimized unique delivery"
API->>Stripe : "Read canonical state"
Stripe-->>API : "Checkout/payment/refund/dispute events"
API->>DB : "Reconcile order/history/Vault"
DB-->>API : "Settlement result"
API->>S3 : "Create Vault entry if settled"
API-->>Client : "Acknowledgement"
```

**Diagram sources**
- [operations-runbook.md:32-79](file://docs/operations-runbook.md#L32-L79)

**Section sources**
- [operations-runbook.md:32-79](file://docs/operations-runbook.md#L32-L79)

### AI Book Lifecycle
- One `AiBookJob` row progresses through `CONCEPT → CONTENT → COMPOSE → RENDER → QA`.
- Customer-visible phases are derived once per job; bounds include repair cycles, lifetime, and concurrent jobs per user.
- Ownership and approval are enforced inside every read endpoint.
- Downloads stream authorized print/reading attachments only for approved submissions.

```mermaid
stateDiagram-v2
[*] --> Concept
Concept --> Content : "generate"
Content --> Compose : "compose"
Compose --> Render : "render"
Render --> QA : "quality check"
QA --> Completed : "approved"
QA --> NeedsReview : "failed after budget"
NeedsReview --> Concept : "resubmit allowed within bounds"
Completed --> [*]
```

**Diagram sources**
- [operations-runbook.md:80-115](file://docs/operations-runbook.md#L80-L115)

**Section sources**
- [operations-runbook.md:80-115](file://docs/operations-runbook.md#L80-L115)

### S3 Bucket Configuration
- Direct browser uploads use presigned PUTs; CORS must be configured.
- Operator commands print and apply idempotent bucket configuration.
- Default encryption, versioning, lifecycle rules, and HTTPS-only policy are set.
- User assets are never expired; orphaned keys may require manual cleanup.

```mermaid
flowchart TD
Start(["Operator Command"]) --> Print["Print current config"]
Print --> Apply{"Apply changes?"}
Apply --> |Yes| Configure["Set CORS, encryption, versioning,<br/>lifecycle, HTTPS-only policy"]
Apply --> |No| End(["No change"])
Configure --> Verify["Verify bucket policy and CORS"]
Verify --> End
```

**Diagram sources**
- [operations-runbook.md:116-153](file://docs/operations-runbook.md#L116-L153)

**Section sources**
- [operations-runbook.md:116-153](file://docs/operations-runbook.md#L116-L153)

### Asset Cleanup Procedures
**Updated** Enhanced formatting and structure for improved readability of manual operator task instructions for sweeping orphaned assets.

The app uploads directly from the browser with presigned PUTs, so the bucket must have CORS. The following configurator commands are operator instructions, not authorization to change a bucket. Inspect the proposal first; apply only with separate approval and a bucket-administration identity (not the app's runtime key, which should stay object-scoped):

```bash
# Prints the full configuration without calling AWS.
npm run s3:configure

# Applies it (idempotent).
npm run s3:configure -- --apply
```

The script sets:

- all four public-access blocks on, ACLs disabled (`BucketOwnerEnforced`);
- SSE-S3 (`AES256`) default encryption and versioning;
- CORS for `CORS_ALLOWED_ORIGINS` (comma-separated origins, no paths) with `GET`, `PUT`, `HEAD` and exposed `ETag`;
- lifecycle: abort incomplete multipart uploads after 7 days, expire `backups/` after 35 days, expire noncurrent versions after 30 days;
- a bucket policy that denies every request made over plain HTTP.

User assets (`uploads/`, `assets/`, `renders/`, `previews/`) are deliberately never expired: `renders/` contains the published PDF and page previews that submissions and orders reference.

Upload finalization never deletes the staging source, and retries reuse the deterministic content-addressed canonical key, so a failed registration transaction leaves a reusable object rather than a broken retry. A canonical object whose registration never succeeded, or a staging object that was never finalized, is therefore retained indefinitely.

#### Manual Orphaned Asset Sweep Procedure

If orphaned assets become a concern, follow this structured manual operator task:

**Phase 1: Preparation**
1. Pause upload finalization and publication
2. Drain all in-flight asset registration requests
3. Keep finalization paused for the entire sweep duration

**Phase 2: Inventory and Identification**
1. Inventory `assets/<userId>/canonical/` keys with no matching `Asset.s3Key` row
2. Identify staging keys past the upload retry window
3. Revalidate each candidate immediately before deletion

**Phase 3: Execution**
1. Delete identified orphaned keys one at a time
2. Log each deletion with timestamp and justification
3. Never sweep while registration is active

**Critical Safety Rules:**
- This is a manual operator task, not an automatic lifecycle rule
- Always revalidate candidates immediately before deletion
- Maintain pause on finalization throughout the entire sweep
- Document all deletions for audit trail purposes

```mermaid
flowchart TD
Start(["Orphaned Asset Concern"]) --> Phase1["Phase 1: Preparation<br/>Pause finalization & drain requests"]
Phase1 --> Phase2["Phase 2: Inventory<br/>Identify orphaned keys"]
Phase2 --> Phase3["Phase 3: Execution<br/>Delete with validation"]
Phase3 --> Validate["Validate before deletion"]
Validate --> Delete["Delete orphaned key"]
Delete --> Log["Log deletion"]
Log --> Complete(["Sweep complete"])
```

**Diagram sources**
- [operations-runbook.md:157-167](file://docs/operations-runbook.md#L157-L167)

**Section sources**
- [operations-runbook.md:127-167](file://docs/operations-runbook.md#L127-L167)

### Database Backups and Restore
- Two independent layers: Neon point-in-time restore and nightly logical dump.
- Local disposable rehearsal validates matching clients, schema/catalog, financial guards, and scratch cleanup.
- Real recovery requires isolated targets, preservation comparisons, and post-restore reconciliation of external facts.

```mermaid
flowchart TD
Start(["Incident Detected"]) --> Backup["Retain fresh pre-incident backup"]
Backup --> Isolate["Create isolated PITR branch or empty target"]
Isolate --> Quiesce["Quiesce approved consumers/writes"]
Quiesce --> Verify["Verify schemas, IDs, artifacts, quotes, orders, Vault consent"]
Verify --> Reconcile["Reconcile Stripe and physical fulfillment"]
Reconcile --> CutOver["Approve cutover"]
CutOver --> End(["Operational"])
```

**Diagram sources**
- [operations-runbook.md:155-227](file://docs/operations-runbook.md#L155-L227)

**Section sources**
- [operations-runbook.md:155-227](file://docs/operations-runbook.md#L155-L227)

### Release Verification
- CI gate includes dependency audit, migration, lint, typecheck, unit, integration, build, and browser tests.
- Local reproduction requires an isolated test database and explicit `TEST_DATABASE_URL`.
- Build must include middleware proxy; browser suites capture real PDF bytes/checksums and screenshots.
- Schema audit validates migrations and Prisma-managed diff without deploying.

```mermaid
flowchart TD
Start(["Pre-release"]) --> Audit["Audit dependencies"]
Audit --> Migrate["Migrate test database"]
Migrate --> Lint["Lint and typecheck"]
Lint --> Unit["Run unit tests"]
Unit --> Integration["Run integration tests"]
Integration --> Build["Build production artifact"]
Build --> Browser["Run browser tests"]
Browser --> Restore["Run restore drill"]
Restore --> Schema["Schema audit"]
Schema --> Gate(["Gate decision"])
```

**Diagram sources**
- [operations-runbook.md:229-314](file://docs/operations-runbook.md#L229-L314)
- [ci.yml:46-47](file://.github/workflows/ci.yml#L46-L47)

**Section sources**
- [operations-runbook.md:229-314](file://docs/operations-runbook.md#L229-L314)
- [ci.yml:46-47](file://.github/workflows/ci.yml#L46-L47)

### Deploy Checklist
- Confirm CI green on exact commit; inspect pending migrations against production.
- Capture restore point before destructive migrations; verify backup freshness.
- Validate all environment variables and secrets; ensure queue timing invariants.
- Apply migrations explicitly; verify AI template inventory and payment subscriptions.
- Verify health endpoints, queue heartbeat, admin surfaces, and uptime monitor.

```mermaid
flowchart TD
Start(["Deployment"]) --> PreCheck["Confirm CI green and migration set"]
PreCheck --> RestorePoint["Capture restore point"]
RestorePoint --> Env["Validate env vars and secrets"]
Env --> Migrate["Apply migrations"]
Migrate --> Inventory["Verify AI template inventory"]
Inventory --> Payments["Verify payment subscriptions and secret"]
Payments --> Verify["Verify health and queue heartbeat"]
Verify --> Admin["Check admin surfaces"]
Admin --> Monitor["Configure uptime monitor"]
Monitor --> End(["Deployed"])
```

**Diagram sources**
- [operations-runbook.md:442-562](file://docs/operations-runbook.md#L442-L562)
- [env-validation.ts](file://src/lib/env-validation.ts)

**Section sources**
- [operations-runbook.md:442-562](file://docs/operations-runbook.md#L442-L562)
- [env-validation.ts](file://src/lib/env-validation.ts)

### Incident Checklist
- App 5xx or health 503: check Neon status and connection limits, then function logs.
- Queue unhealthy: read reasons from queue health; inspect drain runs and failed jobs.
- Failed job: reproduce with stored error message and stage; AI jobs resume from last completed stage.
- Payment review/banner: inspect retained outcomes and canonical history; reconcile before fulfillment.
- Accidental deletion/bad migration: retain evidence and backup; approve isolated PITR/restore and cutover; reconcile external facts afterward.

```mermaid
flowchart TD
Start(["Incident Reported"]) --> Classify{"Classify issue"}
Classify --> |App down| Health["Check /api/health and Neon"]
Classify --> |Queue unhealthy| Queue["Read /api/queue/health reasons"]
Classify --> |Payment review| Payment["Inspect retained events and history"]
Classify --> |Data loss| Data["Retain backup and isolate target"]
Health --> Resolve["Resolve root cause"]
Queue --> Resolve
Payment --> Resolve
Data --> Resolve
Resolve --> Reconcile["Reconcile providers and fulfillment"]
Reconcile --> Recover["Restore and cutover if needed"]
Recover --> End(["Stable"])
```

**Diagram sources**
- [operations-runbook.md:564-588](file://docs/operations-runbook.md#L564-L588)

**Section sources**
- [operations-runbook.md:564-588](file://docs/operations-runbook.md#L564-L588)

### Offline Credential Guards
- Hardened offline credential guards prevent access to sensitive files during offline qualification tools execution.
- Guards fail closed on malformed environments instead of defaulting to permissive behavior.
- Protected paths include `.env` files, AWS/SSH directories, SSH keys, and credential files.
- A pre-existing symlink or junction whose final name looks innocent is still blocked when its resolved target is protected: the guard resolves the target through the untouched `realpathSync` before allowing the operation (hard links remain indistinguishable from their siblings).
- All filesystem APIs are wrapped: synchronous, callback-based, and promise-based operations.
- Copy operations (`copyFile`, `cp`, `link`, `symlink`, `rename`) are covered for both sync and async variants.

```mermaid
flowchart TD
Start(["Offline Tool Spawn"]) --> GuardInstall["Install Credential Guard"]
GuardInstall --> PathCheck{"Literal or resolved path protected?"}
PathCheck --> |Yes| Block["Throw ENOENT error"]
PathCheck --> |No| Allow["Allow operation"]
Block --> SyncOps["Sync/CB/Promise APIs blocked"]
Allow --> Continue["Continue normal operation"]
```

**Diagram sources**
- [offline-credential-guard.mjs:1-78](file://scripts/offline-credential-guard.mjs#L1-L78)

**Section sources**
- [offline-credential-guard.mjs:1-78](file://scripts/offline-credential-guard.mjs#L1-L78)

### Stripe Rehearsal Harness
- Stripe rehearsal harnesses now journal provider calls to prevent double-dispatch on retried steps.
- The pre-call state is durable: the harness persists the incremented call budget with `pending=true` before dispatching, and a failure or crash mid-call leaves `pending=true` plus `PROVIDER_REQUEST_UNCONFIRMED`, so the grant refuses to resume (`UNCONFIRMED_REQUEST`) until the provider outcome is reconciled; an idempotency key stays bound to its grant once recorded.
- Serial grant management ensures atomic state transitions and prevents concurrent modifications.
- Provider call journaling tracks request/response pairs with cryptographic hashes for integrity.
- Grant lifecycle enforces strict state machine: PREPARED → ARMED → BOUND → STOPPED.
- Journal files use owner-only ACLs and atomic rename operations for durability.

```mermaid
sequenceDiagram
participant Harness as "Rehearsal Harness"
participant Journal as "Grant Journal"
participant Provider as "Stripe Provider"
Harness->>Journal : "Load grant state"
Journal->>Journal : "Validate transition"
Harness->>Journal : "Persist pending call (budget + idempotency key)"
Harness->>Provider : "Make provider call"
Provider-->>Harness : "Return response"
Harness->>Journal : "Save updated state"
Note over Journal : "Atomic rename + ACL protection"
```

**Diagram sources**
- [journal.mts:74-94](file://scripts/stripe-digital-rehearsal/journal.mts#L74-L94)
- [journal.mts:135-178](file://scripts/stripe-digital-rehearsal/journal.mts#L135-L178)

**Section sources**
- [journal.mts:1-178](file://scripts/stripe-digital-rehearsal/journal.mts#L1-L178)

### Network Guards
- Test-only preload blocks Node provider egress before DNS/socket creation.
- Network guards normalize loopback hostnames to lowercase before DNS validation.
- Supported loopback addresses include `localhost`, `127.0.0.1`, `::1`, and `[::1]`.
- DNS lookups are guarded to prevent resolution to external addresses.
- Socket connections, TLS connections, HTTP/HTTPS requests, and fetch are all monitored.
- Guarded test runners cannot issue a real Stripe request: the rehearsal runner injects both preloads and clears `STRIPE_SECRET_KEY`, its transport is a synthetic broker with no live provider delegate, and unit/integration suites mock the SDK.
- `offlineTestEnvironment()` applies both preloads to every test child process; the sandbox discovery, acceptance, and unpaid tools skip the network guard only in operator-approved `--execute`/`--recover` modes, which are the only live Stripe test-mode processes.

```mermaid
flowchart TD
Start(["Network Operation"]) --> Normalize["Normalize hostname to lowercase"]
Normalize --> Check{"Host is loopback?"}
Check --> |No| Block["Block external network"]
Check --> |Yes| DNSLookup["Perform DNS lookup"]
DNSLookup --> Validate{"Resolved address is loopback?"}
Validate --> |No| Block
Validate --> |Yes| Allow["Allow connection"]
```

**Diagram sources**
- [test-network-guard.mjs:11-75](file://scripts/test-network-guard.mjs#L11-L75)

**Section sources**
- [test-network-guard.mjs:1-123](file://scripts/test-network-guard.mjs#L1-L123)

### Test Suite Layout Updates
- Test suites updated for new layout where streamed server content is parked in hidden sibling of `<main>`.
- Browser tests now account for this structural change in DOM traversal and content validation.
- Streamed content location affects how test assertions locate and validate rendered output.

**Section sources**
- [marketplace.spec.ts:66](file://tests/browser/marketplace.spec.ts#L66)

## Dependency Analysis
Operational dependencies include:
- CI workflow executes schema audit and build steps that validate readiness.
- Drain workflow calls queue health after each drain and triggers notifications on failure.
- Environment validation enforces required variables and refuses invalid production worker configurations.
- Offline credential guards are injected via NODE_OPTIONS for installed tool bootstrap.
- Network guards provide additional isolation for test execution environments.

```mermaid
graph LR
CI[".github/workflows/ci.yml"] --> Schema["Schema Audit"]
CI --> Build["Production Build"]
Drain[".github/workflows/drain.yml"] --> Health["Queue Health Check"]
Env["src/lib/env-validation.ts"] --> Runtime["Runtime Boot Guards"]
Runner["stripe-digital-rehearsal-runner.mjs"] --> OfflineGuard["offline-credential-guard.mjs"]
Runner --> NetworkGuard["test-network-guard.mjs"]
```

**Diagram sources**
- [ci.yml:46-47](file://.github/workflows/ci.yml#L46-L47)
- [drain.yml:56-56](file://.github/workflows/drain.yml#L56-L56)
- [env-validation.ts](file://src/lib/env-validation.ts)
- [stripe-digital-rehearsal-runner.mjs:19](file://scripts/stripe-digital-rehearsal-runner.mjs#L19)

**Section sources**
- [ci.yml:46-47](file://.github/workflows/ci.yml#L46-L47)
- [drain.yml:56-56](file://.github/workflows/drain.yml#L56-L56)
- [env-validation.ts](file://src/lib/env-validation.ts)
- [stripe-digital-rehearsal-runner.mjs:1-30](file://scripts/stripe-digital-rehearsal-runner.mjs#L1-L30)

## Performance Considerations
- Queue drain thresholds and backlog alerts should be tuned conservatively; defaults protect against stale drains and long-running backlogs.
- Environment variable validation prevents booting workers with invalid production configuration, reducing runtime instability.
- S3 lifecycle rules balance retention of published artifacts with timely expiration of temporary objects.
- Database restore drills exercise matching clients and schema/catalog integrity to avoid performance regressions during recovery.
- Offline credential guards add minimal overhead but provide critical security boundaries for qualification tools.
- Network guards introduce DNS lookup overhead but prevent accidental external network access in test environments.

[No sources needed since this section provides general guidance]

## Troubleshooting Guide
- Use `/api/health` to distinguish database reachability from application errors.
- Read `reasons[]` from `/api/queue/health` to diagnose drain stalls, due backlogs, or last-run errors.
- Inspect admin queue and order surfaces for recent failures and reconciliation banners.
- For payment issues, rely on retained events and canonical Stripe state; reconcile before fulfillment or refund.
- For data incidents, preserve backups, isolate targets, and reconcile external facts after restore.
- For offline qualification failures, check for ENOENT errors indicating credential file access attempts.
- For network-related test failures, verify that hostnames are properly normalized and resolve to loopback addresses.
- For Stripe rehearsal issues, examine grant journal state and provider call logs for double-dispatch prevention.
- For orphaned asset concerns, follow the structured manual sweep procedure with proper preparation and validation phases.

**Section sources**
- [operations-runbook.md:10-29](file://docs/operations-runbook.md#L10-L29)
- [operations-runbook.md:32-79](file://docs/operations-runbook.md#L32-L79)
- [operations-runbook.md:564-588](file://docs/operations-runbook.md#L564-L588)
- [offline-credential-guard.mjs:18-22](file://scripts/offline-credential-guard.mjs#L18-L22)
- [test-network-guard.mjs:12-18](file://scripts/test-network-guard.mjs#L12-L18)

## Conclusion
This runbook consolidates the operational surfaces, verification gates, and incident procedures for Titchybook. Follow the documented health checks, payment reconciliation, AI lifecycle bounds, S3 configuration, backup/restore drills, release verification, and deploy checklist. Treat local passes as necessary but not sufficient for production approval; secure separate approvals for provider acceptance, tariffs, refunds, and physical pilots.

New offline qualification guards provide hardened credential protection, Stripe rehearsal harnesses prevent double-dispatch through provider call journaling, and network guards ensure proper loopback hostname normalization. These enhancements strengthen the security posture and reliability of testing and qualification workflows.

The enhanced asset cleanup procedures now provide clearer step-by-step guidance for manual operator tasks, making orphaned asset sweeps more readable and safer to execute with proper preparation, validation, and safety protocols.

[No sources needed since this section summarizes without analyzing specific files]