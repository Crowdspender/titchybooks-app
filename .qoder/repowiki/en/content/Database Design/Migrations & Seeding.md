# Migrations & Seeding

<cite>
**Referenced Files in This Document**
- [schema.prisma](file://prisma/schema.prisma)
- [20260601062824_init/migration.sql](file://prisma/migrations/20260601062824_init/migration.sql)
- [20261125120000_commercial_listing_registry/migration.sql](file://prisma/migrations/20261125120000_commercial_listing_registry/migration.sql)
- [20261127120000_marketplace_pricing_profiles/migration.sql](file://prisma/migrations/20261127120000_marketplace_pricing_profiles/migration.sql)
- [20261129120000_marketplace_checkout_quotes/migration.sql](file://prisma/migrations/20261129120000_marketplace_checkout_quotes/migration.sql)
- [20261201120000_marketplace_atomic_settlement/migration.sql](file://prisma/migrations/20261201120000_marketplace_atomic_settlement/migration.sql)
- [20261203120000_marketplace_finance_reservations/migration.sql](file://prisma/migrations/20261203120000_marketplace_finance_reservations/migration.sql)
- [20261206120000_refund_provider_dispatch/migration.sql](file://prisma/migrations/20261206120000_refund_provider_dispatch/migration.sql)
- [20261210120000_marketplace_cancellation_intents/migration.sql](file://prisma/migrations/20261210120000_marketplace_cancellation_intents/migration.sql)
- [20261228120000_checkout_shutdown_fences/migration.sql](file://prisma/migrations/20261228120000_checkout_shutdown_fences/migration.sql)
- [20261222120000_rights_acceptance_metadata_binding/migration.sql](file://prisma/migrations/20261222120000_rights_acceptance_metadata_binding/migration.sql)
- [20270102000000_publication_descriptor_fences/migration.sql](file://prisma/migrations/20270102000000_publication_descriptor_fences/migration.sql)
- [20270103010000_canonical_json_column_qualification/migration.sql](file://prisma/migrations/20270103010000_canonical_json_column_qualification/migration.sql)
- [20270103020000_finance_completion_column_qualification/migration.sql](file://prisma/migrations/20270103020000_finance_completion_column_qualification/migration.sql)
- [20270103030000_quote_evaluated_at_skew_tolerance/migration.sql](file://prisma/migrations/20270103030000_quote_evaluated_at_skew_tolerance/migration.sql)
- [20270103040000_readiness_ingestion_clock_timestamp/migration.sql](file://prisma/migrations/20270103040000_readiness_ingestion_clock_timestamp/migration.sql)
- [20270103050000_scoped_declaration_dual_timepoint/migration.sql](file://prisma/migrations/20270103050000_scoped_declaration_dual_timepoint/migration.sql)
- [20270103060000_accepted_header_user_immutability/migration.sql](file://prisma/migrations/20270103060000_accepted_header_user_immutability/migration.sql)
- [20270103070000_checkout_shutdown_expiry_run_guards/migration.sql](file://prisma/migrations/20270103070000_checkout_shutdown_expiry_run_guards/migration.sql)
- [seed.ts](file://prisma/seed.ts)
- [migration_lock.toml](file://prisma/migrations/migration_lock.toml)
- [prisma.ts](file://src/lib/prisma.ts)
- [package.json](file://package.json)
</cite>

## Update Summary

**Changes Made**

- Added comprehensive coverage of nine new advanced database migrations focusing
  on data integrity and operational safety
- Documented rights acceptance metadata binding with exact draft verification
- Added publication descriptor fences with immutable version protection
- Included canonical JSON column qualification for deterministic serialization
- Enhanced finance completion column qualification with atomic conservation
  checks
- Updated quote evaluation with skew tolerance for clock synchronization
- Added readiness ingestion clock timestamp improvements
- Documented scoped declaration dual timepoint validation
- Enhanced accepted header user immutability protections
- Added checkout shutdown expiry run guards with enhanced trigger logic
- Updated migration timeline to include January 2027 enhancements

## Table of Contents

1. [Introduction](#introduction)
2. [Project Structure](#project-structure)
3. [Core Components](#core-components)
4. [Architecture Overview](#architecture-overview)
5. [Detailed Component Analysis](#detailed-component-analysis)
6. [Migration Evolution Timeline](#migration-evolution-timeline)
7. [Financial Operations Framework](#financial-operations-framework)
8. [Marketplace Commercial Registry](#marketplace-commercial-registry)
9. [Checkout and Cancellation Systems](#checkout-and-cancellation-systems)
10. [Advanced Data Integrity Enhancements](#advanced-data-integrity-enhancements)
11. [Dependency Analysis](#dependency-analysis)
12. [Performance Considerations](#performance-considerations)
13. [Troubleshooting Guide](#troubleshooting-guide)
14. [Conclusion](#conclusion)
15. [Appendices](#appendices)

## Introduction

This document explains Titchybook Creator's comprehensive database migration and
seeding processes. The system has evolved from a simple submission platform to a
full-featured commercial marketplace with sophisticated financial operations,
refund processing, commission management, and operational safeguards. It covers
the complete migration history, Prisma's schema versioning, extensive seeding
capabilities, and operational guidance for development, staging, and production
environments.

The system now includes nine additional advanced migrations that enhance data
integrity, provide stronger operational guarantees, and improve the robustness
of marketplace operations through enhanced trigger guards and validation
mechanisms.

## Project Structure

The database-related assets live under the prisma directory with extensive
migration history:

- schema.prisma defines the comprehensive Prisma data model with 50+ tables
  covering users, submissions, marketplace listings, orders, settlements,
  financial operations, and operational controls
- migrations/ contains 59+ timestamped migration files documenting the evolution
  from basic user/submission tables to a complete marketplace ecosystem with
  advanced integrity constraints
- seed.ts provides comprehensive initialization including admin users, pricing
  configurations, and starter templates
- migration_lock.toml tracks PostgreSQL as the database provider
- src/lib/prisma.ts exposes a singleton PrismaClient instance used across the
  application
- package.json configures Prisma generation and seeding commands

```mermaid
graph TB
subgraph "Prisma Layer"
A["schema.prisma"]
B["migrations/ (59+ files)"]
C["seed.ts"]
D["migration_lock.toml"]
end
subgraph "Application Layer"
E["src/lib/prisma.ts"]
F["src/lib/marketplace/*"]
G["src/lib/orders/*"]
H["src/lib/pricing/*"]
end
subgraph "Package Config"
I["package.json"]
end
A --> B
A --> E
C --> E
I --> C
D --> B
```

**Diagram sources**

- [schema.prisma:1-8](file://prisma/schema.prisma#L1-L8)
- [seed.ts:1-108](file://prisma/seed.ts#L1-L108)
- [migration_lock.toml:1-3](file://prisma/migrations/migration_lock.toml#L1-L3)
- [package.json:53-55](file://package.json#L53-L55)

**Section sources**

- [schema.prisma:1-8](file://prisma/schema.prisma#L1-L8)
- [seed.ts:1-108](file://prisma/seed.ts#L1-L108)
- [migration_lock.toml:1-3](file://prisma/migrations/migration_lock.toml#L1-L3)
- [package.json:53-55](file://package.json#L53-L55)

## Core Components

- **Initial Foundation**: Basic User, Submission, and SubmissionImage tables
  with PostgreSQL provider
- **Commercial Marketplace**: Complete listing registry with categories, rights
  policies, public media, and review workflows
- **Pricing System**: Sophisticated pricing profiles with standard, automatic,
  and code-based pricing strategies
- **Order Settlement**: Atomic settlement records with immutable evidence and
  entitlement tracking
- **Financial Operations**: Comprehensive refund processing, commission
  management, author payouts, and dispute accounting
- **Operational Safeguards**: Checkout shutdown fencing, cancellation intents,
  and recovery mechanisms
- **Advanced Integrity Controls**: Rights acceptance metadata binding,
  publication descriptor fences, canonical JSON serialization, and enhanced
  trigger guards
- **Seeding System**: Multi-phase initialization including admin users, pricing
  configurations, and starter templates

**Section sources**

- [20260601062824_init/migration.sql:1-45](file://prisma/migrations/20260601062824_init/migration.sql#L1-L45)
- [20261125120000_commercial_listing_registry/migration.sql:1-223](file://prisma/migrations/20261125120000_commercial_listing_registry/migration.sql#L1-L223)
- [20261127120000_marketplace_pricing_profiles/migration.sql:1-209](file://prisma/migrations/20261127120000_marketplace_pricing_profiles/migration.sql#L1-L209)
- [20261203120000_marketplace_finance_reservations/migration.sql:1-386](file://prisma/migrations/20261203120000_marketplace_finance_reservations/migration.sql#L1-L386)

## Architecture Overview

The migration and seeding pipeline connects Prisma's declarative schema to the
runtime PostgreSQL client and comprehensive seed script, supporting a complex
marketplace ecosystem with advanced integrity controls.

```mermaid
sequenceDiagram
participant Dev as "Developer"
participant PrismaCLI as "Prisma CLI"
participant Schema as "schema.prisma"
participant MigrSQL as "59+ Migration SQL Files"
participant DB as "PostgreSQL DB"
participant Seed as "seed.ts"
participant App as "Prisma Client"
Dev->>PrismaCLI : "prisma migrate dev"
PrismaCLI->>Schema : "Read model and datasource"
PrismaCLI->>MigrSQL : "Apply sequential migrations"
PrismaCLI->>DB : "Execute migration transactions"
Dev->>Seed : "npx tsx prisma/seed.ts"
Seed->>App : "Connect PrismaClient"
Seed->>DB : "Create admin user + pricing config + templates"
App->>DB : "Runtime queries with marketplace context"
```

**Diagram sources**

- [schema.prisma:1-8](file://prisma/schema.prisma#L1-L8)
- [seed.ts:1-108](file://prisma/seed.ts#L1-L108)
- [package.json:53-55](file://package.json#L53-L55)

## Detailed Component Analysis

### Initial Foundation Migration

The foundation migration establishes the core User, Submission, and
SubmissionImage tables with PostgreSQL-specific features:

- User: Unique email, default role, timestamps, password reset fields
- Submission: Foreign key to User, default status, PDF S3 keys, revision
  tracking
- SubmissionImage: Foreign key to Submission with cascade delete, ordering and
  metadata

**Updated** The initial migration now uses PostgreSQL instead of SQLite,
enabling advanced features like JSONB, constraints, and triggers.

**Section sources**

- [20260601062824_init/migration.sql:1-45](file://prisma/migrations/20260601062824_init/migration.sql#L1-L45)

### Commercial Listing Registry

The commercial listing registry creates the foundation for marketplace
operations with comprehensive validation:

- Category: Product categorization with slug validation
- RightsPolicy: Legal policy management with approval workflow
- PublicationPublicMedia: Cover and preview media with integrity checks
- MarketplaceListing: Main listing table with status workflow and review system
- RightsAcceptance: Author consent tracking with metadata digests
- ListingReview: Administrative review decisions with audit trails
- PublicationSafetyState: Safety hold management with revision control

```mermaid
erDiagram
MARKETPLACE_LISTING {
string id PK
string rootSubmissionId FK
string authorId FK
string versionId FK
string slug UK
int revision
string status
string title
string description
}
RIGHTS_POLICY {
string id PK
string version UK
string text
string textDigest
string approvedById FK
string evidenceReference
}
RIGHTS_ACCEPTANCE {
string id PK
string listingId FK
string versionId FK
int listingRevision
string metadataDigest
string policyId FK
string authorId FK
datetime acceptedAt
}
LISTING_REVIEW {
string id PK
string listingId FK
string versionId FK
int listingRevision
string decision
jsonb metadataSnapshot
string metadataDigest
string operatorId FK
string reason
}
```

**Diagram sources**

- [20261125120000_commercial_listing_registry/migration.sql:42-97](file://prisma/migrations/20261125120000_commercial_listing_registry/migration.sql#L42-L97)

**Section sources**

- [20261125120000_commercial_listing_registry/migration.sql:1-223](file://prisma/migrations/20261125120000_commercial_listing_registry/migration.sql#L1-L223)

### Pricing Profiles System

The pricing profiles system enables sophisticated pricing strategies with strict
validation:

- PricingProfile: Profile management with draft/active states
- PricingProfileVersion: Immutable versions with configuration snapshots
- PricingProfileEvent: Audit trail for all profile changes
- PricingSimulationScenario: Test scenarios for pricing calculations

Key features include standard, automatic, and code-based pricing kinds with
conflict detection and mandatory fallback requirements.

**Section sources**

- [20261127120000_marketplace_pricing_profiles/migration.sql:1-209](file://prisma/migrations/20261127120000_marketplace_pricing_profiles/migration.sql#L1-L209)

### Checkout Quotes System

The checkout quotes system provides immutable price quotations with
comprehensive validation:

- CheckoutQuote: Price quotations with input/snapshot digests
- Extensive validation ensuring quote consistency with active pricing profiles
- Basket line item validation with unique publication editions and formats
- Commission eligibility enforcement based on buyer identity

**Section sources**

- [20261129120000_marketplace_checkout_quotes/migration.sql:1-158](file://prisma/migrations/20261129120000_marketplace_checkout_quotes/migration.sql#L1-L158)

### Atomic Settlement Framework

The atomic settlement framework ensures complete order fulfillment with
immutable evidence:

- MarketplaceSettlement: Immutable settlement records with source tracking
- DownloadEntitlement: Digital download permissions with artifact references
- FulfillmentJob: Physical fulfillment tracking with manifest versions
- FulfillmentItem: Individual item fulfillment with quantity tracking
- CommissionEntry: Author commission tracking with accrual/reversal support

**Section sources**

- [20261201120000_marketplace_atomic_settlement/migration.sql:1-263](file://prisma/migrations/20261201120000_marketplace_atomic_settlement/migration.sql#L1-L263)

### Financial Operations Framework

The financial operations framework handles refunds, commissions, and author
payouts:

- Refund: Refund reservations with allocation tracking
- RefundAllocation: Item-level refund allocations with tax/discount calculations
- RefundResolution: Provider resolution tracking with evidence
- CommissionPolicy: Hold period policies for different product types
- CommissionRelease: Commission release events with reversal tracking
- AuthorPayout: Author payout reservations with allocation management
- PayoutAllocation: Individual payout allocations with balance tracking
- PayoutObservation/PayoutResolution: Payout lifecycle tracking

**Section sources**

- [20261203120000_marketplace_finance_reservations/migration.sql:1-386](file://prisma/migrations/20261203120000_marketplace_finance_reservations/migration.sql#L1-L386)

### Refund Provider Dispatch

The refund provider dispatch system manages external payment processor
interactions:

- RefundDispatch: Idempotent refund requests to providers
- RefundReceipt: Provider response receipts with evidence preservation
- RefundDispatchObservation: Outcome tracking for failed or ambiguous cases

**Section sources**

- [20261206120000_refund_provider_dispatch/migration.sql:1-88](file://prisma/migrations/20261206120000_refund_provider_dispatch/migration.sql#L1-L88)

### Cancellation Intent System

The cancellation intent system provides safe order cancellation with provider
coordination:

- MarketplaceCancellation: Cancellation intents with prior status tracking
- Unpaid cancellation safety checks preventing provider conflicts
- Paid cancellation requiring associated refund reservations
- Payment attempt protection preventing state conflicts

**Section sources**

- [20261210120000_marketplace_cancellation_intents/migration.sql:1-124](file://prisma/migrations/20261210120000_marketplace_cancellation_intents/migration.sql#L1-L124)

### Checkout Shutdown Fencing

The checkout shutdown fencing system enables emergency sales channel suspension:

- CheckoutShutdownIncident: Incident records with format targeting
- CheckoutShutdownFence: Per-format suspension state derived from incidents
- Comprehensive guards preventing checkout during suspension periods
- Advisory locking for concurrent access safety

**Section sources**

- [20261228120000_checkout_shutdown_fences/migration.sql:1-160](file://prisma/migrations/20261228120000_checkout_shutdown_fences/migration.sql#L1-L160)

## Advanced Data Integrity Enhancements

### Rights Acceptance Metadata Binding

The rights acceptance metadata binding ensures that author consent is bound to
the exact locked draft at the database boundary. The `check_listing_evidence`
function validates that:

- Evidence matches the current listing revision exactly
- Only the author may consent to their own draft
- Rights acceptance must match the exact draft metadata digest
- Administrative reviews require exact metadata snapshots and proper
  authorization

```mermaid
flowchart TD
A[New RightsAcceptance] --> B{Check Listing Evidence}
B --> C{Is RightsAcceptance?}
C --> |Yes| D[Verify Author Identity]
C --> |No| E[Verify Admin Role]
D --> F[Validate Metadata Digest]
E --> G[Validate Metadata Snapshot]
F --> H[Check Draft Status]
G --> I[Check Pending Review Status]
H --> J[Allow Insert]
I --> J
```

**Diagram sources**

- [20261222120000_rights_acceptance_metadata_binding/migration.sql:6-26](file://prisma/migrations/20261222120000_rights_acceptance_metadata_binding/migration.sql#L6-L26)

**Section sources**

- [20261222120000_rights_acceptance_metadata_binding/migration.sql:1-29](file://prisma/migrations/20261222120000_rights_acceptance_metadata_binding/migration.sql#L1-L29)

### Publication Descriptor Fences

The publication descriptor fences system ensures that descriptor writes and
qualification updates occur atomically within the same transaction. Key features
include:

- Immutable publication versions with descriptor revision tracking
- Advisory locking to prevent race conditions between descriptor and
  qualification operations
- Validation that publication identity matches approved source revisions
- Protection against modifications to qualified publication descriptors

**Section sources**

- [20270102000000_publication_descriptor_fences/migration.sql:1-65](file://prisma/migrations/20270102000000_publication_descriptor_fences/migration.sql#L1-L65)

### Canonical JSON Column Qualification

The canonical JSON column qualification introduces the
`marketplace_canonical_json` PostgreSQL function for deterministic JSON
serialization:

- Recursive JSONB traversal with consistent key ordering
- Array element ordering by ordinal position
- Object key sorting using COLLATE "C" for deterministic output
- Support for nested objects and arrays with consistent serialization

**Section sources**

- [20270103010000_canonical_json_column_qualification/migration.sql:1-19](file://prisma/migrations/20270103010000_canonical_json_column_qualification/migration.sql#L1-L19)

### Finance Completion Column Qualification

The finance completion column qualification enforces atomic conservation of
financial records through the `require_marketplace_finance_complete` trigger:

- Validates that refund amounts equal sum of shipping plus allocations
- Ensures allocation counts match expected totals
- Verifies atomic reversal postings for completed refunds
- Checks payout reservation completeness and allocation consistency

**Section sources**

- [20270103020000_finance_completion_column_qualification/migration.sql:1-26](file://prisma/migrations/20270103020000_finance_completion_column_qualification/migration.sql#L1-L26)

### Quote Evaluation Skew Tolerance

The quote evaluation skew tolerance addresses clock synchronization issues
between application servers and PostgreSQL:

- Allows 5-second producer clock skew for `evaluatedAt` timestamps
- Maintains strict comparison for expiration bounds
- Uses advisory locking to coordinate with asset/listing mutation fences
- Preserves quote validity while accommodating minor clock differences

**Section sources**

- [20270103030000_quote_evaluated_at_skew_tolerance/migration.sql:1-134](file://prisma/migrations/20270103030000_quote_evaluated_at_skew_tolerance/migration.sql#L1-L134)

### Readiness Ingestion Clock Timestamp

The readiness ingestion clock timestamp improves timing accuracy for technical
receipt ingestion:

- Changes default from `CURRENT_TIMESTAMP` to `clock_timestamp()` for real-time
  sampling
- Renames local variable from `current_role` to `actor_role` to avoid reserved
  keyword conflicts
- Maintains administrator role validation with improved naming clarity

**Section sources**

- [20270103040000_readiness_ingestion_clock_timestamp/migration.sql:1-23](file://prisma/migrations/20270103040000_readiness_ingestion_clock_timestamp/migration.sql#L1-L23)

### Scoped Declaration Dual Timepoint

The scoped declaration dual timepoint validation ensures pricing declarations
remain valid at both evaluation and issuance times:

- Rechecks selected pricing versions at both `quoted_at` and post-lock
  `checked_at` timestamps
- Validates that declarations win selection criteria at both timepoints
- Handles schedule changes that occur while waiting for configuration locks
- Prevents stale declarations from being applied after lock acquisition

**Section sources**

- [20270103050000_scoped_declaration_dual_timepoint/migration.sql:1-59](file://prisma/migrations/20270103050000_scoped_declaration_dual_timepoint/migration.sql#L1-L59)

### Accepted Header User Immutability

The accepted header user immutability enhancement strengthens marketplace order
protection:

- Adds `userId` comparison to sealed accepted-header guards
- Prevents reassignment of sealed marketplace orders between buyers
- Maintains comprehensive validation of quote matching, billing country, and
  snapshot integrity
- Enforces immutability of accepted headers once items are sealed

**Section sources**

- [20270103060000_accepted_header_user_immutability/migration.sql:1-56](file://prisma/migrations/20270103060000_accepted_header_user_immutability/migration.sql#L1-L56)

### Checkout Shutdown Expiry Run Guards

The checkout shutdown expiry run guards replace index-based uniqueness with
comprehensive trigger logic:

- Eliminates partial unique index restrictions that prevented retry scenarios
- Implements one-write rule: no new execution while prior one is unfinished,
  none once dispatched
- Validates reservation existence and active incident requirements
- Enforces unchanged selection requirements for executions
- Provides recovery path only when retained executions exist

**Section sources**

- [20270103070000_checkout_shutdown_expiry_run_guards/migration.sql:1-41](file://prisma/migrations/20270103070000_checkout_shutdown_expiry_run_guards/migration.sql#L1-L41)

## Migration Evolution Timeline

The system has evolved through distinct phases with continuous enhancement of
data integrity and operational safety:

**Phase 1 - Foundation (June 2026)**

- Basic user management and submission handling
- PostgreSQL provider setup replacing SQLite

**Phase 2 - Business Logic Enhancement (September-October 2026)**

- Durable queue and revision tracking
- AI book job processing
- Rate limiting and vault storage
- Order payment field enhancements

**Phase 3 - Marketplace Foundation (November 2026)**

- Commercial listing registry with review workflows
- Pricing profiles and simulation scenarios
- Checkout quotes with basket validation
- Atomic settlement framework

**Phase 4 - Financial Operations (December 2026)**

- Comprehensive refund processing
- Commission management and author payouts
- Dispute loss accounting
- External refund accounting
- Cancellation intent handling

**Phase 5 - Operational Safeguards (Late December 2026)**

- Checkout shutdown fencing
- Production execution evidence
- Readiness admission fences
- Scoped pricing activation

**Phase 6 - Advanced Integrity Controls (January 2027)**

- Rights acceptance metadata binding with exact draft verification
- Publication descriptor fences with immutable version protection
- Canonical JSON column qualification for deterministic serialization
- Finance completion column qualification with atomic conservation checks
- Quote evaluation skew tolerance for clock synchronization
- Readiness ingestion clock timestamp improvements
- Scoped declaration dual timepoint validation
- Accepted header user immutability protections
- Checkout shutdown expiry run guards with enhanced trigger logic

**Section sources**

- [20260601062824_init/migration.sql:1-45](file://prisma/migrations/20260601062824_init/migration.sql#L1-L45)
- [20261125120000_commercial_listing_registry/migration.sql:1-223](file://prisma/migrations/20261125120000_commercial_listing_registry/migration.sql#L1-L223)
- [20261203120000_marketplace_finance_reservations/migration.sql:1-386](file://prisma/migrations/20261203120000_marketplace_finance_reservations/migration.sql#L1-L386)
- [20261228120000_checkout_shutdown_fences/migration.sql:1-160](file://prisma/migrations/20261228120000_checkout_shutdown_fences/migration.sql#L1-L160)
- [20261222120000_rights_acceptance_metadata_binding/migration.sql:1-29](file://prisma/migrations/20261222120000_rights_acceptance_metadata_binding/migration.sql#L1-L29)
- [20270102000000_publication_descriptor_fences/migration.sql:1-65](file://prisma/migrations/20270102000000_publication_descriptor_fences/migration.sql#L1-L65)
- [20270103010000_canonical_json_column_qualification/migration.sql:1-19](file://prisma/migrations/20270103010000_canonical_json_column_qualification/migration.sql#L1-L19)
- [20270103020000_finance_completion_column_qualification/migration.sql:1-26](file://prisma/migrations/20270103020000_finance_completion_column_qualification/migration.sql#L1-L26)
- [20270103030000_quote_evaluated_at_skew_tolerance/migration.sql:1-134](file://prisma/migrations/20270103030000_quote_evaluated_at_skew_tolerance/migration.sql#L1-L134)
- [20270103040000_readiness_ingestion_clock_timestamp/migration.sql:1-23](file://prisma/migrations/20270103040000_readiness_ingestion_clock_timestamp/migration.sql#L1-L23)
- [20270103050000_scoped_declaration_dual_timepoint/migration.sql:1-59](file://prisma/migrations/20270103050000_scoped_declaration_dual_timepoint/migration.sql#L1-L59)
- [20270103060000_accepted_header_user_immutability/migration.sql:1-56](file://prisma/migrations/20270103060000_accepted_header_user_immutability/migration.sql#L1-L56)
- [20270103070000_checkout_shutdown_expiry_run_guards/migration.sql:1-41](file://prisma/migrations/20270103070000_checkout_shutdown_expiry_run_guards/migration.sql#L1-L41)

## Financial Operations Framework

The financial operations system provides comprehensive monetary transaction
handling with enhanced integrity controls:

### Refund Processing Pipeline

1. **Refund Reservation**: Creates immutable refund request with shipping cost
   preservation
2. **Allocation Management**: Distributes refund amounts across order items with
   tax calculations
3. **Provider Dispatch**: Sends idempotent requests to payment processors
4. **Resolution Tracking**: Records successful/failed outcomes with evidence

### Commission Management

- **Accrual Tracking**: Records author commission eligibility per order item
- **Hold Periods**: Enforces digital vs physical hold periods before release
- **Reversal Support**: Handles commission reversals for refunds and disputes
- **Release Validation**: Ensures clean payment state and no outstanding refunds

### Author Payout System

- **Balance Calculation**: Computes available commission balances considering
  holds and refunds
- **Allocation Management**: Reserves specific amounts for individual payouts
- **External Resolution**: Tracks payout completion with external references
- **Observation Logging**: Maintains audit trail for payout decisions

**Section sources**

- [20261203120000_marketplace_finance_reservations/migration.sql:1-386](file://prisma/migrations/20261203120000_marketplace_finance_reservations/migration.sql#L1-L386)

## Marketplace Commercial Registry

The commercial registry establishes the foundation for marketplace operations
with enhanced integrity controls:

### Listing Lifecycle Management

- **Draft State**: Private editing with revision control
- **Pending Review**: Requires administrative approval with exact metadata
  matching
- **Active State**: Publicly visible with qualification requirements
- **Safety Holds**: Suspension capability with retained audit evidence

### Rights and Compliance

- **Rights Policies**: Versioned legal documents with approval workflow
- **Author Consent**: Metadata digest verification for each listing revision
- **Category Management**: Product categorization with enabled/disabled states
- **Public Media**: Cover and preview images with integrity validation

### Review Workflow

- **Administrative Approval**: Manual review with reason logging
- **Decision Tracking**: Approve, reject, disable, or return to draft decisions
- **Metadata Snapshots**: Exact copies of listing state at time of review
- **Evidence Preservation**: Immutable audit trail for all decisions

**Section sources**

- [20261125120000_commercial_listing_registry/migration.sql:1-223](file://prisma/migrations/20261125120000_commercial_listing_registry/migration.sql#L1-L223)

## Checkout and Cancellation Systems

The checkout and cancellation systems provide robust purchase flow management
with enhanced validation:

### Quote Validation Pipeline

1. **Pricing Profile Verification**: Ensures quote uses current active pricing
2. **Basket Line Validation**: Verifies unique publication editions and formats
3. **Product Identity Checks**: Validates artifacts, quantities, and authorship
4. **Commission Eligibility**: Enforces self-purchase rules and commission
   calculations
5. **Total Consistency**: Ensures header totals match line item calculations

### Cancellation Safety Mechanisms

- **Unpaid Cancellation**: Safe closure only when no provider requests started
- **Paid Cancellation**: Requires associated refund reservation with itemized
  allocations
- **Payment Attempt Protection**: Prevents modifications to cancelled order
  attempts
- **Atomic Commitment**: Ensures cancellation intent and order status change
  together

### Shutdown Fencing System

- **Format Targeting**: Can suspend digital-only, physical-only, or both
  channels
- **Incident Tracking**: Maintains audit trail of suspension decisions
- **Advisory Locking**: Prevents race conditions during cutover operations
- **Comprehensive Guards**: Applied to quotes, orders, payment attempts, and
  dispatches

**Section sources**

- [20261129120000_marketplace_checkout_quotes/migration.sql:1-158](file://prisma/migrations/20261129120000_marketplace_checkout_quotes/migration.sql#L1-L158)
- [20261210120000_marketplace_cancellation_intents/migration.sql:1-124](file://prisma/migrations/20261210120000_marketplace_cancellation_intents/migration.sql#L1-L124)
- [20261228120000_checkout_shutdown_fences/migration.sql:1-160](file://prisma/migrations/20261228120000_checkout_shutdown_fences/migration.sql#L1-L160)

## Dependency Analysis

The system has complex interdependencies between components with enhanced
integrity controls:

```mermaid
graph LR
Schema["schema.prisma"] --> CLI["Prisma CLI"]
CLI --> SQL["59+ Migration SQL Files"]
SQL --> DB["PostgreSQL DB"]
Seed["seed.ts"] --> Client["Prisma Client"]
Client --> DB
App["Application Code"] --> Client
Marketplace["Marketplace Services"] --> Client
Orders["Order Processing"] --> Client
Finance["Financial Operations"] --> Client
Pricing["Pricing Engine"] --> Client
Integrity["Advanced Integrity Controls"] --> DB
```

**Diagram sources**

- [schema.prisma:1-8](file://prisma/schema.prisma#L1-L8)
- [seed.ts:1-108](file://prisma/seed.ts#L1-L108)
- [package.json:53-55](file://package.json#L53-L55)

**Section sources**

- [schema.prisma:1-8](file://prisma/schema.prisma#L1-L8)
- [seed.ts:1-108](file://prisma/seed.ts#L1-L108)
- [package.json:53-55](file://package.json#L53-L55)

## Performance Considerations

- **Index Strategy**: Strategic indexes on foreign keys, unique identifiers, and
  frequently queried columns
- **Constraint Design**: Database-level constraints prevent invalid states and
  reduce application logic
- **JSONB Usage**: Efficient storage for complex objects like pricing
  configurations and evidence
- **Trigger Optimization**: Carefully designed triggers with advisory locks for
  concurrent access
- **Migration Efficiency**: Additive migrations that preserve existing data and
  avoid destructive operations
- **Canonical Serialization**: Deterministic JSON serialization reduces
  comparison overhead
- **Clock Sampling**: Real-time clock sampling improves timing accuracy for
  distributed systems

## Troubleshooting Guide

Common issues and resolutions for the enhanced system with advanced integrity
controls:

### Migration Conflicts

- **Provider Mismatch**: Verify migration_lock.toml shows PostgreSQL provider
- **Sequential Dependencies**: Ensure migrations are applied in correct order
- **Data Integrity**: Check constraint violations in large dataset migrations

### Financial Operation Failures

- **Refund Allocation Issues**: Verify original sold terms match allocation
  calculations
- **Commission Release Problems**: Check hold periods and payment state
  requirements
- **Payout Balance Errors**: Confirm clean commission balances and no
  outstanding refunds
- **Conservation Violations**: Check that refund totals match shipping plus
  allocation sums (payout totals match their allocation sums)

### Marketplace Operations

- **Listing Approval Failures**: Validate exact metadata matching and rights
  acceptance
- **Quote Validation Errors**: Check pricing profile versions and basket line
  uniqueness
- **Settlement Incompleteness**: Ensure all required records exist for atomic
  settlement
- **Descriptor Fence Issues**: Verify publication version registration and
  qualification status

### Advanced Integrity Control Issues

- **Rights Acceptance Rejections**: Check metadata digest calculations and
  author identity
- **Publication Descriptor Conflicts**: Verify immutable version protection and
  qualification status
- **Canonical JSON Serialization**: Ensure deterministic ordering for comparison
  operations
- **Quote Evaluation Skew**: Monitor clock synchronization between application
  and database
- **Scoped Declaration Timing**: Check dual timepoint validation for pricing
  selections
- **Accepted Header Mutations**: Verify user immutability and quote matching
  requirements
- **Checkout Shutdown Retry Issues**: Check for unfinished executions or already
  dispatched runs

### Operational Safeguards

- **Checkout Shutdown**: Verify incident creation and fence application
- **Cancellation Conflicts**: Check for started provider requests or existing
  settlements
- **Advisory Lock Timeouts**: Monitor concurrent access patterns in high-load
  scenarios

**Section sources**

- [migration_lock.toml:1-3](file://prisma/migrations/migration_lock.toml#L1-L3)
- [20261203120000_marketplace_finance_reservations/migration.sql:1-386](file://prisma/migrations/20261203120000_marketplace_finance_reservations/migration.sql#L1-L386)
- [20261228120000_checkout_shutdown_fences/migration.sql:1-160](file://prisma/migrations/20261228120000_checkout_shutdown_fences/migration.sql#L1-L160)
- [20261222120000_rights_acceptance_metadata_binding/migration.sql:1-29](file://prisma/migrations/20261222120000_rights_acceptance_metadata_binding/migration.sql#L1-L29)
- [20270102000000_publication_descriptor_fences/migration.sql:1-65](file://prisma/migrations/20270102000000_publication_descriptor_fences/migration.sql#L1-L65)
- [20270103010000_canonical_json_column_qualification/migration.sql:1-19](file://prisma/migrations/20270103010000_canonical_json_column_qualification/migration.sql#L1-L19)
- [20270103020000_finance_completion_column_qualification/migration.sql:1-26](file://prisma/migrations/20270103020000_finance_completion_column_qualification/migration.sql#L1-L26)
- [20270103030000_quote_evaluated_at_skew_tolerance/migration.sql:1-134](file://prisma/migrations/20270103030000_quote_evaluated_at_skew_tolerance/migration.sql#L1-L134)
- [20270103040000_readiness_ingestion_clock_timestamp/migration.sql:1-23](file://prisma/migrations/20270103040000_readiness_ingestion_clock_timestamp/migration.sql#L1-L23)
- [20270103050000_scoped_declaration_dual_timepoint/migration.sql:1-59](file://prisma/migrations/20270103050000_scoped_declaration_dual_timepoint/migration.sql#L1-L59)
- [20270103060000_accepted_header_user_immutability/migration.sql:1-56](file://prisma/migrations/20270103060000_accepted_header_user_immutability/migration.sql#L1-L56)
- [20270103070000_checkout_shutdown_expiry_run_guards/migration.sql:1-41](file://prisma/migrations/20270103070000_checkout_shutdown_expiry_run_guards/migration.sql#L1-L41)

## Conclusion

The Titchybook Creator system has evolved into a comprehensive commercial
marketplace with sophisticated financial operations, operational safeguards, and
robust data integrity. The extensive migration history demonstrates careful
evolution from basic user management to a complete marketplace ecosystem with
refund processing, commission management, author payouts, and emergency shutdown
capabilities.

The nine additional advanced migrations in January 2027 represent a significant
enhancement to the system's data integrity and operational safety, providing
stronger guarantees around rights acceptance, publication descriptors, financial
conservation, quote validation, and operational workflows. Following the
established best practices will ensure continued safe evolution of this complex
system.

## Appendices

### Migration Commands and Workflow

- **Development**: Use Prisma CLI to generate and apply migrations from schema
  changes
- **Testing**: Run test database migrations before integration tests
- **Production**: Apply migrations in CI/CD pipelines before deployment
- **Rollback**: Create corrective migrations rather than attempting rollbacks

**Section sources**

- [package.json:53-55](file://package.json#L53-L55)
- [schema.prisma:1-8](file://prisma/schema.prisma#L1-L8)

### Rollback Procedures

- **SQLite Limitations**: Not applicable - system uses PostgreSQL
- **Safe Strategy**: Create corrective migrations that revert schema changes and
  data updates
- **Data Preservation**: Always prefer additive changes over destructive
  operations
- **Testing**: Thoroughly test rollback scenarios in staging environments

### Production Deployment Considerations

- **Database Provider**: Ensure PostgreSQL is configured correctly
- **Migration Safety**: Always run migrations before starting the application
- **Seed Timing**: Seed only once per environment with duplicate guards
- **Backup Strategy**: Implement proper backup procedures before major
  migrations

**Section sources**

- [schema.prisma:5-8](file://prisma/schema.prisma#L5-L8)
- [seed.ts:1-108](file://prisma/seed.ts#L1-L108)

### Best Practices for Schema Changes

- **Additive Evolution**: Prefer adding columns and tables over modifying
  existing ones
- **Constraint Design**: Use database constraints for data integrity validation
- **Index Strategy**: Add indexes for frequently queried foreign keys and unique
  fields
- **Trigger Safety**: Design triggers with proper error handling and performance
  considerations
- **Migration Testing**: Test all migrations against realistic data volumes

**Section sources**

- [schema.prisma:1-800](file://prisma/schema.prisma#L1-L800)
- [20261125120000_commercial_listing_registry/migration.sql:1-223](file://prisma/migrations/20261125120000_commercial_listing_registry/migration.sql#L1-L223)

### Data Preservation During Migrations

- **Non-Destructive Changes**: Avoid dropping columns or tables without backfill
  strategies
- **Nullable Transitions**: Use nullable columns during schema evolution
- **Default Values**: Provide sensible defaults for new columns
- **Foreign Key Safety**: Maintain referential integrity throughout migrations

**Section sources**

- [20261201120000_marketplace_atomic_settlement/migration.sql:1-263](file://prisma/migrations/20261201120000_marketplace_atomic_settlement/migration.sql#L1-L263)

### Environment-Specific Configurations

- **Local Development**: Use local PostgreSQL instance with DATABASE_URL
- **Staging**: Mirror production configuration with separate database
- **Production**: Use managed PostgreSQL service with proper security settings
- **Seed Customization**: Override admin credentials via environment variables

**Section sources**

- [schema.prisma:5-8](file://prisma/schema.prisma#L5-L8)
- [seed.ts:18-48](file://prisma/seed.ts#L18-L48)

### Testing Strategies for Database Changes

- **Unit Tests**: Test individual migration effects on small datasets
- **Integration Tests**: Verify complete migration sequences with realistic data
- **Browser Tests**: Validate end-to-end functionality after migrations
- **CI/CD Integration**: Automate migration testing in deployment pipelines

### Advanced Migration Patterns

- **Conditional Migrations**: Use database functions for complex validation
  logic
- **Advisory Locking**: Prevent race conditions in concurrent operations
- **Constraint Triggers**: Defer validation until transaction commit
- **Append-Only Tables**: Preserve historical data with immutable records
- **Canonical Serialization**: Ensure deterministic JSON ordering for
  comparisons
- **Dual Timepoint Validation**: Validate state at both evaluation and issuance
  times

**Section sources**

- [20261203120000_marketplace_finance_reservations/migration.sql:111-130](file://prisma/migrations/20261203120000_marketplace_finance_reservations/migration.sql#L111-L130)
- [20261228120000_checkout_shutdown_fences/migration.sql:63-88](file://prisma/migrations/20261228120000_checkout_shutdown_fences/migration.sql#L63-L88)
- [20270103010000_canonical_json_column_qualification/migration.sql:3-16](file://prisma/migrations/20270103010000_canonical_json_column_qualification/migration.sql#L3-L16)
- [20270103050000_scoped_declaration_dual_timepoint/migration.sql:33-53](file://prisma/migrations/20270103050000_scoped_declaration_dual_timepoint/migration.sql#L33-L53)
