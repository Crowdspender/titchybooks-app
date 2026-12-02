# Payment Reconciliation System

<cite>
**Referenced Files in This Document**
- [README.md](file://README.md)
- [PAYMENT_AND_PRINTING_AUDIT.md](file://docs/phase-0/PAYMENT_AND_PRINTING_AUDIT.md)
- [DATABASE_SCHEMA_AUDIT.md](file://docs/phase-0/DATABASE_SCHEMA_AUDIT.md)
- [migration.sql](file://prisma/migrations/20261120120000_payment_reconciliation/migration.sql)
- [schema.prisma](file://prisma/schema.prisma)
</cite>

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
This document describes the payment reconciliation system for Titchybook, a Next.js application that designs, generates, and sells short printed books. The system centers on durable payment issuance, provider event recording, amount/currency reconciliation, immutable financial evidence, and operator review controls. It extends existing order, pricing, Stripe Checkout, and vault behavior rather than replacing them.

The repository’s Phase 0 audit documents established the baseline: signed webhooks, session-based checkout, pending orders, and incomplete refund/dispute accounting. Subsequent migrations added immutable accepted quotes, atomic settlement boundaries, and durable payment attempt/event tables with database-enforced constraints and triggers.

**Section sources**
- [README.md:1-21](file://README.md#L1-L21)
- [PAYMENT_AND_PRINTING_AUDIT.md:1-11](file://docs/phase-0/PAYMENT_AND_PRINTING_AUDIT.md#L1-L11)

## Project Structure
The payment reconciliation system spans several layers:

- Database schema and migrations define canonical state, history, and integrity rules.
- Application models represent orders, items, settlements, attempts, events, and related commerce entities.
- Operational documentation records the intended workflow, failure boundaries, and verification requirements.

```mermaid
graph TB
App["Next.js App<br/>Orders, Marketplace, Webhook Routes"] --> DB["PostgreSQL<br/>Prisma Schema"]
App --> Stripe["Stripe Provider<br/>Checkout Sessions & Events"]
DB --> Migrations["Migration History<br/>Payment Reconciliation Migration"]
Docs["Phase 0 Audit Documentation"] --> App
Docs --> DB
```

**Diagram sources**
- [schema.prisma:374-466](file://prisma/schema.prisma#L374-L466)
- [schema.prisma:179-156](file://prisma/schema.prisma#L179-L156)
- [migration.sql:1-106](file://prisma/migrations/20261120120000_payment_reconciliation/migration.sql#L1-L106)
- [PAYMENT_AND_PRINTING_AUDIT.md:167-195](file://docs/phase-0/PAYMENT_AND_PRINTING_AUDIT.md#L167-L195)

**Section sources**
- [schema.prisma:374-466](file://prisma/schema.prisma#L374-L466)
- [schema.prisma:179-156](file://prisma/schema.prisma#L179-L156)
- [migration.sql:1-106](file://prisma/migrations/20261120120000_payment_reconciliation/migration.sql#L1-L106)
- [PAYMENT_AND_PRINTING_AUDIT.md:167-195](file://docs/phase-0/PAYMENT_AND_PRINTING_AUDIT.md#L167-L195)

## Core Components
The reconciliation system is built around five core components:

1. **Order payment projection**
   - `paymentState`, `paymentSummary`, `paymentHold`, and `paymentRevision` provide an authoritative view of payment status separate from fulfillment.
   - Legacy orders may have null projection fields; unknown facts are not inferred.

2. **Immutable accepted quote**
   - `quoteSnapshot`, `expectedMinorAmount`, `fxRate`, and `quoteAcceptedAt` pin the accepted offer at creation or acceptance time.
   - A database trigger protects these fields from rewrite after issuance.

3. **Durable payment attempt**
   - `PaymentAttempt` records each issued request before it reaches the provider.
   - Fields include idempotency keys, expected amounts, currency, provider identifiers, session/intent references, and immutable issuance facts.

4. **Durable payment event**
   - `PaymentEvent` stores signed provider deliveries and operator reconciliation outcomes.
   - It minimizes sensitive data and preserves digests and processing outcomes.

5. **Database integrity controls**
   - Enums constrain allowed states.
   - Constraints validate charge ranges, currencies, sequences, and event sources.
   - Triggers protect issued attempts and block unauthorized fulfillment transitions when payment review is required.

**Section sources**
- [schema.prisma:125-156](file://prisma/schema.prisma#L125-L156)
- [schema.prisma:374-466](file://prisma/schema.prisma#L374-L466)
- [schema.prisma:468-508](file://prisma/schema.prisma#L468-L508)
- [schema.prisma:510-528](file://prisma/schema.prisma#L510-L528)
- [migration.sql:1-106](file://prisma/migrations/20261120120000_payment_reconciliation/migration.sql#L1-L106)

## Architecture Overview
The reconciliation architecture separates three concerns:

- **Issuance:** Create a frozen, idempotent payment attempt with expected terms before contacting the provider.
- **Observation:** Record provider events immutably and reconcile them against attempts and orders.
- **Settlement:** Apply exactly-once semantics under row locks, compare provider totals to pinned expectations, and update the canonical payment projection.

```mermaid
sequenceDiagram
participant Client as "Client"
participant OrdersAPI as "Orders API"
participant Reconciler as "Reconciliation Service"
participant Provider as "Stripe Provider"
participant DB as "PostgreSQL"
Client->>OrdersAPI : "Request payment for order"
OrdersAPI->>Reconciler : "Prepare payment attempt"
Reconciler->>DB : "Lock order and validate quote"
DB-->>Reconciler : "Frozen expected amount and currency"
Reconciler->>Provider : "Create checkout session / intent"
Provider-->>Reconciler : "Session or intent reference"
Reconciler->>DB : "Persist immutable PaymentAttempt"
Note over Reconciler,DB : "Idempotency key prevents duplicate charges"
Provider->>OrdersAPI : "Signed webhook event"
OrdersAPI->>Reconciler : "Process signed event"
Reconciler->>DB : "Persist PaymentEvent"
Reconciler->>DB : "Reconcile amount/currency vs expected"
DB-->>Reconciler : "Match or mismatch result"
Reconciler->>DB : "Update Order.paymentState and summary"
Reconciler-->>Client : "Updated order payment status"
```

**Diagram sources**
- [PAYMENT_AND_PRINTING_AUDIT.md:167-195](file://docs/phase-0/PAYMENT_AND_PRINTING_AUDIT.md#L167-L195)
- [schema.prisma:374-466](file://prisma/schema.prisma#L374-L466)
- [schema.prisma:468-508](file://prisma/schema.prisma#L468-L508)
- [schema.prisma:510-528](file://prisma/schema.prisma#L510-L528)
- [migration.sql:74-103](file://prisma/migrations/20261120120000_payment_reconciliation/migration.sql#L74-L103)

## Detailed Component Analysis

### Order Payment Projection and Hold Controls
The order model carries both legacy financial columns and a modern payment projection. The projection captures current payment state, a JSON summary, a hold flag, and a revision counter. The hold flag is used to require operator review before unstarted fulfillment proceeds.

Key behaviors:
- `paymentState` represents canonical payment status such as unpaid, processing, paid, manual paid, partially refunded, refunded, disputed, dispute lost, review, or failed.
- `paymentHold` blocks transitions into production, shipped, or delivered unless authorized separately.
- `paymentRevision` increments with projection updates to support optimistic concurrency and auditability.
- Legacy orders preserve null projection fields instead of inferring historical payment facts.

```mermaid
flowchart TD
Start(["Order Update"]) --> CheckHold["Check paymentHold and target status"]
CheckHold --> Allowed{"Transition allowed?"}
Allowed --> |Yes| Commit["Commit order update"]
Allowed --> |No| Block["Reject transition<br/>Require payment review"]
Commit --> End(["Done"])
Block --> End
```

**Diagram sources**
- [schema.prisma:418-433](file://prisma/schema.prisma#L418-L433)
- [migration.sql:91-103](file://prisma/migrations/20261120120000_payment_reconciliation/migration.sql#L91-L103)

**Section sources**
- [schema.prisma:418-433](file://prisma/schema.prisma#L418-L433)
- [migration.sql:91-103](file://prisma/migrations/20261120120000_payment_reconciliation/migration.sql#L91-L103)

### Immutable Accepted Quote
The order pins the accepted commercial offer so that later configuration changes cannot retroactively alter historical sales. Pinned fields include:
- `quoteSnapshot`: immutable JSON snapshot of the accepted quote.
- `expectedMinorAmount`: integer provider charge units.
- `fxRate`: numeric exchange rate metadata.
- `quoteAcceptedAt`: timestamp when the quote was accepted.
- `requestKey` and `requestDigest`: idempotency inputs per user.

A database trigger rejects rewrites of issued quote fields, ensuring financial reproducibility.

```mermaid
classDiagram
class Order {
+string id
+string userId
+string submissionId
+int quantity
+string zone
+int weightGrams
+int shippingBand
+boolean vaultAddOn
+int vaultFeeHuf
+int unitPriceHuf
+int printCostHuf
+int handlingCostHuf
+int shippingCostHuf
+int discountHuf
+int totalHuf
+string currency
+OrderStatus status
+int pricingConfigVersion
+string stripeSessionId
+DateTime paidAt
+Json quoteSnapshot
+int expectedMinorAmount
+Decimal fxRate
+DateTime quoteAcceptedAt
+string requestKey
+string requestDigest
+Json manualSettlement
+OrderPaymentState paymentState
+Json paymentSummary
+boolean paymentHold
+int paymentRevision
}
```

**Diagram sources**
- [schema.prisma:374-466](file://prisma/schema.prisma#L374-L466)

**Section sources**
- [schema.prisma:374-466](file://prisma/schema.prisma#L374-L466)
- [PAYMENT_AND_PRINTING_AUDIT.md:155-165](file://docs/phase-0/PAYMENT_AND_PRINTING_AUDIT.md#L155-L165)

### Durable Payment Attempt
`PaymentAttempt` is the authoritative record of a provider request. It is created before calling the provider and protected by uniqueness and immutability rules.

Important fields and constraints:
- `orderId`: links the attempt to the order.
- `sequence`: positive sequence number per order.
- `idempotencyKey`: unique across all attempts.
- `expectedMinorAmount` and `currency`: validated against supported currencies and HUF minor-unit rules.
- `sessionId` and `paymentIntentId`: unique provider references where present.
- `providerRequest`: frozen request payload.
- `status`: lifecycle state such as prepared, ambiguous, open, processing, succeeded, failed, expired, or review.

A database function prevents modification of issued financial terms and published provider identities.

```mermaid
classDiagram
class PaymentAttempt {
+string id
+string orderId
+int sequence
+string idempotencyKey
+int expectedMinorAmount
+string currency
+boolean livemode
+string providerAccountId
+Json providerRequest
+PaymentAttemptStatus status
+string sessionId
+string paymentIntentId
+DateTime requestStartedAt
+Json providerSnapshot
+string failureCode
+DateTime createdAt
+DateTime updatedAt
}
class Order {
+string id
}
Order "1" --> "many" PaymentAttempt : "attempts"
```

**Diagram sources**
- [schema.prisma:179-156](file://prisma/schema.prisma#L179-L156)
- [migration.sql:15-44](file://prisma/migrations/20261120120000_payment_reconciliation/migration.sql#L15-L44)
- [migration.sql:74-89](file://prisma/migrations/20261120120000_payment_reconciliation/migration.sql#L74-L89)

**Section sources**
- [schema.prisma:179-156](file://prisma/schema.prisma#L179-L156)
- [migration.sql:15-44](file://prisma/migrations/20261120120000_payment_reconciliation/migration.sql#L15-L44)
- [migration.sql:74-89](file://prisma/migrations/20261120120000_payment_reconciliation/migration.sql#L74-L89)

### Durable Payment Event
`PaymentEvent` records provider deliveries and operator reconciliation actions without storing sensitive customer details.

Key properties:
- `providerEventId`: unique provider event identifier.
- `source`: restricted to signed webhook, admin reconciliation, or admin review.
- `type` and `data`: minimal event classification and JSON payload.
- `dataDigest`: integrity check for stored event data.
- `status`: received, processed, review, unmatched, ignored, or failed.
- `outcome`: optional reconciliation outcome.

Orphaned events are retained rather than discarded, supporting forensic analysis.

```mermaid
classDiagram
class PaymentEvent {
+string id
+string providerEventId
+string source
+string type
+string orderId
+string attemptId
+string providerAccountId
+boolean livemode
+string objectId
+DateTime providerCreatedAt
+Json data
+string dataDigest
+PaymentEventStatus status
+string outcome
+DateTime processedAt
+DateTime createdAt
+DateTime updatedAt
}
class Order {
+string id
}
class PaymentAttempt {
+string id
}
Order "0..1" --> "many" PaymentEvent : "events"
PaymentAttempt "0..1" --> "many" PaymentEvent : "attempt_events"
```

**Diagram sources**
- [schema.prisma:179-156](file://prisma/schema.prisma#L179-L156)
- [migration.sql:46-72](file://prisma/migrations/20261120120000_payment_reconciliation/migration.sql#L46-L72)

**Section sources**
- [schema.prisma:179-156](file://prisma/schema.prisma#L179-L156)
- [migration.sql:46-72](file://prisma/migrations/20261120120000_payment_reconciliation/migration.sql#L46-L72)

### Settlement and Reconciliation Flow
Settlement reconciles provider-provided totals with the pinned expected amount and currency. It uses row-level locking and compare-and-set semantics to avoid duplicate goods, royalties, or entitlement effects.

```mermaid
flowchart TD
Start(["Receive provider event"]) --> ValidateSignature["Validate signature and event digest"]
ValidateSignature --> PersistEvent["Persist PaymentEvent"]
PersistEvent --> MatchEvent["Match event to Order and PaymentAttempt"]
MatchEvent --> AmountCheck{"Amount and currency match expected?"}
AmountCheck --> |Yes| Settle["Apply settlement under row lock"]
AmountCheck --> |No| FlagMismatch["Flag mismatch and set review state"]
Settle --> UpdateProjection["Update Order.paymentState and summary"]
FlagMismatch --> AlertReview["Alert operator review"]
UpdateProjection --> End(["Settlement complete"])
AlertReview --> End
```

**Diagram sources**
- [PAYMENT_AND_PRINTING_AUDIT.md:155-165](file://docs/phase-0/PAYMENT_AND_PRINTING_AUDIT.md#L155-L165)
- [PAYMENT_AND_PRINTING_AUDIT.md:186-195](file://docs/phase-0/PAYMENT_AND_PRINTING_AUDIT.md#L186-L195)
- [schema.prisma:374-466](file://prisma/schema.prisma#L374-L466)
- [schema.prisma:468-508](file://prisma/schema.prisma#L468-L508)
- [schema.prisma:510-528](file://prisma/schema.prisma#L510-L528)

**Section sources**
- [PAYMENT_AND_PRINTING_AUDIT.md:155-165](file://docs/phase-0/PAYMENT_AND_PRINTING_AUDIT.md#L155-L165)
- [PAYMENT_AND_PRINTING_AUDIT.md:186-195](file://docs/phase-0/PAYMENT_AND_PRINTING_AUDIT.md#L186-L195)
- [schema.prisma:374-466](file://prisma/schema.prisma#L374-L466)
- [schema.prisma:468-508](file://prisma/schema.prisma#L468-L508)
- [schema.prisma:510-528](file://prisma/schema.prisma#L510-L528)

### Data Model Relationships
The reconciliation layer connects orders, items, settlements, attempts, and events while preserving legacy compatibility.

```mermaid
erDiagram
ORDER {
text id PK
string userId
string submissionId
int quantity
string zone
int weightGrams
int shippingBand
boolean vaultAddOn
int vaultFeeHuf
int unitPriceHuf
int printCostHuf
int handlingCostHuf
int shippingCostHuf
int discountHuf
int totalHuf
string currency
enum status
int pricingConfigVersion
string stripeSessionId
datetime paidAt
json quoteSnapshot
int expectedMinorAmount
decimal fxRate
datetime quoteAcceptedAt
string requestKey
string requestDigest
json manualSettlement
enum paymentState
json paymentSummary
boolean paymentHold
int paymentRevision
}
PAYMENT_ATTEMPT {
text id PK
text orderId FK
int sequence
text idempotencyKey UK
int expectedMinorAmount
text currency
boolean livemode
text providerAccountId
json providerRequest
enum status
text sessionId UK
text paymentIntentId UK
datetime requestStartedAt
json providerSnapshot
text failureCode
datetime createdAt
datetime updatedAt
}
PAYMENT_EVENT {
text id PK
text providerEventId UK
text source
text type
text orderId FK
text attemptId FK
text providerAccountId
boolean livemode
text objectId
datetime providerCreatedAt
json data
text dataDigest
enum status
text outcome
datetime processedAt
datetime createdAt
datetime updatedAt
}
ORDER ||--o{ PAYMENT_ATTEMPT : "attempts"
ORDER ||--o{ PAYMENT_EVENT : "events"
PAYMENT_ATTEMPT ||--o{ PAYMENT_EVENT : "attempt_events"
```

**Diagram sources**
- [schema.prisma:374-466](file://prisma/schema.prisma#L374-L466)
- [schema.prisma:468-508](file://prisma/schema.prisma#L468-L508)
- [schema.prisma:510-528](file://prisma/schema.prisma#L510-L528)
- [migration.sql:15-72](file://prisma/migrations/20261120120000_payment_reconciliation/migration.sql#L15-L72)

**Section sources**
- [schema.prisma:374-466](file://prisma/schema.prisma#L374-L466)
- [schema.prisma:468-508](file://prisma/schema.prisma#L468-L508)
- [schema.prisma:510-528](file://prisma/schema.prisma#L510-L528)
- [migration.sql:15-72](file://prisma/migrations/20261120120000_payment_reconciliation/migration.sql#L15-L72)

## Dependency Analysis
The reconciliation system depends on:

- **PostgreSQL enums and constraints** to reject invalid states and amounts.
- **Database triggers** to protect issued attempts and enforce payment-review holds.
- **Application code** to create immutable attempts, persist signed events, reconcile provider totals, and update the canonical payment projection.
- **Stripe provider** for checkout sessions, payment intents, and signed webhook events.
- **Audit documentation** to guide verification, risk assessment, and operational procedures.

```mermaid
graph LR
PrismaSchema["Prisma Schema"] --> PostgreSQL["PostgreSQL Constraints & Triggers"]
AppRoutes["App Routes"] --> ReconciliationLogic["Reconciliation Logic"]
ReconciliationLogic --> PostgreSQL
ReconciliationLogic --> Stripe["Stripe Provider"]
AuditDocs["Phase 0 Audit Docs"] --> AppRoutes
AuditDocs --> PrismaSchema
```

**Diagram sources**
- [schema.prisma:125-156](file://prisma/schema.prisma#L125-L156)
- [schema.prisma:374-466](file://prisma/schema.prisma#L374-L466)
- [migration.sql:74-103](file://prisma/migrations/20261120120000_payment_reconciliation/migration.sql#L74-L103)
- [PAYMENT_AND_PRINTING_AUDIT.md:167-195](file://docs/phase-0/PAYMENT_AND_PRINTING_AUDIT.md#L167-L195)

**Section sources**
- [schema.prisma:125-156](file://prisma/schema.prisma#L125-L156)
- [schema.prisma:374-466](file://prisma/schema.prisma#L374-L466)
- [migration.sql:74-103](file://prisma/migrations/20261120120000_payment_reconciliation/migration.sql#L74-L103)
- [PAYMENT_AND_PRINTING_AUDIT.md:167-195](file://docs/phase-0/PAYMENT_AND_PRINTING_AUDIT.md#L167-L195)

## Performance Considerations
- Use composite indexes on `(orderId, status)` and `(orderId, createdAt)` for efficient reconciliation queries.
- Avoid scanning large event histories without pagination; rely on purpose-built indexes.
- Keep provider calls outside long-running transactions where possible; only hold locks for validation and committed settlement steps.
- Preserve immutable rows; do not batch-delete attempts or events because they are part of financial evidence.
- Monitor reconciliation mismatches and review queues to prevent backlog growth.

[No sources needed since this section provides general guidance]

## Troubleshooting Guide
Common reconciliation issues and their indicators:

- **Amount or currency mismatch**
  - Indicator: `PaymentEvent.status` shows unmatched or review; `Order.paymentState` may move to review.
  - Action: Compare provider totals with `Order.expectedMinorAmount` and `Order.currency`; investigate quote drift or FX changes.

- **Ambiguous provider call**
  - Indicator: `PaymentAttempt.status` is ambiguous with `requestStartedAt` set.
  - Action: Recover within the provider’s recovery window using the same idempotency key; if past the safe window, hold for review.

- **Fulfillment blocked by payment review**
  - Indicator: Attempting to advance order status to production, shipped, or delivered fails due to `paymentHold`.
  - Action: Release the hold through an authorized operator action before fulfilling.

- **Duplicate session or intent references**
  - Indicator: Unique constraint violations on `sessionId` or `paymentIntentId`.
  - Action: Ensure one attempt per provider reference; use idempotency keys and deduplicate provider responses.

- **Legacy order without proven charge**
  - Indicator: No `expectedMinorAmount` and no recoverable `stripeSessionId`.
  - Action: Request payment review rather than offering automatic Pay Now.

**Section sources**
- [PAYMENT_AND_PRINTING_AUDIT.md:155-165](file://docs/phase-0/PAYMENT_AND_PRINTING_AUDIT.md#L155-L165)
- [PAYMENT_AND_PRINTING_AUDIT.md:186-195](file://docs/phase-0/PAYMENT_AND_PRINTING_AUDIT.md#L186-L195)
- [migration.sql:74-103](file://prisma/migrations/20261120120000_payment_reconciliation/migration.sql#L74-L103)

## Conclusion
Titchybook’s payment reconciliation system introduces durable issuance, immutable financial evidence, provider event recording, and operator review controls. It strengthens the existing order, pricing, Stripe Checkout, and vault foundations by adding database-enforced constraints, triggers, and explicit payment-state projections. The design favors safety over automation: mismatches, ambiguities, and held orders are surfaced for review rather than silently resolved. Future work should extend refund allocation, dispute accounting, and marketplace finance flows while preserving the immutable evidence model already established.

[No sources needed since this section summarizes without analyzing specific files]