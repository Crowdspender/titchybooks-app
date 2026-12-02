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
- [seed.ts](file://prisma/seed.ts)
- [migration_lock.toml](file://prisma/migrations/migration_lock.toml)
- [prisma.ts](file://src/lib/prisma.ts)
- [package.json](file://package.json)
</cite>

## Update Summary
**Changes Made**
- Updated initial migration reference from legacy SQLite to current PostgreSQL-based system
- Added comprehensive coverage of 50+ new migrations for commercial marketplace operations
- Documented extensive financial operations including refunds, settlements, commissions, and payouts
- Added checkout shutdown fencing and cancellation intent handling
- Expanded seeding process to include pricing configuration and template management
- Updated architecture diagrams to reflect the complex marketplace ecosystem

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
10. [Dependency Analysis](#dependency-analysis)
11. [Performance Considerations](#performance-considerations)
12. [Troubleshooting Guide](#troubleshooting-guide)
13. [Conclusion](#conclusion)
14. [Appendices](#appendices)

## Introduction
This document explains Titchybook Creator's comprehensive database migration and seeding processes. The system has evolved from a simple submission platform to a full-featured commercial marketplace with sophisticated financial operations, refund processing, commission management, and operational safeguards. It covers the complete migration history, Prisma's schema versioning, extensive seeding capabilities, and operational guidance for development, staging, and production environments.

## Project Structure
The database-related assets live under the prisma directory with extensive migration history:
- schema.prisma defines the comprehensive Prisma data model with 50+ tables covering users, submissions, marketplace listings, orders, settlements, financial operations, and operational controls
- migrations/ contains 50+ timestamped migration files documenting the evolution from basic user/submission tables to a complete marketplace ecosystem
- seed.ts provides comprehensive initialization including admin users, pricing configurations, and starter templates
- migration_lock.toml tracks PostgreSQL as the database provider
- src/lib/prisma.ts exposes a singleton PrismaClient instance used across the application
- package.json configures Prisma generation and seeding commands

```mermaid
graph TB
subgraph "Prisma Layer"
A["schema.prisma"]
B["migrations/ (50+ files)"]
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
- [schema.prisma:1-800](file://prisma/schema.prisma#L1-L800)
- [seed.ts:1-108](file://prisma/seed.ts#L1-L108)
- [migration_lock.toml:1-3](file://prisma/migrations/migration_lock.toml#L1-L3)
- [package.json:53-55](file://package.json#L53-L55)

**Section sources**
- [schema.prisma:1-800](file://prisma/schema.prisma#L1-L800)
- [seed.ts:1-108](file://prisma/seed.ts#L1-L108)
- [migration_lock.toml:1-3](file://prisma/migrations/migration_lock.toml#L1-L3)
- [package.json:53-55](file://package.json#L53-L55)

## Core Components
- **Initial Foundation**: Basic User, Submission, and SubmissionImage tables with PostgreSQL provider
- **Commercial Marketplace**: Complete listing registry with categories, rights policies, public media, and review workflows
- **Pricing System**: Sophisticated pricing profiles with standard, automatic, and code-based pricing strategies
- **Order Settlement**: Atomic settlement records with immutable evidence and entitlement tracking
- **Financial Operations**: Comprehensive refund processing, commission management, author payouts, and dispute accounting
- **Operational Safeguards**: Checkout shutdown fencing, cancellation intents, and recovery mechanisms
- **Seeding System**: Multi-phase initialization including admin users, pricing configurations, and starter templates

**Section sources**
- [20260601062824_init/migration.sql:1-45](file://prisma/migrations/20260601062824_init/migration.sql#L1-L45)
- [20261125120000_commercial_listing_registry/migration.sql:1-223](file://prisma/migrations/20261125120000_commercial_listing_registry/migration.sql#L1-L223)
- [20261127120000_marketplace_pricing_profiles/migration.sql:1-209](file://prisma/migrations/20261127120000_marketplace_pricing_profiles/migration.sql#L1-L209)
- [20261203120000_marketplace_finance_reservations/migration.sql:1-386](file://prisma/migrations/20261203120000_marketplace_finance_reservations/migration.sql#L1-L386)

## Architecture Overview
The migration and seeding pipeline connects Prisma's declarative schema to the runtime PostgreSQL client and comprehensive seed script, supporting a complex marketplace ecosystem.

```mermaid
sequenceDiagram
participant Dev as "Developer"
participant PrismaCLI as "Prisma CLI"
participant Schema as "schema.prisma"
participant MigrSQL as "50+ Migration SQL Files"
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
The foundation migration establishes the core User, Submission, and SubmissionImage tables with PostgreSQL-specific features:
- User: Unique email, default role, timestamps, password reset fields
- Submission: Foreign key to User, default status, PDF S3 keys, revision tracking
- SubmissionImage: Foreign key to Submission with cascade delete, ordering and metadata

**Updated** The initial migration now uses PostgreSQL instead of SQLite, enabling advanced features like JSONB, constraints, and triggers.

**Section sources**
- [20260601062824_init/migration.sql:1-45](file://prisma/migrations/20260601062824_init/migration.sql#L1-L45)

### Commercial Listing Registry
The commercial listing registry creates the foundation for marketplace operations with comprehensive validation:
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
The pricing profiles system enables sophisticated pricing strategies with strict validation:
- PricingProfile: Profile management with draft/active states
- PricingProfileVersion: Immutable versions with configuration snapshots
- PricingProfileEvent: Audit trail for all profile changes
- PricingSimulationScenario: Test scenarios for pricing calculations

Key features include standard, automatic, and code-based pricing kinds with conflict detection and mandatory fallback requirements.

**Section sources**
- [20261127120000_marketplace_pricing_profiles/migration.sql:1-209](file://prisma/migrations/20261127120000_marketplace_pricing_profiles/migration.sql#L1-L209)

### Checkout Quotes System
The checkout quotes system provides immutable price quotations with comprehensive validation:
- CheckoutQuote: Price quotations with input/snapshot digests
- Extensive validation ensuring quote consistency with active pricing profiles
- Basket line item validation with unique publication editions and formats
- Commission eligibility enforcement based on buyer identity

**Section sources**
- [20261129120000_marketplace_checkout_quotes/migration.sql:1-158](file://prisma/migrations/20261129120000_marketplace_checkout_quotes/migration.sql#L1-L158)

### Atomic Settlement Framework
The atomic settlement framework ensures complete order fulfillment with immutable evidence:
- MarketplaceSettlement: Immutable settlement records with source tracking
- DownloadEntitlement: Digital download permissions with artifact references
- FulfillmentJob: Physical fulfillment tracking with manifest versions
- FulfillmentItem: Individual item fulfillment with quantity tracking
- CommissionEntry: Author commission tracking with accrual/reversal support

**Section sources**
- [20261201120000_marketplace_atomic_settlement/migration.sql:1-263](file://prisma/migrations/20261201120000_marketplace_atomic_settlement/migration.sql#L1-L263)

### Financial Operations Framework
The financial operations framework handles refunds, commissions, and author payouts:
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
The refund provider dispatch system manages external payment processor interactions:
- RefundDispatch: Idempotent refund requests to providers
- RefundReceipt: Provider response receipts with evidence preservation
- RefundDispatchObservation: Outcome tracking for failed or ambiguous cases

**Section sources**
- [20261206120000_refund_provider_dispatch/migration.sql:1-88](file://prisma/migrations/20261206120000_refund_provider_dispatch/migration.sql#L1-L88)

### Cancellation Intent System
The cancellation intent system provides safe order cancellation with provider coordination:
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

## Migration Evolution Timeline
The system has evolved through distinct phases:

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

**Section sources**
- [20260601062824_init/migration.sql:1-45](file://prisma/migrations/20260601062824_init/migration.sql#L1-L45)
- [20261125120000_commercial_listing_registry/migration.sql:1-223](file://prisma/migrations/20261125120000_commercial_listing_registry/migration.sql#L1-L223)
- [20261203120000_marketplace_finance_reservations/migration.sql:1-386](file://prisma/migrations/20261203120000_marketplace_finance_reservations/migration.sql#L1-L386)
- [20261228120000_checkout_shutdown_fences/migration.sql:1-160](file://prisma/migrations/20261228120000_checkout_shutdown_fences/migration.sql#L1-L160)

## Financial Operations Framework
The financial operations system provides comprehensive monetary transaction handling:

### Refund Processing Pipeline
1. **Refund Reservation**: Creates immutable refund request with shipping cost preservation
2. **Allocation Management**: Distributes refund amounts across order items with tax calculations
3. **Provider Dispatch**: Sends idempotent requests to payment processors
4. **Resolution Tracking**: Records successful/failed outcomes with evidence

### Commission Management
- **Accrual Tracking**: Records author commission eligibility per order item
- **Hold Periods**: Enforces digital vs physical hold periods before release
- **Reversal Support**: Handles commission reversals for refunds and disputes
- **Release Validation**: Ensures clean payment state and no outstanding refunds

### Author Payout System
- **Balance Calculation**: Computes available commission balances considering holds and refunds
- **Allocation Management**: Reserves specific amounts for individual payouts
- **External Resolution**: Tracks payout completion with external references
- **Observation Logging**: Maintains audit trail for payout decisions

**Section sources**
- [20261203120000_marketplace_finance_reservations/migration.sql:1-386](file://prisma/migrations/20261203120000_marketplace_finance_reservations/migration.sql#L1-L386)

## Marketplace Commercial Registry
The commercial registry establishes the foundation for marketplace operations:

### Listing Lifecycle Management
- **Draft State**: Private editing with revision control
- **Pending Review**: Requires administrative approval with exact metadata matching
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
The checkout and cancellation systems provide robust purchase flow management:

### Quote Validation Pipeline
1. **Pricing Profile Verification**: Ensures quote uses current active pricing
2. **Basket Line Validation**: Verifies unique publication editions and formats
3. **Product Identity Checks**: Validates artifacts, quantities, and authorship
4. **Commission Eligibility**: Enforces self-purchase rules and commission calculations
5. **Total Consistency**: Ensures header totals match line item calculations

### Cancellation Safety Mechanisms
- **Unpaid Cancellation**: Safe closure only when no provider requests started
- **Paid Cancellation**: Requires associated refund reservation with itemized allocations
- **Payment Attempt Protection**: Prevents modifications to cancelled order attempts
- **Atomic Commitment**: Ensures cancellation intent and order status change together

### Shutdown Fencing System
- **Format Targeting**: Can suspend digital-only, physical-only, or both channels
- **Incident Tracking**: Maintains audit trail of suspension decisions
- **Advisory Locking**: Prevents race conditions during cutover operations
- **Comprehensive Guards**: Applied to quotes, orders, payment attempts, and dispatches

**Section sources**
- [20261129120000_marketplace_checkout_quotes/migration.sql:1-158](file://prisma/migrations/20261129120000_marketplace_checkout_quotes/migration.sql#L1-L158)
- [20261210120000_marketplace_cancellation_intents/migration.sql:1-124](file://prisma/migrations/20261210120000_marketplace_cancellation_intents/migration.sql#L1-L124)
- [20261228120000_checkout_shutdown_fences/migration.sql:1-160](file://prisma/migrations/20261228120000_checkout_shutdown_fences/migration.sql#L1-L160)

## Dependency Analysis
The system has complex interdependencies between components:

```mermaid
graph LR
Schema["schema.prisma"] --> CLI["Prisma CLI"]
CLI --> SQL["50+ Migration SQL Files"]
SQL --> DB["PostgreSQL DB"]
Seed["seed.ts"] --> Client["Prisma Client"]
Client --> DB
App["Application Code"] --> Client
Marketplace["Marketplace Services"] --> Client
Orders["Order Processing"] --> Client
Finance["Financial Operations"] --> Client
Pricing["Pricing Engine"] --> Client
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
- **Index Strategy**: Strategic indexes on foreign keys, unique identifiers, and frequently queried columns
- **Constraint Design**: Database-level constraints prevent invalid states and reduce application logic
- **JSONB Usage**: Efficient storage for complex objects like pricing configurations and evidence
- **Trigger Optimization**: Carefully designed triggers with advisory locks for concurrent access
- **Migration Efficiency**: Additive migrations that preserve existing data and avoid destructive operations

## Troubleshooting Guide
Common issues and resolutions for the enhanced system:

### Migration Conflicts
- **Provider Mismatch**: Verify migration_lock.toml shows PostgreSQL provider
- **Sequential Dependencies**: Ensure migrations are applied in correct order
- **Data Integrity**: Check constraint violations in large dataset migrations

### Financial Operation Failures
- **Refund Allocation Issues**: Verify original sold terms match allocation calculations
- **Commission Release Problems**: Check hold periods and payment state requirements
- **Payout Balance Errors**: Confirm clean commission balances and no outstanding refunds

### Marketplace Operations
- **Listing Approval Failures**: Validate exact metadata matching and rights acceptance
- **Quote Validation Errors**: Check pricing profile versions and basket line uniqueness
- **Settlement Incompleteness**: Ensure all required records exist for atomic settlement

### Operational Safeguards
- **Checkout Shutdown**: Verify incident creation and fence application
- **Cancellation Conflicts**: Check for started provider requests or existing settlements
- **Advisory Lock Timeouts**: Monitor concurrent access patterns in high-load scenarios

**Section sources**
- [migration_lock.toml:1-3](file://prisma/migrations/migration_lock.toml#L1-L3)
- [20261203120000_marketplace_finance_reservations/migration.sql:1-386](file://prisma/migrations/20261203120000_marketplace_finance_reservations/migration.sql#L1-L386)
- [20261228120000_checkout_shutdown_fences/migration.sql:1-160](file://prisma/migrations/20261228120000_checkout_shutdown_fences/migration.sql#L1-L160)

## Conclusion
The Titchybook Creator system has evolved into a comprehensive commercial marketplace with sophisticated financial operations, operational safeguards, and robust data integrity. The extensive migration history demonstrates careful evolution from basic user management to a complete marketplace ecosystem with refund processing, commission management, author payouts, and emergency shutdown capabilities. Following the established best practices will ensure continued safe evolution of this complex system.

## Appendices

### Migration Commands and Workflow
- **Development**: Use Prisma CLI to generate and apply migrations from schema changes
- **Testing**: Run test database migrations before integration tests
- **Production**: Apply migrations in CI/CD pipelines before deployment
- **Rollback**: Create corrective migrations rather than attempting rollbacks

**Section sources**
- [package.json:53-55](file://package.json#L53-L55)
- [schema.prisma:1-8](file://prisma/schema.prisma#L1-L8)

### Rollback Procedures
- **SQLite Limitations**: Not applicable - system uses PostgreSQL
- **Safe Strategy**: Create corrective migrations that revert schema changes and data updates
- **Data Preservation**: Always prefer additive changes over destructive operations
- **Testing**: Thoroughly test rollback scenarios in staging environments

### Production Deployment Considerations
- **Database Provider**: Ensure PostgreSQL is configured correctly
- **Migration Safety**: Always run migrations before starting the application
- **Seed Timing**: Seed only once per environment with duplicate guards
- **Backup Strategy**: Implement proper backup procedures before major migrations

**Section sources**
- [schema.prisma:5-8](file://prisma/schema.prisma#L5-L8)
- [seed.ts:1-108](file://prisma/seed.ts#L1-L108)

### Best Practices for Schema Changes
- **Additive Evolution**: Prefer adding columns and tables over modifying existing ones
- **Constraint Design**: Use database constraints for data integrity validation
- **Index Strategy**: Add indexes for frequently queried foreign keys and unique fields
- **Trigger Safety**: Design triggers with proper error handling and performance considerations
- **Migration Testing**: Test all migrations against realistic data volumes

**Section sources**
- [schema.prisma:1-800](file://prisma/schema.prisma#L1-L800)
- [20261125120000_commercial_listing_registry/migration.sql:1-223](file://prisma/migrations/20261125120000_commercial_listing_registry/migration.sql#L1-L223)

### Data Preservation During Migrations
- **Non-Destructive Changes**: Avoid dropping columns or tables without backfill strategies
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
- **Conditional Migrations**: Use database functions for complex validation logic
- **Advisory Locking**: Prevent race conditions in concurrent operations
- **Constraint Triggers**: Defer validation until transaction commit
- **Append-Only Tables**: Preserve historical data with immutable records

**Section sources**
- [20261203120000_marketplace_finance_reservations/migration.sql:111-130](file://prisma/migrations/20261203120000_marketplace_finance_reservations/migration.sql#L111-L130)
- [20261228120000_checkout_shutdown_fences/migration.sql:63-88](file://prisma/migrations/20261228120000_checkout_shutdown_fences/migration.sql#L63-L88)