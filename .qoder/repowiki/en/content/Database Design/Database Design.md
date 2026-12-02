# Database Design

<cite>
**Referenced Files in This Document**
- [schema.prisma](file://prisma/schema.prisma)
- [20261122120000_marketplace_compatibility_foundation/migration.sql](file://prisma/migrations/20261122120000_marketplace_compatibility_foundation/migration.sql)
- [20261125120000_commercial_listing_registry/migration.sql](file://prisma/migrations/20261125120000_commercial_listing_registry/migration.sql)
- [20261129120000_marketplace_checkout_quotes/migration.sql](file://prisma/migrations/20261129120000_marketplace_checkout_quotes/migration.sql)
- [20261130120000_marketplace_sealed_order_items/migration.sql](file://prisma/migrations/20261130120000_marketplace_sealed_order_items/migration.sql)
- [20261201120000_marketplace_atomic_settlement/migration.sql](file://prisma/migrations/20261201120000_marketplace_atomic_settlement/migration.sql)
- [20261202120000_purchased_download_audits/migration.sql](file://prisma/migrations/20261202120000_purchased_download_audits/migration.sql)
- [20261215120000_production_lease_reservations/migration.sql](file://prisma/migrations/20261215120000_production_lease_reservations/migration.sql)
</cite>

## Update Summary
**Changes Made**
- Replaced string-based status columns with native Postgres enums for type-safe state machines across User, Submission, Order, Payment, and marketplace models
- Introduced MarketplaceListing, Category, RightsPolicy, ListingReview, and PublicationPublicMedia for commercial listing governance
- Added CheckoutQuote as an immutable buyer-facing price preview tied to PricingProfileVersion and MarketplaceControl revision
- Split Order into a sealed header plus OrderItem rows that capture exact product, pricing, artifact, and commission snapshots
- Created MarketplaceSettlement, DownloadEntitlement, FulfillmentJob, FulfillmentItem, and CommissionEntry for atomic post-payment accounting
- Added PurchasedDownloadRequest and PurchasedDownloadEvent append-only audit trails for digital delivery observations
- Introduced ProductionClaim, ProductionLeaseEvent, ProductionExecutionEvent, ReprintAuthorization, ReprintClaim, ReprintLeaseEvent, ReprintExecutionEvent, and ReprintClosure for production and replacement workflows
- Added extensive PostgreSQL triggers, constraints, and append-only enforcement to protect marketplace, finance, and production data integrity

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
10. [Appendices](#appendices)

## Introduction
This document describes the Titchybook Creator database design after a major restructuring that moved state-machine columns from plain strings to native Postgres enums and added a comprehensive marketplace, checkout, settlement, fulfillment, and production system. The schema now supports:
- Type-safe enum-driven states for users, submissions, orders, payments, AI jobs, render jobs, listings, pricing profiles, readiness policies, and marketplace controls
- A commercial listing registry with rights acceptance, listing review, public media, and publication safety
- Immutable checkout quotes that validate products, artifacts, pricing lines, and marketplace control revisions
- Sealed order headers with separate OrderItem rows preserving original product and pricing evidence
- Atomic marketplace settlement records linking orders, entitlements, fulfillment, and commission accruals
- Append-only download, production, reprint, refund, dispute, cancellation, payout, and readiness audit trails
- Strong referential integrity enforced by foreign keys, unique constraints, check constraints, and PostgreSQL triggers

## Project Structure
The database is defined in Prisma and materialized through a long sequence of additive migrations. Recent migrations introduce enums, commerce tables, financial records, and append-only event tables while preserving legacy print behavior behind explicit origin and barrier constraints.

```mermaid
graph TB
SCHEMA["prisma/schema.prisma"] --> ENUMS["Native Postgres enums"]
SCHEMA --> CORE["User, Submission, Asset, TemplateElement, PricingConfig, VaultEntry"]
SCHEMA --> AI["AiBookJob, RenderJob, QueueDrainRun, RateLimitBucket, PaymentAlert"]
SCHEMA --> MARKETPLACE["MarketplaceListing, Category, RightsPolicy, ListingReview, PublicationPublicMedia"]
SCHEMA --> CHECKOUT["CheckoutQuote, PricingProfile, PricingProfileVersion, PricingScopeEvent, PricingSimulationScenario"]
SCHEMA --> ORDERS["Order, OrderItem, FulfillmentJob, FulfillmentItem"]
SCHEMA --> SETTLEMENT["MarketplaceSettlement, DownloadEntitlement, CommissionEntry"]
SCHEMA --> AUDIT["PurchasedDownloadRequest, PurchasedDownloadEvent, ProductionClaim, ProductionLeaseEvent, ProductionExecutionEvent"]
SCHEMA --> REPRINT["ReprintAuthorization, ReprintClaim, ReprintLeaseEvent, ReprintExecutionEvent, ReprintClosure"]
SCHEMA --> READINESS["ReadinessPolicyVersion, ReadinessPolicyManifest, ReadinessVerificationChallenge, ReadinessTechnicalReceipt, ReadinessCommercialApproval, ReadinessLaunchApproval, ReadinessRevocation"]
MIGRATION["Recent migration SQL files"] --> DB["PostgreSQL"]
SCHEMA --> DB
```

**Diagram sources**
- [schema.prisma:10-184](file://prisma/schema.prisma#L10-L184)
- [schema.prisma:186-2196](file://prisma/schema.prisma#L186-L2196)
- [20261122120000_marketplace_compatibility_foundation/migration.sql:1-81](file://prisma/migrations/20261122120000_marketplace_compatibility_foundation/migration.sql#L1-L81)
- [20261125120000_commercial_listing_registry/migration.sql:1-223](file://prisma/migrations/20261125120000_commercial_listing_registry/migration.sql#L1-L223)
- [20261129120000_marketplace_checkout_quotes/migration.sql:1-158](file://prisma/migrations/20261129120000_marketplace_checkout_quotes/migration.sql#L1-L158)
- [20261130120000_marketplace_sealed_order_items/migration.sql:1-206](file://prisma/migrations/20261130120000_marketplace_sealed_order_items/migration.sql#L1-L206)
- [20261201120000_marketplace_atomic_settlement/migration.sql:1-263](file://prisma/migrations/20261201120000_marketplace_atomic_settlement/migration.sql#L1-L263)
- [20261202120000_purchased_download_audits/migration.sql:1-82](file://prisma/migrations/20261202120000_purchased_download_audits/migration.sql#L1-L82)
- [20261215120000_production_lease_reservations/migration.sql:1-165](file://prisma/migrations/20261215120000_production_lease_reservations/migration.sql#L1-L165)

## Core Components
The schema now centers on several layered domains: identity and creation, AI pipeline processing, commercial listings and pricing, checkout and sealed orders, settlement and fulfillment, and append-only audit trails for purchases, production, and readiness.

### Native Postgres Enums
State-machine values are declared as Postgres enums so invalid or misspelled states cannot be silently persisted. Key enums include:
- UserRole: USER, ADMIN
- ReadinessScope: DIGITAL_SALES, PHYSICAL_SALES, PRODUCTION
- ReadinessPolicyKind: COMMERCE_CORE, CONTENT_RIGHTS, PRIVACY, SHARED_ECONOMICS, DIGITAL_TERMS, DIGITAL_ECONOMICS, DIGITAL_FINANCE, PHYSICAL_ECONOMICS, SHIPPING, PHYSICAL_DELIVERY, PHYSICAL_FINANCE, PRODUCTION_SERVICE, RETENTION_MASTERS, RETENTION_DIGITAL_COPIES, RETENTION_EDITIONS, RETENTION_PURCHASE_FINANCE, RETENTION_RIGHTS_CONSENT, RETENTION_PHYSICAL_FULFILLMENT
- SubmissionMode: LEGACY_UPLOAD, EDITOR, TEMPLATE
- SubmissionStatus: DRAFT, PENDING, APPROVED, REJECTED, PROCESSING, FAILED
- PublicationApprovalKind: MANUAL, AI, IMPORTED_UNKNOWN
- PublicationArtifactKind: PRINT, READING, COVER, PREVIEW
- MarketplaceListingStatus: DRAFT, PENDING_REVIEW, ACTIVE, REJECTED, WITHDRAWN, DISABLED
- ListingReviewDecision: APPROVE, REJECT, DISABLE, RETURN_TO_DRAFT
- PublicMediaKind: COVER, PREVIEW
- PricingProfileKind: STANDARD, AUTOMATIC, CODE
- PricingProfileAction: DRAFT, PUBLISH, ACTIVATE, DEACTIVATE
- OrderOrigin: LEGACY_PRINT, MARKETPLACE
- OrderItemFormat: PHYSICAL, DIGITAL
- OrderStatus: PENDING_PAYMENT, PAID, IN_PRODUCTION, SHIPPED, DELIVERED, CANCELLED
- OrderPaymentState: UNPAID, PROCESSING, PAID, MANUAL_PAID, PARTIALLY_REFUNDED, REFUNDED, DISPUTED, DISPUTE_LOST, REVIEW, FAILED
- PaymentAttemptStatus: PREPARED, AMBIGUOUS, OPEN, PROCESSING, SUCCEEDED, FAILED, EXPIRED, REVIEW
- PaymentEventStatus: RECEIVED, PROCESSED, REVIEW, UNMATCHED, IGNORED, FAILED
- VaultEntryStatus: STORED, WITHDRAWN, CANCELLED
- AiBookJobStatus: QUEUED, PROCESSING, COMPLETED, FAILED
- AiBookStage: CONCEPT, CONTENT, COMPOSE, RENDER, QA
- RenderJobStatus: QUEUED, PROCESSING, COMPLETED, FAILED

**Section sources**
- [schema.prisma:10-184](file://prisma/schema.prisma#L10-L184)

### User Model
- Purpose: Identity, authentication, roles, and relationships to assets, submissions, orders, marketplace entities, finance records, and readiness policy events
- Key fields: id, email (unique), passwordHash, name, role (UserRole), passwordResetToken, passwordResetExpires, createdAt, updatedAt
- Relationships: assets, submissions, orders, checkoutQuotes, authoredOrderItems, downloadEntitlements, downloadRequests, productionDownloadRequests, productionClaims, productionLeaseEvents, productionExecutionEvents, reprintAuthorizations, reprintClaims, reprintLeaseEvents, reprintExecutionEvents, reprintClosures, commissionEntries, marketplaceSettlements, aiBookJobs, marketplaceApprovals, marketplaceControlEvents, readinessPolicies, readinessManifests, readinessChallenges, readinessCommercialApprovals, readinessLaunchApprovals, readinessRevocations, authoredVersions, approvedVersions, publicationQualifications, marketplaceListings, rightsPolicies, rightsAcceptances, listingReviews, publicMedia, publicationSafetyEvents, pricingProfileVersions, pricingProfileEvents, pricingScopeEvents, pricingSimulationScenarios, marketplaceRefunds, marketplaceDisputeLosses, marketplaceCancellations, checkoutCancellationRequests, checkoutShutdownIncidents, checkoutShutdownExpiryReservations, checkoutShutdownExpiryRuns, checkoutShutdownResumptionRequests, checkoutCancellationObservations, checkoutCancellationResolutions, refundResolutions, refundDispatches, refundReceipts, refundDispatchObservations, commissionPolicies, commissionReleases, authorPayouts, reservedPayouts, payoutObservations, payoutResolutions

**Section sources**
- [schema.prisma:186-257](file://prisma/schema.prisma#L186-L257)

### Submission Model
- Purpose: Booklet creation requests supporting legacy uploads, editor pages, templates, and AI-generated content
- Key fields: id, userId, mode (SubmissionMode), title, status (SubmissionStatus), pdfS3Key, readingPdfS3Key, artifactManifest, previewS3Key, rejectionReason, editorVersion, revision, submittedAt, templateId, templateVersion, isTemplate, version, publishedAt, aiReady, aiManifest, pinnedTemplate, managedKey, aiGenerated, qaSampled, rootSubmissionId, createdAt, updatedAt
- Relationships: user, images, pages, orders, vaultEntries, renderJobs, aiBookJobs, templateElements, instances, template, publicationRoots, publicationSources, marketplaceListing

**Section sources**
- [schema.prisma:259-322](file://prisma/schema.prisma#L259-L322)

### MarketplaceListing Model
- Purpose: Commercial listing registry connecting a submission edition to a publication version, category, public media, and listing review history
- Key fields: id, rootSubmissionId, authorId, versionId, slug, revision, status (MarketplaceListingStatus), title, description, categoryId, tags, physicalEnabled, digitalEnabled, coverMediaId, previewMediaId, createdAt, updatedAt
- Relationships: rootSubmission, author, version, category, coverMedia, previewMedia, rightsAcceptances, orderItems, reviews

**Section sources**
- [schema.prisma:1622-1656](file://prisma/schema.prisma#L1622-L1656)

### CheckoutQuote Model
- Purpose: Immutable buyer-facing price preview evaluated against a current PricingProfileVersion and MarketplaceControl revision
- Key fields: id, orderId (nullable until accepted), buyerId, profileVersionId, controlRevision, input, inputDigest, snapshot, snapshotDigest, currency, chargePence, evaluatedAt, expiresAt, createdAt
- Relationships: order, buyer, profileVersion

**Section sources**
- [schema.prisma:1352-1373](file://prisma/schema.prisma#L1352-L1373)

### Order and OrderItem Models
- Order: Legacy print header plus marketplace-compatible fields including origin, checkoutQuoteId, itemsSealedAt, billingCountry, shippingSnapshot, licenseSnapshot, paymentState, paymentSummary, paymentHold, paymentRevision, status (OrderStatus), createdAt, updatedAt
- OrderItem: Sealed item row capturing versionId, listingId, authorId, printArtifactId, readingArtifactId, format (OrderItemFormat), quantity, currency, grossPence, netPence, taxPence, eligibleNetPence, commissionPence, pricingSnapshot, productSnapshot, createdAt

**Section sources**
- [schema.prisma:374-466](file://prisma/schema.prisma#L374-L466)
- [schema.prisma:470-508](file://prisma/schema.prisma#L470-L508)

### MarketplaceSettlement, DownloadEntitlement, FulfillmentJob, FulfillmentItem, CommissionEntry
- MarketplaceSettlement: Initial immutable settlement record per order with source, operator, currency, amountPence, evidence
- DownloadEntitlement: Digital download authority linked to settlement, order item, buyer, version, and artifacts
- FulfillmentJob: Physical fulfillment container per settlement and order
- FulfillmentItem: Per-order-item physical fulfillment manifest
- CommissionEntry: Accrual record linking settlement, order, order item, author, version, eligibility, rule, and amount

**Section sources**
- [schema.prisma:512-528](file://prisma/schema.prisma#L512-L528)
- [schema.prisma:530-553](file://prisma/schema.prisma#L530-L553)
- [schema.prisma:586-619](file://prisma/schema.prisma#L586-L619)
- [schema.prisma:873-904](file://prisma/schema.prisma#L873-L904)

### PurchasedDownloadRequest and PurchasedDownloadEvent
- PurchasedDownloadRequest: Server observation of a purchased download attempt with actor, entitlement, artifact, kind, method, ipHash
- PurchasedDownloadEvent: Append-only outcome observation such as DENIED, RATE_LIMITED, HEAD_VERIFIED, STREAM_STARTED, SOURCE_VERIFIED, FAILED, CANCELED

**Section sources**
- [schema.prisma:556-584](file://prisma/schema.prisma#L556-L584)

### Production and Reprint Audit Models
- ProductionClaim: Reservation of remaining production quantity with authority, principal hash, request key, payload digest, requirements digest, leaseSeconds, expiresAt
- ProductionLeaseEvent: Lease renewal, release, or clearance events
- ProductionExecutionEvent: Cumulative produced/shipped/delivered evidence
- ReprintAuthorization: Replacement copy authorization tied to original delivery event
- ReprintClaim, ReprintLeaseEvent, ReprintExecutionEvent, ReprintClosure: Replacement claim lifecycle and closure

**Section sources**
- [schema.prisma:622-698](file://prisma/schema.prisma#L622-L698)
- [schema.prisma:701-830](file://prisma/schema.prisma#L701-L830)

### Pricing and Readiness Governance
- PricingProfile, PricingProfileVersion, PricingScopeEvent, PricingScopeState, PricingSimulationScenario: Draft, approval, activation, scope, and simulation state for pricing
- ReadinessPolicyVersion, ReadinessPolicyManifest, ReadinessVerificationChallenge, ReadinessTechnicalReceipt, ReadinessCommercialApproval, ReadinessLaunchApproval, ReadinessRevocation: Append-only readiness evidence and launch approvals

**Section sources**
- [schema.prisma:1377-1504](file://prisma/schema.prisma#L1377-L1504)
- [schema.prisma:1784-1936](file://prisma/schema.prisma#L1784-L1936)

## Architecture Overview
The database architecture now separates creation, commerce, checkout, settlement, fulfillment, and audit layers while keeping legacy print behavior intact.

```mermaid
erDiagram
USER {
string id PK
string email UK
string passwordHash
string name
UserRole role
datetime createdAt
datetime updatedAt
}
SUBMISSION {
string id PK
string userId FK
SubmissionMode mode
SubmissionStatus status
boolean aiGenerated
boolean qaSampled
string templateId
boolean isTemplate
datetime createdAt
datetime updatedAt
}
MARKETPLISTING {
string id PK
string rootSubmissionId UK
string authorId FK
string versionId FK
MarketplaceListingStatus status
string slug UK
datetime createdAt
datetime updatedAt
}
CHECKOUTQUOTE {
string id PK
string buyerId FK
string profileVersionId FK
int controlRevision
json input
json snapshot
int chargePence
datetime evaluatedAt
datetime expiresAt
}
ORDER {
string id PK
string userId FK
string submissionId FK
OrderOrigin origin
OrderStatus status
string checkoutQuoteId UK
datetime itemsSealedAt
}
ORDERITEM {
string id PK
string orderId FK
string versionId FK
string listingId FK
string authorId FK
OrderItemFormat format
int quantity
int grossPence
int netPence
int taxPence
int commissionPence
json pricingSnapshot
json productSnapshot
}
MARKETPLACESSETTLEMENT {
string id PK
string orderId UK
string source
string operatorId FK
int amountPence
json evidence
}
DOWNLOADENTITLEMENT {
string id PK
string settlementId FK
string orderItemId UK
string buyerId FK
string versionId FK
string printArtifactId FK
json licenseSnapshot
}
FULFILLMENTJOB {
string id PK
string settlementId UK
string orderId UK
json shippingSnapshot
}
FULFILLMENTITEM {
string id PK
string jobId FK
string orderItemId UK
string versionId FK
string printArtifactId FK
int quantity
json manifest
}
COMMISSIONENTRY {
string id PK
string economicKey UK
string settlementId FK
string orderId FK
string orderItemId FK
string authorId FK
string versionId FK
bigint amountPence
json commissionRule
}
PRICINGPROFILE {
string id PK
string activeVersionId UK
int revision
json draft
}
PRICINGPROFILEVERSION {
string id PK
string profileId FK
int number
json configuration
json configurationDigest
PricingProfileKind kind
}
CATEGORY {
string id PK
string slug UK
string name
boolean enabled
}
RIGHTSPOLICY {
string id PK
string version UK
string text
string textDigest
string approvedById FK
}
LISTINGREVIEW {
string id PK
string listingId FK
string versionId FK
int listingRevision
ListingReviewDecision decision
json metadataSnapshot
string metadataDigest
string operatorId FK
}
PRODUCTIONCLAIM {
string id PK
string itemId FK
int sequence
string authority
string principalHash
string requestKey
string payloadDigest
string requirementsDigest
int quantity
int leaseSeconds
datetime expiresAt
}
AUDITEVENT {
string id PK
string relatedId FK
string kind
json payload
datetime createdAt
}
USER ||--o{ SUBMISSION : "creates"
USER ||--o{ ORDER : "places"
USER ||--o{ CHECKOUTQUOTE : "owns"
USER ||--o{ MARKETPLISTING : "authors"
USER ||--o{ ORDERITEM : "author of"
USER ||--o{ DOWNLOADENTITLEMENT : "buys"
USER ||--o{ MARKETPLACESSETTLEMENT : "operates"
USER ||--o{ PRODUCTIONCLAIM : "claims"
SUBMISSION ||--o{ MARKETPLISTING : "registers"
MARKETPLISTING ||--o{ ORDERITEM : "sold through"
ORDER ||--o{ ORDERITEM : "contains"
ORDER ||--|| CHECKOUTQUOTE : "accepts"
ORDER ||--|| MARKETPLACESSETTLEMENT : "settles"
MARKETPLACESSETTLEMENT ||--o{ DOWNLOADENTITLEMENT : "grants"
MARKETPLACESSETTLEMENT ||--o{ FULFILLMENTJOB : "fulfills"
FULFILLMENTJOB ||--o{ FULFILLMENTITEM : "produces"
ORDERITEM ||--o{ DOWNLOADENTITLEMENT : "entitles"
ORDERITEM ||--o{ FULFILLMENTITEM : "fulfills"
ORDERITEM ||--o{ COMMISSIONENTRY : "accrues"
PRICINGPROFILE ||--o{ PRICINGPROFILEVERSION : "has versions"
CHECKOUTQUOTE ||--|| PRICINGPROFILEVERSION : "evaluated against"
MARKETPLISTING ||--|| CATEGORY : "categorized by"
MARKETPLISTING ||--o{ LISTINGREVIEW : "reviewed by"
RIGHTSPOLICY ||--o{ LISTINGREVIEW : "accepted under"
```

**Diagram sources**
- [schema.prisma:186-2196](file://prisma/schema.prisma#L186-L2196)

## Detailed Component Analysis

### Enum-Driven State Machines
The most significant structural change is replacing free-form string columns with native Postgres enums. This applies to:
- User.role
- Submission.mode and Submission.status
- Order.origin, Order.status, Order.paymentState
- OrderItem.format
- PaymentAttempt.status and PaymentEvent.status
- AiBookJob.status and AiBookJob.stage
- RenderJob.status
- MarketplaceListing.status and ListingReview.decision
- PricingProfile.kind and PricingProfile.action
- VaultEntry.status
- PublicationArtifact.kind and PublicMedia.kind
- ReadinessScope and ReadinessPolicyKind

This prevents typos, undeclared values, and inconsistent state spelling at the database level.

**Section sources**
- [schema.prisma:10-184](file://prisma/schema.prisma#L10-L184)

### Marketplace Compatibility Foundation
The marketplace foundation migration introduces:
- OrderOrigin enum and immutable origin protection via trigger
- MarketplaceControl singleton controlling catalog, listings, checkout, and production flags
- MarketplaceControlEvent append-only audit table
- Barrier constraint preventing legacy orders from being treated as marketplace orders before full transition

**Section sources**
- [20261122120000_marketplace_compatibility_foundation/migration.sql:1-81](file://prisma/migrations/20261122120000_marketplace_compatibility_foundation/migration.sql#L1-L81)

### Commercial Listing Registry
The listing registry adds:
- Category with slug validation and enabled flag
- RightsPolicy with version, text, digest, and admin approval
- PublicationPublicMedia with SHA-256, dimensions, content type, and storage key validation
- MarketplaceListing with slug, revision, status, title, description, tags, format enablement, cover/preview media
- RightsAcceptance binding author consent to listing revision and policy
- ListingReview recording administrator decisions and metadata snapshots
- PublicationSafetyState and PublicationSafetyEvent for suspension tracking
- Triggers enforcing draft-only creation, revision progression, disabled listing recovery, qualification checks, and append-only history

**Section sources**
- [20261125120000_commercial_listing_registry/migration.sql:1-223](file://prisma/migrations/20261125120000_commercial_listing_registry/migration.sql#L1-L223)

### Checkout Quotes
CheckoutQuote provides:
- Buyer-scoped quote with input and snapshot digests
- Required link to PricingProfileVersion and MarketplaceControl revision
- Validation of basket lines, products, artifacts, amounts, shipping address, and marketplace availability
- Append-only enforcement and expiry constraints

**Section sources**
- [20261129120000_marketplace_checkout_quotes/migration.sql:1-158](file://prisma/migrations/20261129120000_marketplace_checkout_quotes/migration.sql#L1-L158)

### Sealed Order Items
OrderItem replaces legacy monolithic order totals with:
- Exact version, listing, author, artifact, format, quantity, and pence breakdown
- Sealed pricingSnapshot and productSnapshot
- Unique constraint per order, version, and format
- Header immutability once itemsSealedAt is set
- Quote-to-item matching and total sealing validation

**Section sources**
- [20261130120000_marketplace_sealed_order_items/migration.sql:1-206](file://prisma/migrations/20261130120000_marketplace_sealed_order_items/migration.sql#L1-L206)

### Atomic Settlement and Finance Reservations
MarketplaceSettlement and related tables provide:
- One settlement per marketplace order with source and evidence
- DownloadEntitlement granting digital access per sold item
- FulfillmentJob and FulfillmentItem for physical fulfillment manifests
- CommissionEntry accruals tied to original order terms
- Triggers validating paid marketplace orders, manual vs Stripe settlement evidence, entitlement and fulfillment identity, commission accuracy, and complete settlement state

**Section sources**
- [20261201120000_marketplace_atomic_settlement/migration.sql:1-263](file://prisma/migrations/20261201120000_marketplace_atomic_settlement/migration.sql#L1-L263)

### Purchased Download Audits
PurchasedDownloadRequest and PurchasedDownloadEvent provide:
- Request-level audit with actor, entitlement, artifact, method, and IP hash
- Outcome events with phase ordering and terminal observation rules
- Append-only enforcement and identity validation against entitlements

**Section sources**
- [20261202120000_purchased_download_audits/migration.sql:1-82](file://prisma/migrations/20261202120000_purchased_download_audits/migration.sql#L1-L82)

### Production Lease Reservations
ProductionClaim and ProductionLeaseEvent provide:
- Sequential claims with authority, principal hash, request key, and payload digest
- Lease renewal, release, and clearance events
- Requirements digest based on fulfillment manifest, shipping snapshot, and remaining quantity
- Admin vs integration authority checks and lock ordering

**Section sources**
- [20261215120000_production_lease_reservations/migration.sql:1-165](file://prisma/migrations/20261215120000_production_lease_reservations/migration.sql#L1-L165)

## Dependency Analysis
The expanded schema introduces new dependency chains between commerce, finance, and production systems while preserving legacy print behavior.

```mermaid
graph LR
SCHEMA["schema.prisma"] --> MIGRATIONS["Additive migration SQL"]
MIGRATIONS --> ENUMS["Postgres enums"]
MIGRATIONS --> CONSTRAINTS["Triggers and check constraints"]
ENUMS --> STATE["Type-safe state transitions"]
CONSTRAINTS --> INTEGRITY["Append-only and business invariants"]
MARKETPLISTING["MarketplaceListing"] --> ORDERITEM["OrderItem"]
ORDERITEM --> SETTLEMENT["MarketplaceSettlement"]
SETTLEMENT --> ENTITLEMENT["DownloadEntitlement"]
SETTLEMENT --> FULFILLMENT["FulfillmentJob/FulfillmentItem"]
SETTLEMENT --> COMMISSION["CommissionEntry"]
CHECKOUTQUOTE["CheckoutQuote"] --> ORDER["Order"]
ORDER --> ORDERITEM
PRICING["PricingProfile/PricingProfileVersion"] --> CHECKOUTQUOTE
READINESS["ReadinessPolicy/Manifest/Receipts"] --> CONTROL["MarketplaceControl"]
AI["AiBookJob/RenderJob"] --> SUBMISSION["Submission"]
```

**Diagram sources**
- [schema.prisma:186-2196](file://prisma/schema.prisma#L186-L2196)
- [20261122120000_marketplace_compatibility_foundation/migration.sql:1-81](file://prisma/migrations/20261122120000_marketplace_compatibility_foundation/migration.sql#L1-L81)
- [20261125120000_commercial_listing_registry/migration.sql:1-223](file://prisma/migrations/20261125120000_commercial_listing_registry/migration.sql#L1-L223)
- [20261129120000_marketplace_checkout_quotes/migration.sql:1-158](file://prisma/migrations/20261129120000_marketplace_checkout_quotes/migration.sql#L1-L158)
- [20261130120000_marketplace_sealed_order_items/migration.sql:1-206](file://prisma/migrations/20261130120000_marketplace_sealed_order_items/migration.sql#L1-L206)
- [20261201120000_marketplace_atomic_settlement/migration.sql:1-263](file://prisma/migrations/20261201120000_marketplace_atomic_settlement/migration.sql#L1-L263)

## Performance Considerations
- Enum indexes and lookups benefit from well-defined state sets rather than unbounded string comparisons
- Composite indexes support frequent query patterns:
  - Order.userId, Order.submissionId, Order.status, Order.origin_userId_createdAt
  - MarketplaceListing.authorId_updatedAt, MarketplaceListing_status_createdAt_id, MarketplaceListing_categoryId_status, MarketplaceListing_versionId
  - CheckoutQuote.buyerId_createdAt, CheckoutQuote_profileVersionId, CheckoutQuote_expiresAt
  - OrderItem.versionId, OrderItem_listingId, OrderItem_authorId_createdAt, OrderItem_printArtifactId, OrderItem_readingArtifactId
  - MarketplaceSettlement.orderId, MarketplaceSettlement_operatorId
  - DownloadEntitlement.settlementId, DownloadEntitlement_buyerId_createdAt_id, DownloadEntitlement_versionId, DownloadEntitlement_printArtifactId, DownloadEntitlement_readingArtifactId
  - ProductionClaim.actorId, ProductionLeaseEvent.actorId, ProductionExecutionEvent.actorId
- Append-only event tables grow over time; consider partitioning strategies for high-volume audit tables
- PostgreSQL triggers enforce correctness but add overhead; batch operations should minimize unnecessary updates
- Advisory locks coordinate complex transactions such as checkout quote validation, settlement guards, and production reservations
- JSONB fields store snapshots and evidence efficiently but require careful indexing when queried frequently

## Troubleshooting Guide
- Enum-related errors indicate invalid state values; verify application logic against declared enums
- Marketplace compatibility errors often stem from Order.origin not being MARKETPLACE or legacy barriers still active
- Listing review failures usually involve missing rights acceptance, inactive categories, suspended publications, or mismatched metadata digests
- Checkout quote validation errors commonly relate to expired quotes, changed control revisions, mismatched products/artifacts, or incorrect line totals
- Sealed order errors occur when items do not match the accepted quote, totals disagree, or itemsSealedAt is modified after sealing
- Settlement guard errors indicate missing paid marketplace orders, incorrect Stripe/manual evidence, or incomplete entitlement/fulfillment/commission records
- Download audit errors typically involve wrong entitlement, artifact, method, or terminal observation ordering
- Production reservation errors often involve stale sequences, expired leases, wrong authority, or changing requirements digests

**Section sources**
- [20261122120000_marketplace_compatibility_foundation/migration.sql:13-22](file://prisma/migrations/20261122120000_marketplace_compatibility_foundation/migration.sql#L13-L22)
- [20261125120000_commercial_listing_registry/migration.sql:121-159](file://prisma/migrations/20261125120000_commercial_listing_registry/migration.sql#L121-L159)
- [20261129120000_marketplace_checkout_quotes/migration.sql:33-155](file://prisma/migrations/20261129120000_marketplace_checkout_quotes/migration.sql#L33-L155)
- [20261130120000_marketplace_sealed_order_items/migration.sql:98-203](file://prisma/migrations/20261130120000_marketplace_sealed_order_items/migration.sql#L98-L203)
- [20261201120000_marketplace_atomic_settlement/migration.sql:104-260](file://prisma/migrations/20261201120000_marketplace_atomic_settlement/migration.sql#L104-L260)
- [20261202120000_purchased_download_audits/migration.sql:42-79](file://prisma/migrations/20261202120000_purchased_download_audits/migration.sql#L42-L79)
- [20261215120000_production_lease_reservations/migration.sql:97-160](file://prisma/migrations/20261215120000_production_lease_reservations/migration.sql#L97-L160)

## Conclusion
The Titchybook Creator database has evolved from a simple creator-and-render model into a robust commerce and production platform. Native Postgres enums replace fragile string states, while additive migrations introduce marketplace listings, immutable checkout quotes, sealed order items, atomic settlement, fulfillment, commissions, purchase audits, production reservations, and readiness governance. The result is a schema that preserves legacy print behavior, enforces strict referential integrity, and supports future commercialization without sacrificing data safety or auditability.

## Appendices

### Prisma Schema Definitions (Updated)
- User: id, email (unique), passwordHash, name, role (UserRole), passwordResetToken, passwordResetExpires, createdAt, updatedAt
- Submission: id, userId, mode (SubmissionMode), title, status (SubmissionStatus), pdfS3Key, readingPdfS3Key, artifactManifest, previewS3Key, rejectionReason, editorVersion, revision, submittedAt, templateId, templateVersion, isTemplate, version, publishedAt, aiReady, aiManifest, pinnedTemplate, managedKey, aiGenerated, qaSampled, rootSubmissionId, createdAt, updatedAt
- SubmissionImage: id, submissionId, pageLabel, s3Key, order, originalFilename, mimeType, createdAt
- SubmissionPage: id, submissionId, pageLabel, order, sceneJson, revision, previewS3Key, renderedPageS3Key, createdAt, updatedAt
- Asset: id, userId, s3Key (unique), originalFilename, mimeType, width, height, fileSize, publicationSources, deletedAt, createdAt, updatedAt
- Order: id, origin (OrderOrigin), userId, submissionId, quantity, zone, weightGrams, shippingBand, vaultAddOn, vaultFeeHuf, unitPriceHuf, printCostHuf, handlingCostHuf, shippingCostHuf, discountHuf, totalHuf, currency, quoteSnapshot, expectedMinorAmount, fxRate, quoteAcceptedAt, requestKey, requestDigest, checkoutQuoteId, items, marketplaceSettlement, fulfillmentJob, commissionEntries, itemsSealedAt, billingCountry, shippingSnapshot, licenseSnapshot, status (OrderStatus), pricingConfigVersion, stripeSessionId, paidAt, manualSettlement, paymentState (OrderPaymentState), paymentSummary, paymentHold, paymentRevision, recipientName, line1, line2, city, postalCode, countryCode, phone, fulfilmentHub, couponCode, parentBatchId, notes, vaultEntries, paymentAlerts, paymentAttempts, paymentEvents, refunds, disputeLosses, cancellations, checkoutCancellationRequest, createdAt, updatedAt
- OrderItem: id, orderId, versionId, listingId, authorId, printArtifactId, readingArtifactId, format (OrderItemFormat), quantity, currency, grossPence, netPence, taxPence, eligibleNetPence, commissionPence, pricingSnapshot, productSnapshot, downloadEntitlement, fulfillmentItem, commissionEntries, refundAllocations, disputeLossAllocations, commissionRelease, createdAt
- MarketplaceSettlement: id, orderId (unique), source, operatorId, currency, amountPence, evidence, entitlements, fulfillmentJob, commissionEntries, createdAt
- DownloadEntitlement: id, settlementId, orderItemId (unique), buyerId, versionId, printArtifactId, readingArtifactId, licenseSnapshot, downloadRequests, createdAt
- PurchasedDownloadRequest: id, actorId, requestedEntitlementId, entitlementId, artifactId, kind (PublicationArtifactKind), method, ipHash, events, createdAt
- PurchasedDownloadEvent: id, requestId, outcome, createdAt
- FulfillmentJob: id, settlementId (unique), orderId (unique), manifestVersion, shippingSnapshot, items, downloadRequests, createdAt
- FulfillmentItem: id, jobId, orderItemId (unique), versionId, printArtifactId, quantity, manifest, productionClaims, reprintAuthorizations, downloadRequests, createdAt
- ProductionClaim: id, itemId, sequence, authority, actorId, principalHash, requestKey, payloadDigest, requirementsDigest, quantity, leaseSeconds, expiresAt, createdAt, events, executionEvents
- ProductionLeaseEvent: id, claimId, sequence, kind, authority, actorId, principalHash, requestKey, payloadDigest, leaseSeconds, expiresAt, reason, evidenceReference, reviewedExecutionEventId, reviewedExecutionEvent, createdAt
- ProductionExecutionEvent: id, claimId, sequence, leaseEventSequence, kind, authority, actorId, principalHash, requestKey, payloadDigest, producedQuantity, shippedQuantity, deliveredQuantity, evidenceReference, recoveryReviews, reprintAuthorizations, physicalCommissionReleases, createdAt
- ReprintAuthorization: id, itemId, sequence, versionId, printArtifactId, originalDeliveryEventId, shippingSnapshot, incidentReference, incidentKind, reviewedRequirementsDigest, quantity, actorId, principalHash, requestKey, payloadDigest, reason, evidenceReference, createdAt, claims, closure, downloadRequests
- ReprintClaim: id, authorizationId, sequence, authority, actorId, principalHash, requestKey, payloadDigest, requirementsDigest, quantity, leaseSeconds, expiresAt, createdAt, events, executionEvents
- ReprintLeaseEvent: id, claimId, sequence, kind, authority, actorId, principalHash, requestKey, payloadDigest, leaseSeconds, expiresAt, reason, evidenceReference, reviewedExecutionEventId, reviewedExecutionEvent, createdAt
- ReprintExecutionEvent: id, claimId, sequence, leaseEventSequence, kind, authority, actorId, principalHash, requestKey, payloadDigest, producedQuantity, shippedQuantity, deliveredQuantity, evidenceReference, recoveryReviews, createdAt
- ReprintClosure: id, authorizationId (unique), actorId, principalHash, requestKey, payloadDigest, claimSequence, leaseEventSequence, executionSequence, reason, evidenceReference, createdAt
- CommissionEntry: id, economicKey (unique), settlementId, orderId, orderItemId, authorId, versionId, kind, refundAllocationId, disputeLossAllocationId, eligibility, quantity, eligibleNetPence, commissionRule, amountPence, currency, createdAt
- MarketplaceCancellation: id, orderId, operatorId, requestKey, payloadDigest, reason, kind, priorStatus, refundId, refund, checkoutCancellationId, checkoutCancellationRequest, createdAt
- CheckoutShutdownIncident: id, requestKey (unique), operatorId, reason, providerAccountId, livemode, formats, generation (unique), createdAt, fences, expiryReservations, resumptionRequests
- CheckoutShutdownFence: format (id), incidentGeneration, incident
- CheckoutShutdownExpiryReservation: id, incidentId, attemptId (unique), operatorId, requestKey (unique), sessionId, providerAccountId, livemode, formats, confirmedCount, basisDigest, snapshot, createdAt, runs
- CheckoutShutdownExpiryRun: id, reservationId (unique), operatorId, requestKey (unique), kind, createdAt, events
- CheckoutShutdownExpiryRunEvent: runId (id), phase (id), observation, proofDigest, intentId, expiryResponse, createdAt
- CheckoutShutdownResumptionRequest: id, incidentId, operatorId, requestKey (unique), reason, basisDigest, localCounts, createdAt
- CheckoutCancellationRequest: id, orderId (unique), operatorId, requestKey, payloadDigest, reason, orderRevision, attemptSnapshot, observations, resolution, cancellation, createdAt
- CheckoutCancellationObservation: id, requestId, operatorId, outcome, evidence, createdAt
- CheckoutCancellationResolution: id, requestId (unique), operatorId, outcome, evidence, createdAt
- PaymentAttemptDispatch: id, attemptId, requestDigest, providerAccountId, livemode, initialRequest, result, createdAt
- PaymentAttemptDispatchResult: id, dispatchId (unique), outcome, sessionId, createdAt
- Refund: id, orderId, operatorId, requestKey (unique), payloadDigest, reason, source, currency, amountPence, allocationCount, shippingPence, shippingTaxPence, providerRequest, allocations, resolution, dispatch, cancellation, createdAt
- RefundDispatch: id, refundId (unique), operatorId, idempotencyKey (unique), providerAccountId, livemode, receipt, observations, createdAt
- RefundReceipt: id, dispatchId (unique), operatorId, providerRefundId (unique), evidence, createdAt
- RefundDispatchObservation: id, dispatchId, operatorId, outcome, createdAt
- RefundAllocation: id, refundId, orderItemId, canceledQuantity, grossPence, taxPence, netPence, eligibleNetPence, tierDiscountPence, basketDiscountPence, digitalPromotionPence, commissionPence, commissionEntry
- RefundResolution: id, refundId (unique), status, providerRefundId (unique), operatorId, evidence, createdAt
- DisputeLoss: id, orderId, operatorId, providerDisputeId (unique), payloadDigest, fingerprint, reason, currency, amountPence, allocationCount, shippingPence, shippingTaxPence, evidence, allocations, createdAt
- DisputeLossAllocation: id, lossId, orderItemId, canceledQuantity, grossPence, taxPence, netPence, eligibleNetPence, tierDiscountPence, basketDiscountPence, digitalPromotionPence, commissionPence, commissionEntry
- CommissionPolicy: id, physicalHoldDays, digitalHoldDays, operatorId, evidenceReference, releases, createdAt
- CommissionRelease: id, orderItemId (unique), policyId, operatorId, amountPence, reversedPence, physicalDeliveryEventId, allocations, createdAt
- AuthorPayout: id, authorId, operatorId, requestKey (unique), payloadDigest, currency, amountPence, allocationCount, allocations, observations, resolution, createdAt
- PayoutAllocation: id, payoutId, releaseId, amountPence
- PayoutObservation: id, payoutId, operatorId, explanation, createdAt
- PayoutResolution: id, payoutId (unique), operatorId, status, externalReference (unique), explanation, paidAt, createdAt
- CheckoutQuote: id, orderId, buyerId, profileVersionId, controlRevision, input, inputDigest, snapshot, snapshotDigest, currency, chargePence, evaluatedAt, expiresAt, createdAt
- PricingProfile: id, name, revision, draft, activeVersionId (unique), activeVersion, versions, events, scopeEvents, scopeStates, scenarios, createdAt, updatedAt
- PricingProfileVersion: id, profileId, activeFor, number, sourceRevision, name, configuration, configurationDigest, kind, code, startsAt, endsAt, approvedById, evidenceReference, events, scopeEvents, checkoutQuotes, createdAt
- PricingProfileEvent: id, profileId, revision, action, versionId, actorId, reason, snapshot, activationEvidence, hardLimitOverrideReason, createdAt
- PricingScopeEvent: id, profileId, format, generation, previousEventId, successorEvents, versionId, action, actorId, reason, activationEvidence, hardLimitOverrideReason, state, createdAt
- PricingScopeState: profileId, format, eventId (unique), event
- PricingScopeFence: format (id), revision
- PricingSimulationScenario: id, profileId, name, input, configuration, configurationDigest, createdById, createdAt
- PublicationVersion: id, rootSubmissionId, sourceSubmissionId, sourceRevision, edition, authorId, titleSnapshot, authorNameSnapshot, approvalKind, approvedAt, approvedById, approvalEvidence, renderJobId, renderInput, sourceSnapshot, sourceManifest, printSourceKey, readingSourceKey, sourceDigest, listings, orderItems, downloadEntitlements, fulfillmentItems, reprintAuthorizations, commissionEntries, rightsAcceptances, listingReviews, publicMedia, safetyState, artifacts, sourceReferences, qualification, createdAt
- PublicationArtifact: id, versionId, kind, storageKey (unique), storageVersionId, sha256, byteLength, contentType, pageCount, widthPt, heightPt, printOrderItems, readingOrderItems, printEntitlements, readingEntitlements, downloadRequests, productionDownloadRequests, reprintAuthorizations, fulfillmentItems, createdAt
- PublicationSourceReference: id, versionId, assetId, sourceKey, storageKey (unique), storageVersionId, sha256, byteLength, contentType, createdAt
- PublicationQualification: versionId (id), sourceDigest, printProfile, renderer, qualifiedById, evidenceReference, createdAt
- Category: id, slug (unique), name, enabled, listings
- MarketplaceListing: id, rootSubmissionId (unique), authorId, versionId, slug (unique), revision, status, title, description, categoryId, tags, physicalEnabled, digitalEnabled, coverMediaId, previewMediaId, rightsAcceptances, orderItems, reviews, createdAt, updatedAt
- RightsPolicy: id, version (unique), text, textDigest, approvedById, evidenceReference, createdAt, acceptances
- RightsAcceptance: id, listingId, versionId, listingRevision, metadataDigest, policyId, authorId, acceptedAt, reviews
- ListingReview: id, listingId, versionId, listingRevision, decision, metadataSnapshot, metadataDigest, rightsAcceptanceId, operatorId, reason, createdAt
- PublicationPublicMedia: id, versionId, kind, storageKey (unique), storageVersionId, sha256, byteLength, contentType, width, height, createdById, evidenceReference, createdAt, covers, previews
- PublicationSafetyState: versionId (id), suspended, revision, updatedAt, events
- PublicationSafetyEvent: id, versionId, revision, suspended, operatorId, reason, createdAt
- MarketplaceControl: id (singleton), revision, catalogEnabled, listingsEnabled, checkoutEnabled, productionEnabled, releaseApprovedAt, releaseApprovedById, releaseReference, events, createdAt, updatedAt
- MarketplaceControlEvent: id, controlId, revision, actorId, reason, snapshot, createdAt
- ReadinessAdmissionFence: environmentId, scope, revision
- ReadinessPolicyVersion: id, environmentId, kind, version, content, contentDigest, actorId, reason, createdAt, dependencies
- ReadinessPolicyManifest: id, environmentId, recoveryEpoch, scope, targetDigest, releaseDigest, dependencyDigest, actorId, createdAt, dependencies, challenges, receipts, commercialApprovals, launchApprovals
- ReadinessPolicyDependency: manifestId, kind, policyId, contentDigest, policy
- ReadinessVerificationChallenge: id, manifestId, runId (unique), nonce (unique), generation, registryRevision, verifierIdentity, binding, requestedById, issuedAt, expiresAt, receipt
- ReadinessTechnicalReceipt: id (id), challengeId (unique), manifestId, generation, keyId, verifierIdentity, envelope, receiptDigest (unique), issuedAt, expiresAt, ingestedAt, launchApprovals
- ReadinessCommercialApproval: id, manifestId, actorId, reason, approvedAt, expiresAt, launchApprovals
- ReadinessLaunchApproval: id, manifestId, generation, commercialApprovalId, receiptId, actorId, reason, approvedAt, expiresAt, revocation
- ReadinessRevocation: id, launchApprovalId (unique), actorId, reason, createdAt
- QueueDrainRun: id, queue, startedAt, finishedAt, durationMs, claimed, finished, yielded, errored, createdAt
- RateLimitBucket: bucketKey (id), windowStart, count, expiresAt
- PaymentAlert: id, orderId, kind, message, context, dedupeKey (unique), occurrences, firstSeenAt, lastSeenAt, resolvedAt

**Section sources**
- [schema.prisma:186-2196](file://prisma/schema.prisma#L186-L2196)

### Migration History (Selected Additions)
- Marketplace compatibility foundation: OrderOrigin enum, MarketplaceControl, MarketplaceControlEvent, append-only enforcement
- Commercial listing registry: Category, RightsPolicy, PublicationPublicMedia, MarketplaceListing, RightsAcceptance, ListingReview, PublicationSafetyState, PublicationSafetyEvent
- Checkout quotes: CheckoutQuote with validation against pricing profiles, marketplace control, products, artifacts, and basket lines
- Sealed order items: OrderItem table, header immutability, quote-to-item matching, and order sealing
- Atomic settlement: MarketplaceSettlement, DownloadEntitlement, FulfillmentJob, FulfillmentItem, CommissionEntry with evidence and completeness guards
- Purchased download audits: PurchasedDownloadRequest and PurchasedDownloadEvent with phase and terminal observation rules
- Production lease reservations: ProductionClaim and ProductionLeaseEvent with authority, sequence, lease, and requirements validation

**Section sources**
- [20261122120000_marketplace_compatibility_foundation/migration.sql:1-81](file://prisma/migrations/20261122120000_marketplace_compatibility_foundation/migration.sql#L1-L81)
- [20261125120000_commercial_listing_registry/migration.sql:1-223](file://prisma/migrations/20261125120000_commercial_listing_registry/migration.sql#L1-L223)
- [20261129120000_marketplace_checkout_quotes/migration.sql:1-158](file://prisma/migrations/20261129120000_marketplace_checkout_quotes/migration.sql#L1-L158)
- [20261130120000_marketplace_sealed_order_items/migration.sql:1-206](file://prisma/migrations/20261130120000_marketplace_sealed_order_items/migration.sql#L1-L206)
- [20261201120000_marketplace_atomic_settlement/migration.sql:1-263](file://prisma/migrations/20261201120000_marketplace_atomic_settlement/migration.sql#L1-L263)
- [20261202120000_purchased_download_audits/migration.sql:1-82](file://prisma/migrations/20261202120000_purchased_download_audits/migration.sql#L1-L82)
- [20261215120000_production_lease_reservations/migration.sql:1-165](file://prisma/migrations/20261215120000_production_lease_reservations/migration.sql#L1-L165)

### Data Validation Rules and Business Constraints (Updated)
- Enum enforcement: All state-machine columns must use declared enum values
- Order origin: Origin is immutable after insert and determines which column set is valid
- Listing governance: Listings begin as private drafts; changes require new draft revisions; active listings require pending review, qualification, enabled category, rights acceptance, and no suspension
- Checkout quotes: Must reference a current PricingProfileVersion, match MarketplaceControl revision, contain valid products/artifacts/basket lines, and agree on totals and shipping address
- Sealed orders: Marketplace order headers become immutable after itemsSealedAt; items must exactly match accepted quote lines; totals must seal correctly
- Settlement: Requires sealed paid marketplace orders; Stripe evidence must match PaymentAttempt; manual evidence requires admin and no provider attempts
- Entitlements and fulfillment: Must match exact sold item, purchaser, artifacts, license, quantity, and manifest
- Commissions: Accruals must match original author, sold terms, eligibility, and pricing rule
- Download audits: Requests and outcomes must follow phase ordering and terminal observation rules
- Production reservations: Claims and lease events must follow sequential authority, principal hashes, lease lifetimes, and requirements digests
- Append-only tables: MarketplaceControlEvent, CheckoutQuote, OrderItem, MarketplaceSettlement, DownloadEntitlement, FulfillmentJob, FulfillmentItem, CommissionEntry, PurchasedDownloadRequest, PurchasedDownloadEvent, ProductionClaim, ProductionLeaseEvent, and many others reject updates and deletes via triggers

**Section sources**
- [20261122120000_marketplace_compatibility_foundation/migration.sql:13-22](file://prisma/migrations/20261122120000_marketplace_compatibility_foundation/migration.sql#L13-L22)
- [20261125120000_commercial_listing_registry/migration.sql:121-159](file://prisma/migrations/20261125120000_commercial_listing_registry/migration.sql#L121-L159)
- [20261129120000_marketplace_checkout_quotes/migration.sql:33-155](file://prisma/migrations/20261129120000_marketplace_checkout_quotes/migration.sql#L33-L155)
- [20261130120000_marketplace_sealed_order_items/migration.sql:98-203](file://prisma/migrations/20261130120000_marketplace_sealed_order_items/migration.sql#L98-L203)
- [20261201120000_marketplace_atomic_settlement/migration.sql:104-260](file://prisma/migrations/20261201120000_marketplace_atomic_settlement/migration.sql#L104-L260)
- [20261202120000_purchased_download_audits/migration.sql:42-79](file://prisma/migrations/20261202120000_purchased_download_audits/migration.sql#L42-L79)
- [20261215120000_production_lease_reservations/migration.sql:97-160](file://prisma/migrations/20261215120000_production_lease_reservations/migration.sql#L97-L160)

### Referential Integrity (Updated)
- Foreign keys consistently use RESTRICT or SET NULL where appropriate to preserve historical evidence
- Unique constraints protect identities:
  - User.email, Asset.s3Key
  - MarketplaceListing.rootSubmissionId, MarketplaceListing.slug
  - CheckoutQuote.checkoutQuoteId
  - OrderItem.orderId_versionId_format
  - MarketplaceSettlement.orderId
  - DownloadEntitlement.orderItemId
  - FulfillmentJob.settlementId, FulfillmentJob.orderId
  - FulfillmentItem.orderItemId
  - CommissionEntry.economicKey
  - ProductionClaim.itemId_sequence, ProductionClaim.itemId_principalHash_requestKey
  - ProductionLeaseEvent.claimId_sequence, ProductionLeaseEvent.claimId_principalHash_requestKey
- Append-only triggers prevent mutation of audit and commerce history
- Check constraints enforce numeric ranges, JSON structure, SHA-256 digests, and business invariants

**Section sources**
- [schema.prisma:470-508](file://prisma/schema.prisma#L470-L508)
- [schema.prisma:512-553](file://prisma/schema.prisma#L512-L553)
- [schema.prisma:586-619](file://prisma/schema.prisma#L586-L619)
- [schema.prisma:622-830](file://prisma/schema.prisma#L622-L830)
- [20261122120000_marketplace_compatibility_foundation/migration.sql:24-80](file://prisma/migrations/20261122120000_marketplace_compatibility_foundation/migration.sql#L24-L80)
- [20261125120000_commercial_listing_registry/migration.sql:42-223](file://prisma/migrations/20261125120000_commercial_listing_registry/migration.sql#L42-L223)
- [20261130120000_marketplace_sealed_order_items/migration.sql:63-206](file://prisma/migrations/20261130120000_marketplace_sealed_order_items/migration.sql#L63-L206)
- [20261201120000_marketplace_atomic_settlement/migration.sql:5-263](file://prisma/migrations/20261201120000_marketplace_atomic_settlement/migration.sql#L5-L263)
- [20261202120000_purchased_download_audits/migration.sql:4-82](file://prisma/migrations/20261202120000_purchased_download_audits/migration.sql#L4-L82)
- [20261215120000_production_lease_reservations/migration.sql:4-165](file://prisma/migrations/20261215120000_production_lease_reservations/migration.sql#L4-L165)

### Indexing Strategies (Updated)
- Primary and unique indexes protect core identities and business keys
- Composite indexes optimize common queries:
  - Order.origin_userId_createdAt for mixed-origin reporting
  - MarketplaceListing.authorId_updatedAt, status_createdAt_id, categoryId_status, versionId
  - CheckoutQuote.buyerId_createdAt, profileVersionId, expiresAt
  - OrderItem.versionId, listingId, authorId_createdAt, printArtifactId, readingArtifactId
  - MarketplaceSettlement.operatorId
  - DownloadEntitlement.buyerId_createdAt_id, versionId, printArtifactId, readingArtifactId
  - ProductionClaim.actorId, ProductionLeaseEvent.actorId, ProductionExecutionEvent.actorId
- Event tables benefit from actorId_createdAt and relatedId indexes for timeline queries
- Consider partitioning large append-only tables by createdAt or related entity for long-term performance

**Section sources**
- [schema.prisma:318-322](file://prisma/schema.prisma#L318-L322)
- [schema.prisma:461-466](file://prisma/schema.prisma#L461-L466)
- [schema.prisma:502-508](file://prisma/schema.prisma#L502-L508)
- [schema.prisma:527-553](file://prisma/schema.prisma#L527-L553)
- [schema.prisma:616-619](file://prisma/schema.prisma#L616-L619)
- [schema.prisma:643-698](file://prisma/schema.prisma#L643-L698)
- [schema.prisma:729-736](file://prisma/schema.prisma#L729-L736)
- [schema.prisma:757-760](file://prisma/schema.prisma#L757-L760)
- [schema.prisma:782-786](file://prisma/schema.prisma#L782-L786)
- [schema.prisma:808-811](file://prisma/schema.prisma#L808-L811)
- [schema.prisma:854-859](file://prisma/schema.prisma#L854-L859)
- [schema.prisma:899-904](file://prisma/schema.prisma#L899-L904)
- [schema.prisma:1650-1656](file://prisma/schema.prisma#L1650-L1656)
- [schema.prisma:1370-1373](file://prisma/schema.prisma#L1370-L1373)