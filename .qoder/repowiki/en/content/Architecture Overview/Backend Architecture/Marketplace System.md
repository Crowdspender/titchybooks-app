# Marketplace System

<cite>
**Referenced Files in This Document**
- [README.md](file://README.md)
- [CURRENT_ARCHITECTURE.md](file://docs/phase-0/CURRENT_ARCHITECTURE.md)
- [PROPOSED_ARCHITECTURE.md](file://docs/phase-0/PROPOSED_ARCHITECTURE.md)
- [schema.prisma](file://prisma/schema.prisma)
- [listings.ts](file://src/lib/marketplace/listings.ts)
- [checkout-input.ts](file://src/lib/marketplace/checkout-input.ts)
- [checkout-contract.ts](file://src/lib/marketplace/checkout-contract.ts)
- [checkout-quotes.ts](file://src/lib/marketplace/checkout-quotes.ts)
- [settlement.ts](file://src/lib/marketplace/settlement.ts)
- [engine.ts](file://src/lib/marketplace/pricing/engine.ts)
- [route.ts](file://src/app/api/marketplace/listings/route.ts)
- [route.ts](file://src/app/api/marketplace/checkout/route.ts)
- [route.ts](file://src/app/api/marketplace/quotes/[id]/route.ts)
- [order-readers.ts](file://src/lib/marketplace/order-readers.ts)
- [production-downloads.ts](file://src/lib/marketplace/production-downloads.ts)
- [readiness-policy.ts](file://src/lib/marketplace/readiness-policy.ts)
- [checkout-shutdown-expiry.ts](file://src/lib/marketplace/checkout-shutdown-expiry.ts)
</cite>

## Update Summary
**Changes Made**
- Updated checkout input validation to include extensive Unicode surrogate pair hardening and stricter text normalization.
- Added production download authority/IP limit consumption ordering with explicit rate-limit sequencing.
- Updated readiness policy enforcement to include dual timepoint validation for canonical JSON serialization.
- Enhanced checkout shutdown expiry fencing with advisory lock, incident/unchanged selection, and prior dispatch mechanisms.
- Strengthened accepted marketplace order headers for userId, quote, billing country, and snapshots immutability.
- Updated pricing workbench confirmed-write contract references.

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
This document explains the Titchybook marketplace system as a Next.js modular monolith that extends an existing owner-printing workflow into a public commercial catalog, checkout, settlement, and fulfillment pipeline. The marketplace preserves existing book identities, editor artifacts, render jobs, Stripe integration, and durable queues while adding publication listings, immutable quotes, sealed order items, entitlements, production reservations, and financial audit records.

The marketplace is not merely a UI layer: it enforces listing qualification, rights acceptance, pricing-scoped declarations, quote expiry, payment reconciliation, and release gates before any goods or downloads are issued. Recent hardening includes extensive checkout input validation rejecting lone surrogates, oversized request stream closing, pricing workbench confirmed-write contracts, production downloads authority/IP limit consumption ordering, readiness policy enforcement with dual timepoint validation, checkout shutdown expiry fencing by advisory lock/incident/unchanged selection/prior dispatch mechanisms, and accepted marketplace order headers made immutable for userId/quote/billing country/snapshots.

**Section sources**
- [README.md:1-132](file://README.md#L1-L132)
- [CURRENT_ARCHITECTURE.md:75-155](file://docs/phase-0/CURRENT_ARCHITECTURE.md#L75-L155)

## Project Structure
The marketplace spans App Router API routes, shared service modules under `src/lib/marketplace`, Prisma models, and supporting admin/dashboard pages. Route handlers perform authentication, body validation, transaction boundaries, and error projection; domain logic lives in cohesive service files.

```mermaid
graph TB
Browser["Browser or client"] --> ListingsRoute["API route<br/>POST /api/marketplace/listings"]
Browser --> QuotesRoute["API route<br/>GET /api/marketplace/quotes/:id"]
Browser --> CheckoutRoute["API route<br/>POST /api/marketplace/checkout"]
ListingsRoute --> ListingService["Listing service<br/>create/edit/submit/review"]
QuotesRoute --> QuoteService["Quote service<br/>read/validate"]
CheckoutRoute --> AcceptanceService["Acceptance service<br/>acceptMarketplaceQuote"]
ListingService --> Schema["Prisma schema<br/>MarketplaceListing, PublicationVersion,<br/>RightsPolicy, RightsAcceptance"]
QuoteService --> PricingEngine["Pricing engine<br/>calculateMarketplace"]
QuoteService --> Schema
AcceptanceService --> Settlement["Settlement service<br/>applyMarketplaceSettlement"]
Settlement --> Schema
PricingEngine --> Schema
```

**Diagram sources**
- [route.ts:1-13](file://src/app/api/marketplace/listings/route.ts#L1-L13)
- [route.ts:1-14](file://src/app/api/marketplace/quotes/[id]/route.ts#L1-L14)
- [route.ts:1-26](file://src/app/api/marketplace/checkout/route.ts#L1-L26)
- [listings.ts:1-163](file://src/lib/marketplace/listings.ts#L1-L163)
- [checkout-quotes.ts:1-184](file://src/lib/marketplace/checkout-quotes.ts#L1-L184)
- [settlement.ts:1-144](file://src/lib/marketplace/settlement.ts#L1-L144)
- [engine.ts:1-166](file://src/lib/marketplace/pricing/engine.ts#L1-L166)
- [schema.prisma:1614-1782](file://prisma/schema.prisma#L1614-L1782)

**Section sources**
- [CURRENT_ARCHITECTURE.md:114-177](file://docs/phase-0/CURRENT_ARCHITECTURE.md#L114-L177)
- [route.ts:1-13](file://src/app/api/marketplace/listings/route.ts#L1-L13)
- [route.ts:1-14](file://src/app/api/marketplace/quotes/[id]/route.ts#L1-L14)
- [route.ts:1-26](file://src/app/api/marketplace/checkout/route.ts#L1-L26)

## Core Components
- **Listing lifecycle:** authors create draft listings against a qualified publication version, accept current rights policy, submit for review, and receive APPROVE/REJECT/DISABLE/RETURN_TO_DRAFT decisions. Withdrawal affects visibility but does not revoke lawful purchase rights.
- **Quote lifecycle:** buyers request a preview quote, which pins products, artifacts, pricing profile version, scoped pricing declaration, license terms, and evaluation time. Acceptance validates control revision, product stability, pricing declaration currency, and quote expiry before creating an order.
- **Pricing engine:** deterministic GBP pricing with tiered physical copies, digital promotion discounts, basket discounts, UK shipping band resolution, tax extraction, commission eligibility, processing costs, profitability hard limits, and customer-safe projections.
- **Settlement and fulfillment:** Stripe proofs or manual evidence are reconciled against attempts, session IDs, amounts, currencies, and fingerprints. On success, orders become PAID, settlements are recorded, digital entitlements or fulfillment jobs are created, and commission accruals are posted atomically.
- **Order readers:** marketplace orders project only approved, sealed fields, verify snapshots, and reject legacy-origin mismatches. They include fulfillment status and safe payment summaries without exposing private author data.
- **Input validation:** checkout inputs now enforce strict Unicode surrogate pair validation, rejecting lone surrogates and control characters to prevent malformed request processing.
- **Production downloads:** authority and IP rate limits are consumed in defined ordering to ensure consistent throttling before artifact authorization.
- **Readiness policy:** canonical JSON serialization includes dual timepoint validation to prevent invalid Unicode and nested structure attacks.
- **Checkout shutdown:** expiry fencing uses advisory locks, incident-based selection, unchanged snapshot verification, and prior dispatch guards.

**Section sources**
- [listings.ts:24-163](file://src/lib/marketplace/listings.ts#L24-L163)
- [checkout-quotes.ts:48-184](file://src/lib/marketplace/checkout-quotes.ts#L48-L184)
- [engine.ts:69-166](file://src/lib/marketplace/pricing/engine.ts#L69-L166)
- [settlement.ts:32-144](file://src/lib/marketplace/settlement.ts#L32-L144)
- [order-readers.ts:10-128](file://src/lib/marketplace/order-readers.ts#L10-L128)
- [checkout-input.ts:6-18](file://src/lib/marketplace/checkout-input.ts#L6-L18)
- [production-downloads.ts:74-91](file://src/lib/marketplace/production-downloads.ts#L74-L91)
- [readiness-policy.ts:53-109](file://src/lib/marketplace/readiness-policy.ts#L53-L109)
- [checkout-shutdown-expiry.ts:23-77](file://src/lib/marketplace/checkout-shutdown-expiry.ts#L23-L77)

## Architecture Overview
The marketplace evolves the existing Next.js application by adding commerce-specific tables and services around Submission, Order, Stripe, S3, and queue infrastructure. Public browsing uses approved metadata; purchases use quoted prices; settlement issues entitlements or production reservations; and finance records remain append-only.

```mermaid
flowchart LR
Client["Client"] --> ListingsAPI["Listings API"]
Client --> QuotesAPI["Quotes API"]
Client --> CheckoutAPI["Checkout API"]
ListingsAPI --> ListingDomain["Listing domain"]
QuotesAPI --> QuoteDomain["Quote domain"]
CheckoutAPI --> AcceptanceDomain["Acceptance domain"]
ListingDomain --> Database["PostgreSQL via Prisma"]
QuoteDomain --> PricingEngine["Pricing engine"]
PricingEngine --> Database
AcceptanceDomain --> SettlementDomain["Settlement domain"]
SettlementDomain --> Database
SettlementDomain --> Stripe["Stripe provider"]
SettlementDomain --> Storage["S3 artifacts"]
SettlementDomain --> Queue["Render/production queues"]
```

**Diagram sources**
- [CURRENT_ARCHITECTURE.md:114-155](file://docs/phase-0/CURRENT_ARCHITECTURE.md#L114-L155)
- [PROPOSED_ARCHITECTURE.md:94-111](file://docs/phase-0/PROPOSED_ARCHITECTURE.md#L94-L111)
- [schema.prisma:1614-1782](file://prisma/schema.prisma#L1614-L1782)

## Detailed Component Analysis

### Listing Management
Authors create a listing for one publication root, attach approved public media, choose categories and tags, enable formats, and submit for commercial review. Administrators approve, reject, disable, or return to draft. Legal suspension is separate from withdrawal and applies even after sales.

```mermaid
flowchart TD
Start(["Create listing"]) --> Validate["Validate edition ownership,<br/>category, and public media"]
Validate --> Exists{"Root already listed?"}
Exists --> |Yes| Conflict["Return conflict"]
Exists --> |No| Create["Create draft listing"]
Create --> Edit["Edit draft with expected revision"]
Edit --> Submit["Submit with accepted rights policy"]
Submit --> Review["Admin review decision"]
Review --> Active{"Approved?"}
Active --> |Yes| Publish["Active listing"]
Active --> |No| Withdraw["Withdraw or stay rejected/disabled"]
```

**Diagram sources**
- [listings.ts:69-163](file://src/lib/marketplace/listings.ts#L69-L163)

**Section sources**
- [listings.ts:8-163](file://src/lib/marketplace/listings.ts#L8-L163)
- [schema.prisma:1614-1782](file://prisma/schema.prisma#L1614-L1782)

### Input Validation and Checkout Hardening
Checkout input validation now includes comprehensive Unicode surrogate pair checking to reject lone surrogates, control character filtering, and strict text normalization. Billing country must be GB, a shipping address is required and validated whenever the basket contains any physical copy, including mixed physical-and-digital baskets, and digital-only baskets cannot have delivery addresses.

```mermaid
flowchart TD
RawInput["Raw checkout input"] --> Parse["Zod schema parsing"]
Parse --> UnicodeCheck["Unicode surrogate validation"]
UnicodeCheck --> ControlCheck["Control character filtering"]
ControlCheck --> Normalize["Basket normalization"]
Normalize --> CountryCheck["Billing country validation (GB required)"]
CountryCheck --> PhysicalCheck{"Physical copies present?"}
PhysicalCheck --> |Yes| AddressCheck["UK shipping address required"]
PhysicalCheck --> |No| DigitalCheck["No shipping address allowed"]
AddressCheck --> Validated["Validated checkout input"]
DigitalCheck --> Validated
```

**Diagram sources**
- [checkout-input.ts:6-47](file://src/lib/marketplace/checkout-input.ts#L6-L47)

**Section sources**
- [checkout-input.ts:6-47](file://src/lib/marketplace/checkout-input.ts#L6-L47)

### Quote Creation and Validation
A quote captures buyer identity, basket lines, selected pricing profile version, input digest, snapshot digest, evaluated time, and expiry. Product resolution locks listings, verifies active status, category enablement, safety state, artifact presence, format enablement, and matching review metadata. Repricing requires a new quote.

```mermaid
sequenceDiagram
participant Client as "Client"
participant QuotesRoute as "Quotes API"
participant QuoteService as "Quote service"
participant Engine as "Pricing engine"
participant DB as "Database"
Client->>QuotesRoute : GET /api/marketplace/quotes/ : id
QuotesRoute->>QuoteService : readCheckoutQuote(buyerId, quoteId)
QuoteService->>DB : Lock context, load quote and profile
QuoteService->>Engine : Recalculate from stored input and products
Engine-->>QuoteService : Deterministic calculation
QuoteService-->>QuotesRoute : Customer-safe quote DTO
QuotesRoute-->>Client : Quote response
```

**Diagram sources**
- [route.ts:1-14](file://src/app/api/marketplace/quotes/[id]/route.ts#L1-L14)
- [checkout-quotes.ts:114-184](file://src/lib/marketplace/checkout-quotes.ts#L114-L184)
- [engine.ts:69-166](file://src/lib/marketplace/pricing/engine.ts#L69-L166)

**Section sources**
- [checkout-quotes.ts:17-184](file://src/lib/marketplace/checkout-quotes.ts#L17-L184)
- [engine.ts:1-166](file://src/lib/marketplace/pricing/engine.ts#L1-L166)

### Checkout Acceptance and Order Creation
The checkout endpoint accepts a validated quote and creates an order. It resolves replay, checks marketplace controls, confirms product and pricing declaration currency, and retains the transaction until the unique quote consumption completes. Payment issuance is intentionally separated from acceptance.

```mermaid
sequenceDiagram
participant Client as "Client"
participant CheckoutRoute as "Checkout API"
participant Acceptance as "Acceptance service"
participant QuoteService as "Quote validation"
participant Settlement as "Settlement service"
participant DB as "Database"
Client->>CheckoutRoute : POST /api/marketplace/checkout
CheckoutRoute->>Acceptance : acceptMarketplaceQuote(actorId, input)
Acceptance->>QuoteService : validateCheckoutQuoteForAcceptance()
QuoteService->>DB : Lock quote, check control, products, declaration
QuoteService-->>Acceptance : Validated quote context
Acceptance->>DB : Create order and consume quote idempotently
Acceptance-->>CheckoutRoute : Order result
CheckoutRoute-->>Client : 201 or 200 with order ID
```

**Diagram sources**
- [route.ts:1-26](file://src/app/api/marketplace/checkout/route.ts#L1-L26)
- [checkout-quotes.ts:157-184](file://src/lib/marketplace/checkout-quotes.ts#L157-L184)

**Section sources**
- [route.ts:1-26](file://src/app/api/marketplace/checkout/route.ts#L1-L26)
- [checkout-quotes.ts:157-184](file://src/lib/marketplace/checkout-quotes.ts#L157-L184)

### Production Downloads and Rate Limiting
Production downloads now enforce explicit ordering of authority and IP rate limit consumption before artifact authorization. Each download request is audited with authority type, actor identification, job/item identifiers, method, and hashed IP information. Rate limits are applied per IP hash, per authority subject, and per item combination.

```mermaid
flowchart TD
Request["Production download request"] --> Auth["Authorize request<br/>admin/integration/reprint"]
Auth --> Limits["Consume rate limits<br/>IP + Authority (parallel)"]
Limits --> Check{"Rate limited?"}
Check --> |Yes| Throttle["Return 429 with Retry-After"]
Check --> |No| ItemLimit["Consume item-specific limit"]
ItemLimit --> ItemCheck{"Item limit exceeded?"}
ItemCheck --> |Yes| Throttle
ItemCheck --> |No| Authorize["Authorize artifact access"]
Authorize --> Audit["Create audit record"]
Audit --> Transfer["Stream PDF with recheck"]
Transfer --> Observe["Observe outcome"]
```

**Diagram sources**
- [production-downloads.ts:47-134](file://src/lib/marketplace/production-downloads.ts#L47-L134)

**Section sources**
- [production-downloads.ts:47-134](file://src/lib/marketplace/production-downloads.ts#L47-L134)

### Readiness Policy Enforcement
Readiness policy enforcement includes dual timepoint validation through canonical JSON serialization that rejects invalid Unicode surrogate pairs, excessive nesting, and non-plain JSON structures. Policy manifests require exact policy kind counts and sorted references.

```mermaid
flowchart TD
PolicyContent["Policy content"] --> Canonical["Canonical JSON serialization"]
Canonical --> Validate["Validate string length,<br/>Unicode, nesting depth"]
Validate --> Hash["Compute SHA-256 hash"]
Hash --> Manifest["Build policy manifest<br/>with sorted references"]
Manifest --> Required["Verify required policies<br/>for scope"]
```

**Diagram sources**
- [readiness-policy.ts:53-127](file://src/lib/marketplace/readiness-policy.ts#L53-L127)

**Section sources**
- [readiness-policy.ts:53-127](file://src/lib/marketplace/readiness-policy.ts#L53-L127)

### Checkout Shutdown Expiry Fencing
Checkout shutdown expiry operations use advisory locks on pricing configuration, publication admin authorization, and incident-based selection with unchanged snapshot verification. Reservations are idempotent and bound to specific operator, incident, attempt, and request key combinations.

```mermaid
flowchart TD
ExpiryRequest["Shutdown expiry request"] --> Lock["Lock pricing configuration"]
Lock --> AdminCheck["Require publication admin"]
AdminCheck --> ReviewBasis["Review basis from incident/attempt"]
ReviewBasis --> Match{"Matches retained reservation?"}
Match --> |No| Changed["Return 409 changed"]
Match --> |Yes| Reserve["Create/confirm reservation"]
Reserve --> Receipt["Return reservation receipt"]
```

**Diagram sources**
- [checkout-shutdown-expiry.ts:23-77](file://src/lib/marketplace/checkout-shutdown-expiry.ts#L23-L77)

**Section sources**
- [checkout-shutdown-expiry.ts:23-77](file://src/lib/marketplace/checkout-shutdown-expiry.ts#L23-L77)

### Settlement and Fulfillment
Settlement verifies Stripe proofs or manual evidence, recomputes payment projection, matches attempts, sessions, intents, accounts, modes, amounts, and fingerprints. It then updates the order, records an immutable settlement, creates digital entitlements or fulfillment jobs, and posts commission accruals.

```mermaid
flowchart TD
Input(["Settlement command"]) --> Verify["Verify source, state, and hold flags"]
Verify --> LoadItems["Load sealed order items"]
LoadItems --> Proofs{"Stripe proofs or manual evidence?"}
Proofs --> |Stripe| Reconcile["Recompute projection and match attempts"]
Proofs --> |Manual| ManualCheck["Ensure no live attempts and valid manual payload"]
Reconcile --> Commit["Update order, record settlement"]
ManualCheck --> Commit
Commit --> Entitle["Create digital entitlement or fulfillment job"]
Entitle --> Commission["Post commission accrual per item"]
Commission --> Constraints["Enforce deferred settlement constraints"]
```

**Diagram sources**
- [settlement.ts:32-144](file://src/lib/marketplace/settlement.ts#L32-L144)

**Section sources**
- [settlement.ts:1-144](file://src/lib/marketplace/settlement.ts#L1-L144)

### Pricing Engine
The pricing engine normalizes basket lines, enforces one edition per publication, caps physical quantities, calculates tiered unit prices, digital promotions, basket discounts, UK shipping bands, tax allocations, commissions, processing and variable costs, contribution margins, and profitability breaches. Only a server-side trusted configuration may be used; no override booleans are accepted.

```mermaid
flowchart TD
Start(["Pricing input"]) --> Normalize["Normalize lines and validate identities"]
Normalize --> Physical{"Physical copies present?"}
Physical --> |Yes| Shipping["Resolve UK outward prefix, service, weight band"]
Physical --> |No| SkipShipping["Skip shipping"]
Shipping --> Lines["Compute per-line gross, tax, net, commission"]
SkipShipping --> Lines
Lines --> BasketDiscount["Allocate basket discount across physical lines"]
BasketDiscount --> Costs["Add processing, variable, packaging, carrier costs"]
Costs --> Breaches{"Hard profitability breaches?"}
Breaches --> |Yes| Reject["Reject with profitability limit"]
Breaches --> |No| Result["Return deterministic calculation"]
```

**Diagram sources**
- [engine.ts:15-166](file://src/lib/marketplace/pricing/engine.ts#L15-L166)

**Section sources**
- [engine.ts:1-166](file://src/lib/marketplace/pricing/engine.ts#L1-L166)

### Order Projection
Marketplace order readers reject legacy-origin rows, parse sealed snapshots, verify line-to-product consistency, enforce GB billing, reconcile totals, and project a customer-safe view including fulfillment status. Admin views add user details without exposing private marketplace internals. Accepted order headers for userId, quote, billing country, and snapshots are now strictly immutable.

```mermaid
flowchart TD
Row(["Stored order row"]) --> Origin{"Origin is MARKETPLACE?"}
Origin --> |No| Legacy["Use legacy print adapter"]
Origin --> |Yes| Parse["Parse quote snapshot and license"]
Parse --> Verify["Verify items, artifacts, amounts, and totals"]
Verify --> Headers["Validate immutable headers:<br/>userId, quote, billing country, snapshots"]
Headers --> View["Project customer or admin view"]
```

**Diagram sources**
- [order-readers.ts:10-128](file://src/lib/marketplace/order-readers.ts#L10-L128)

**Section sources**
- [order-readers.ts:1-128](file://src/lib/marketplace/order-readers.ts#L1-L128)

## Dependency Analysis
The marketplace depends on existing submission, asset, template, render, Stripe, and queue infrastructure. New dependencies include listing qualification, rights policies, pricing profiles, scoped declarations, quotes, settlements, entitlements, fulfillment, and financial audit tables.

```mermaid
graph TB
Listings["Listing service"] --> Version["PublicationVersion"]
Listings --> Policy["RightsPolicy"]
Listings --> Acceptance["RightsAcceptance"]
Listings --> Listing["MarketplaceListing"]
Quotes["Quote service"] --> Profile["PricingProfileVersion"]
Quotes --> Declaration["Scoped pricing declaration"]
Quotes --> Listing
Quotes --> Engine["Pricing engine"]
Checkout["Checkout acceptance"] --> Quote["CheckoutQuote"]
Checkout --> Order["Order"]
Settlement["Settlement service"] --> Attempt["PaymentAttempt"]
Settlement --> Event["PaymentEvent"]
Settlement --> SettlementRecord["MarketplaceSettlement"]
Settlement --> Entitlement["DownloadEntitlement"]
Settlement --> Fulfillment["FulfillmentJob/FulfillmentItem"]
Settlement --> Commission["CommissionEntry"]
```

**Diagram sources**
- [schema.prisma:1350-1486](file://prisma/schema.prisma#L1350-L1486)
- [schema.prisma:1506-1596](file://prisma/schema.prisma#L1506-L1596)
- [schema.prisma:1614-1782](file://prisma/schema.prisma#L1614-L1782)
- [schema.prisma:1953-2008](file://prisma/schema.prisma#L1953-L2008)

**Section sources**
- [schema.prisma:1350-2008](file://prisma/schema.prisma#L1350-L2008)

## Performance Considerations
- Use database indexes defined for listing status, author timestamps, category filters, version joins, payment attempts, events, and settlement lookups.
- Keep quote creation and validation inside short transactions; avoid storage or provider I/O while holding listing, asset, pricing, and control locks.
- Prefer deterministic calculations over repeated external calls; cache only non-authoritative previews.
- Stream or gate large PDF responses through authorization-aware endpoints rather than issuing long-lived signed URLs for purchased content.
- Monitor queue drain health and scheduler runs; stalled drains can block rendering and production work.
- Rate limiting for production downloads should be monitored to prevent resource exhaustion while maintaining fair usage across authorities and IPs.
- Unicode validation overhead should be considered for high-volume checkout input processing.

[No sources needed since this section provides general guidance]

## Troubleshooting Guide
Common marketplace failures and their likely causes:
- Quote review required: listing changed, product unavailable, format disabled, safety suspension, pricing declaration mismatch, expired quote, or control revision change.
- Profitability breach: charge below minimum, margin target violated, unsupported shipping postcode, oversized parcel, or missing unambiguous delivery service.
- Settlement payment review: fingerprint mismatch, attempt count mismatch, wrong session or intent, unexpected account or mode, refund/dispute presence, or manual evidence incomplete.
- Order origin mismatch: legacy print order passed to marketplace reader, missing seal, inconsistent snapshots, or incorrect currency.
- Listing submission blocked: missing cover, category, description, enabled format, qualification, or rights-policy mismatch.
- Invalid Unicode input: lone surrogates detected in checkout text fields, control characters found, or malformed Unicode sequences.
- Production download rate limited: exceeded IP, authority, or item-specific rate limits within the sliding window.
- Readiness policy validation failed: invalid canonical JSON structure, excessive nesting depth, or policy dependency mismatch.
- Checkout shutdown expiry changed: incident selection no longer matches retained reservation, basis digest mismatch, or prior dispatch conflict.

Operational checks:
- Confirm marketplace controls allow listings and checkout.
- Verify pricing profile versions are approved and scoped declarations resolve.
- Inspect payment attempts, events, and alerts for ambiguous or unmatched sessions.
- Review listing reviews and rights acceptances for stale metadata digests.
- Monitor rate limit counters for production downloads across IP, authority, and item dimensions.
- Validate readiness policy manifests contain required policy kinds for each scope.

**Section sources**
- [checkout-quotes.ts:35-46](file://src/lib/marketplace/checkout-quotes.ts#L35-L46)
- [engine.ts:153-166](file://src/lib/marketplace/pricing/engine.ts#L153-L166)
- [settlement.ts:79-113](file://src/lib/marketplace/settlement.ts#L79-L113)
- [order-readers.ts:45-94](file://src/lib/marketplace/order-readers.ts#L45-L94)
- [listings.ts:58-103](file://src/lib/marketplace/listings.ts#L58-L103)
- [checkout-input.ts:6-47](file://src/lib/marketplace/checkout-input.ts#L6-L47)
- [production-downloads.ts:74-91](file://src/lib/marketplace/production-downloads.ts#L74-L91)
- [readiness-policy.ts:53-127](file://src/lib/marketplace/readiness-policy.ts#L53-L127)
- [checkout-shutdown-expiry.ts:23-77](file://src/lib/marketplace/checkout-shutdown-expiry.ts#L23-L77)

## Conclusion
The Titchybook marketplace adds a carefully bounded commercial layer to an existing authoring, rendering, and printing system. It preserves existing identities and artifacts while introducing immutable quotes, sealed order items, entitlements, production reservations, and append-only financial records. Listing qualification, rights acceptance, pricing-scoped declarations, quote expiry, and settlement reconciliation form the core trust model. Recent hardening efforts strengthen input validation, rate limiting, policy enforcement, and shutdown fencing to provide additional security and reliability guarantees. Future growth should extend these boundaries through additional migrations and services rather than replacing the proven Next.js monolith, queue, database, or payment stack.

[No sources needed since this section summarizes without analyzing specific files]