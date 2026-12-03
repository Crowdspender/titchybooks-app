# Environment Variables & Secrets

<cite>
**Referenced Files in This Document**
- [package.json](file://package.json)
- [next.config.ts](file://next.config.ts)
- [prisma/schema.prisma](file://prisma/schema.prisma)
- [src/lib/prisma.ts](file://src/lib/prisma.ts)
- [src/lib/s3.ts](file://src/lib/s3.ts)
- [src/lib/email.ts](file://src/lib/email.ts)
- [src/lib/pdf/generate.ts](file://src/lib/pdf/generate.ts)
- [src/lib/pdf/generate-vector.ts](file://src/lib/pdf/generate-vector.ts)
- [src/app/api/upload/presign/route.ts](file://src/app/api/upload/presign/route.ts)
- [src/app/api/auth/[...nextauth]/route.ts](file://src/app/api/auth/[...nextauth]/route.ts)
- [src/middleware.ts](file://src/middleware.ts)
- [src/components/Providers.tsx](file://src/components/Providers.tsx)
- [src/components/create/ImageUploader.tsx](file://src/components/create/ImageUploader.tsx)
- [test-email.ts](file://test-email.ts)
- [src/lib/env-validation.ts](file://src/lib/env-validation.ts)
- [src/lib/stripe.ts](file://src/lib/stripe.ts)
- [scripts/test-environment.mts](file://scripts/test-environment.mts)
- [src/lib/queue-drain.ts](file://src/lib/queue-drain.ts)
- [scripts/offline-credential-guard.mjs](file://scripts/offline-credential-guard.mjs)
</cite>

## Update Summary

**Changes Made**

- Added comprehensive documentation for Stripe integration variables
  (STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET)
- Added queue monitoring and operational variables (CRON_SECRET,
  DRAIN_BUDGET_MS, AI_BOOK_LEASE_MS, AI_HEARTBEAT_MS)
- Added marketplace feature flags (MARKETPLACE_CATALOG_ENABLED,
  MARKETPLACE_LISTINGS_ENABLED, MARKETPLACE_CHECKOUT_ENABLED,
  MARKETPLACE_PRODUCTION_ENABLED)
- Added payment reconciliation and shipping policy variables
  (ORDER_SHIPPING_POLICY_JSON)
- Enhanced security validation with session secret rotation support
  (AUTH_SECRET_1, AUTH_SECRET_2, AUTH_SECRET_3)
- Updated troubleshooting section with new environment validation and debugging
  techniques
- Added examples for CI/CD pipeline variable management and production
  deployment configurations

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

This document explains how environment variables and secrets are used in
Titchybook Creator. It covers required variables, naming conventions, data
types, validation requirements, security best practices, and operational
differences between local development and production. It also provides examples
of .env file structure, Docker environment configuration, CI/CD variable
management, and common configuration pitfalls with debugging guidance.

**Updated** Added comprehensive coverage of Stripe payment integration, queue
monitoring, marketplace features, enhanced security validation, and operational
procedures for production deployments.

## Project Structure

The application relies on environment variables for:

- Authentication via NextAuth (with enhanced secret rotation support)
- Database connectivity (PostgreSQL via Prisma)
- AWS S3 integration (region, credentials, bucket)
- Email system integration (Resend API for password reset and welcome emails)
- Vector PDF rendering (optional high-quality text rendering)
- Stripe payment processing and webhook handling
- Queue monitoring and job drainage for serverless environments
- Marketplace feature toggles and operational controls
- Security credential guards for offline testing

```mermaid
graph TB
subgraph "Runtime"
APP["Next.js App"]
AUTH["NextAuth Handlers"]
PRISMA["Prisma Client"]
S3LIB["S3 Client Library"]
EMAIL["Email Service"]
PDF["PDF Renderer"]
STRIPE["Stripe Integration"]
QUEUE["Queue Monitor"]
MARKET["Marketplace Engine"]
end
subgraph "External Services"
DB["PostgreSQL Database"]
S3["AWS S3"]
RESEND["Resend Email API"]
STRIPE_API["Stripe API"]
LLM["AI Services"]
end
APP --> AUTH
APP --> PRISMA
APP --> S3LIB
APP --> EMAIL
APP --> PDF
APP --> STRIPE
APP --> QUEUE
APP --> MARKET
PRISMA --> DB
S3LIB --> S3
EMAIL --> RESEND
STRIPE --> STRIPE_API
PDF --> S3
```

**Diagram sources**

- [src/lib/prisma.ts:1-10](file://src/lib/prisma.ts#L1-L10)
- [src/lib/s3.ts:1-81](file://src/lib/s3.ts#L1-L81)
- [src/lib/email.ts:1-160](file://src/lib/email.ts#L1-L160)
- [src/lib/stripe.ts:1-199](file://src/lib/stripe.ts#L1-L199)
- [src/lib/queue-drain.ts:1-120](file://src/lib/queue-drain.ts#L1-L120)
- [src/lib/env-validation.ts:1-183](file://src/lib/env-validation.ts#L1-L183)

**Section sources**

- [package.json:1-43](file://package.json#L1-L43)
- [next.config.ts:1-12](file://next.config.ts#L1-L12)
- [prisma/schema.prisma:1-48](file://prisma/schema.prisma#L1-L48)
- [src/lib/prisma.ts:1-10](file://src/lib/prisma.ts#L1-L10)
- [src/lib/s3.ts:1-81](file://src/lib/s3.ts#L1-L81)
- [src/lib/email.ts:1-160](file://src/lib/email.ts#L1-L160)
- [src/lib/stripe.ts:1-199](file://src/lib/stripe.ts#L1-L199)
- [src/lib/queue-drain.ts:1-120](file://src/lib/queue-drain.ts#L1-L120)
- [src/lib/env-validation.ts:1-183](file://src/lib/env-validation.ts#L1-L183)

## Core Components

This section enumerates the environment variables used by the application and
their roles.

### Database Connectivity

- DATABASE_URL
  - Purpose: Prisma datasource URL for PostgreSQL
  - Type: String (URL)
  - Required: Yes
  - Validation: Must be a valid PostgreSQL connection URL (postgresql:// or
    postgres://)
  - Notes: Used in Prisma schema via environment variable substitution

### AWS S3 Integration

- AWS_REGION
  - Purpose: AWS region for S3 client initialization
  - Type: String (region identifier)
  - Required: Yes
  - Validation: Must match a valid AWS region
  - Notes: Used when constructing the S3 client

- AWS_ACCESS_KEY_ID
  - Purpose: AWS access key ID for S3 client credentials
  - Type: String (access key)
  - Required: Yes
  - Validation: Must be a valid AWS access key
  - Notes: Used when constructing the S3 client

- AWS_SECRET_ACCESS_KEY
  - Purpose: AWS secret access key for S3 client credentials
  - Type: String (secret key)
  - Required: Yes
  - Validation: Must be a valid AWS secret key
  - Notes: Used when constructing the S3 client

- S3_BUCKET_NAME
  - Purpose: Target S3 bucket name for uploads/downloads
  - Type: String (bucket name)
  - Required: Yes
  - Validation: Must be a valid S3 bucket name in the configured region
  - Notes: Used to construct S3 keys and commands

- NEXT_PUBLIC_AWS_BUCKET_URL
  - Purpose: Public base URL for S3 bucket objects (used by clients)
  - Type: String (HTTP/HTTPS URL)
  - Required: Yes (for client-side asset resolution)
  - Validation: Must be a valid HTTPS URL pointing to the bucket
  - Notes: Used by the frontend to resolve public URLs

### Authentication

- NEXTAUTH_URL
  - Purpose: Base URL for NextAuth routes and redirects
  - Type: String (HTTP/HTTPS URL)
  - Required: Yes (for NextAuth)
  - Validation: Must be reachable and match deployment domain
  - Notes: Used by NextAuth for callback URLs and issuer metadata

- NEXTAUTH_SECRET / AUTH_SECRET
  - Purpose: Secret key for signing NextAuth JWT tokens
  - Type: String (high-entropy secret)
  - Required: Yes (for NextAuth)
  - Validation: Must be at least 16 characters and not start with "change-me"
  - Notes: Used by NextAuth to sign and encrypt sessions; supports rotation with
    AUTH_SECRET_1, AUTH_SECRET_2, AUTH_SECRET_3

### Email System Integration

- RESEND_API_KEY
  - Purpose: API key for Resend email service integration
  - Type: String (API key)
  - Required: No (optional - email functionality gracefully degrades without it)
  - Validation: Must be a valid Resend API key
  - Notes: Enables password reset and welcome email functionality

- EMAIL_FROM
  - Purpose: Sender email address for outgoing emails
  - Type: String (email address)
  - Required: No (defaults to "onboarding@resend.dev" if not set)
  - Validation: Must be a valid email address format
  - Notes: Used as the sender address in all outgoing emails

- CONTACT_INBOX_EMAIL
  - Purpose: Fallback inbox for contact requests
  - Type: String (email address)
  - Required: No (uses default support email if not set)
  - Validation: Must be a valid email address format
  - Notes: Overrides default support email for contact form submissions

### PDF Rendering

- VECTOR_RENDER
  - Purpose: Toggle between raster and vector PDF rendering pipelines
  - Type: Boolean string ("true" or other)
  - Required: No (defaults to raster rendering when not set)
  - Validation: Only "true" enables vector rendering; any other value uses
    raster
  - Notes: Provides sharper text output for editor-mode submissions

### AI Integration

- OPENAI_API_KEY
  - Purpose: API key for OpenAI chat functionality
  - Type: String (API key)
  - Required: No (optional - AI features disabled without it)
  - Validation: Must be a valid OpenAI API key
  - Notes: Enables AI-powered chat assistance in the editor

- OPENAI_MODEL
  - Purpose: OpenAI model to use for AI interactions
  - Type: String (model name)
  - Required: No (defaults to "gpt-4o" if not set)
  - Validation: Must be a valid OpenAI model identifier
  - Notes: Allows switching between different AI models

### Stripe Payment Integration

- STRIPE_SECRET_KEY
  - Purpose: Stripe API secret key for payment processing
  - Type: String (Stripe secret key)
  - Required: No (optional - payments disabled without it)
  - Validation: Must be a valid Stripe secret key (live or test mode)
  - Notes: Enables checkout sessions, payment intent creation, and webhook
    verification

- STRIPE_WEBHOOK_SECRET
  - Purpose: Webhook signature verification secret
  - Type: String (webhook secret)
  - Required: No (optional - webhook processing disabled without it)
  - Validation: Must be a valid Stripe webhook secret
  - Notes: Verifies incoming webhook signatures from Stripe

### Queue Monitoring and Operations

- CRON_SECRET
  - Purpose: Shared secret for queue drain endpoints
  - Type: String (high-entropy secret)
  - Required: Yes (for queue operations)
  - Validation: Must be at least 16 characters and not start with "change-me"
  - Notes: Secures unauthenticated work triggers that spend LLM credits and
    write to database

- DRAIN_BUDGET_MS
  - Purpose: Wall-clock budget per drain invocation
  - Type: Number (milliseconds)
  - Required: No (defaults to 45000ms)
  - Validation: Must be between 5000 and 240000 milliseconds
  - Notes: Controls how long each drain operation can run before yielding

- AI_BOOK_LEASE_MS
  - Purpose: Lease duration for AI book jobs
  - Type: Number (milliseconds)
  - Required: No (defaults to 120000ms)
  - Validation: Must be between 30000 and 300000 milliseconds
  - Notes: Must be at least twice AI_HEARTBEAT_MS and exceed DRAIN_BUDGET_MS

- AI_HEARTBEAT_MS
  - Purpose: Heartbeat interval for AI book jobs
  - Type: Number (milliseconds)
  - Required: No (defaults to 60000ms)
  - Validation: Must be a positive number
  - Notes: Controls how frequently jobs report progress

### Marketplace Features

- MARKETPLACE_CATALOG_ENABLED
  - Purpose: Enable/disable marketplace catalog browsing
  - Type: Boolean string ("true" or "false")
  - Required: No (defaults to false)
  - Validation: Must be "true" or "false"
  - Notes: Controls marketplace catalog visibility

- MARKETPLACE_LISTINGS_ENABLED
  - Purpose: Enable/disable marketplace listings management
  - Type: Boolean string ("true" or "false")
  - Required: No (defaults to false)
  - Validation: Must be "true" or "false"
  - Notes: Controls author listing management capabilities

- MARKETPLACE_CHECKOUT_ENABLED
  - Purpose: Enable/disable marketplace checkout
  - Type: Boolean string ("true" or "false")
  - Required: No (defaults to false)
  - Validation: Must be "true" or "false"
  - Notes: Controls marketplace purchase flow

- MARKETPLACE_PRODUCTION_ENABLED
  - Purpose: Enable/disable marketplace production workflow
  - Type: Boolean string ("true" or "false")
  - Required: No (defaults to false)
  - Validation: Must be "true" or "false"
  - Notes: Controls marketplace production and fulfillment

- MARKETPLACE_STRIPE_ACCOUNT_ID
  - Purpose: Stripe account ID for marketplace payments
  - Type: String (Stripe account ID)
  - Required: No (optional - uses default account if not set)
  - Validation: Must be a valid Stripe account ID format
  - Notes: Associates marketplace payments with specific Stripe accounts

- MARKETPLACE_STRIPE_MODE
  - Purpose: Stripe mode for marketplace (live/test)
  - Type: String ("live" or "test")
  - Required: No (defaults to test)
  - Validation: Must be "live" or "test"
  - Notes: Controls Stripe API mode for marketplace transactions

- MARKETPLACE_PRODUCTION_SECRET
  - Purpose: Secret for marketplace production operations
  - Type: String (high-entropy secret)
  - Required: No (optional - production features disabled without it)
  - Validation: Must be sufficiently long and random
  - Notes: Secures marketplace production endpoints

### Shipping and Orders

- ORDER_SHIPPING_POLICY_JSON
  - Purpose: JSON configuration for order shipping policies
  - Type: String (JSON)
  - Required: No (optional - uses manual review if not set)
  - Validation: Must be valid JSON with supported shipping policy structure
  - Notes: Controls automatic vs manual order fulfillment based on shipping
    rules

### Administrative Access

- ADMIN_EMAIL
  - Purpose: Administrator email address
  - Type: String (email address)
  - Required: No (defaults to "admin@titchybooks.com")
  - Validation: Must be a valid email address format
  - Notes: Used for administrative account seeding and notifications

- ADMIN_PASSWORD
  - Purpose: Administrator password for initial setup
  - Type: String (password)
  - Required: No (required for admin account seeding)
  - Validation: Must meet security requirements
  - Notes: Required to seed initial admin account; should be changed after setup

- TEST_EMAIL
  - Purpose: Test recipient for email testing scripts
  - Type: String (email address)
  - Required: No (defaults to "test@example.com")
  - Validation: Must be a valid email address format
  - Notes: Used by test-email.ts script for email validation

Security note: The current NextAuth configuration supports session secret
rotation through AUTH_SECRET_1, AUTH_SECRET_2, AUTH_SECRET_3 environment
variables. The effective secret is resolved in priority order: AUTH_SECRET >
NEXTAUTH_SECRET > AUTH_SECRET_3 > AUTH_SECRET_2 > AUTH_SECRET_1.

**Section sources**

- [prisma/schema.prisma:5-8](file://prisma/schema.prisma#L5-L8)
- [src/lib/s3.ts:8-16](file://src/lib/s3.ts#L8-L16)
- [src/lib/email.ts:4-8](file://src/lib/email.ts#L4-L8)
- [src/lib/pdf/generate.ts:40-43](file://src/lib/pdf/generate.ts#L40-L43)
- [src/lib/stripe.ts:18-32](file://src/lib/stripe.ts#L18-L32)
- [src/lib/queue-drain.ts:34-45](file://src/lib/queue-drain.ts#L34-L45)
- [src/lib/env-validation.ts:52-66](file://src/lib/env-validation.ts#L52-L66)
- [scripts/test-environment.mts:47-52](file://scripts/test-environment.mts#L47-L52)
- [src/app/api/upload/presign/route.ts:1-37](file://src/app/api/upload/presign/route.ts#L1-L37)
- [src/app/api/auth/[...nextauth]/route.ts](file://src/app/api/auth/[...nextauth]/route.ts#L1-L4)
- [src/middleware.ts:1-6](file://src/middleware.ts#L1-L6)
- [src/components/Providers.tsx:1-7](file://src/components/Providers.tsx#L1-L7)

## Architecture Overview

The runtime reads environment variables to configure:

- Prisma client for PostgreSQL
- AWS SDK S3 client for uploads/downloads
- NextAuth for authentication with secret rotation support
- Resend email service for password reset and welcome emails
- Optional vector PDF rendering pipeline
- Stripe payment processing and webhook handling
- Queue monitoring and job drainage for serverless environments
- Marketplace feature toggles and operational controls
- Security credential guards for offline testing

```mermaid
sequenceDiagram
participant Client as "Browser"
participant App as "Next.js App"
participant Auth as "NextAuth Handlers"
participant Presign as "Presign API"
participant Email as "Email Service"
participant S3Lib as "S3 Client Library"
participant Stripe as "Stripe Integration"
participant Queue as "Queue Monitor"
participant S3 as "AWS S3"
participant StripeAPI as "Stripe API"
Client->>App : "GET /api/upload/presign?filename=...&contentType=..."
App->>Auth : "auth()"
Auth-->>App : "Session or Unauthorized"
App->>Presign : "Validate params and session"
Presign->>S3Lib : "getPresignedUploadUrl(s3Key, contentType)"
S3Lib->>S3 : "PutObjectCommand(Bucket, Key, ContentType)"
S3-->>S3Lib : "Signed URL"
S3Lib-->>Presign : "Signed URL"
Presign-->>App : "{ uploadUrl, s3Key }"
App-->>Client : "JSON response"
Note over Stripe : Payment processing via Stripe Checkout
Note over Queue : Queue monitoring with CRON_SECRET authorization
Note over Email : Password reset/welcome emails sent via Resend API
```

**Diagram sources**

- [src/app/api/upload/presign/route.ts:1-37](file://src/app/api/upload/presign/route.ts#L1-L37)
- [src/lib/s3.ts:18-28](file://src/lib/s3.ts#L18-L28)
- [src/lib/email.ts:31-91](file://src/lib/email.ts#L31-L91)
- [src/lib/stripe.ts:158-166](file://src/lib/stripe.ts#L158-L166)
- [src/lib/queue-drain.ts:40-45](file://src/lib/queue-drain.ts#L40-L45)
- [src/middleware.ts:1-6](file://src/middleware.ts#L1-L6)

## Detailed Component Analysis

### Database Connectivity (Prisma)

- Variable: DATABASE_URL
- Role: Provides the Prisma datasource URL for PostgreSQL
- Behavior: Loaded via Prisma schema environment substitution
- Validation: Must be a valid PostgreSQL URL; misconfiguration leads to startup
  failures

```mermaid
flowchart TD
Start(["Load Prisma"]) --> ReadEnv["Read DATABASE_URL from environment"]
ReadEnv --> Validate{"Is URL valid?"}
Validate --> |No| Error["Throw configuration error"]
Validate --> |Yes| Connect["Initialize Prisma Client"]
Connect --> Ready(["Ready"])
Error --> End(["Exit"])
Ready --> End
```

**Diagram sources**

- [prisma/schema.prisma:5-8](file://prisma/schema.prisma#L5-L8)
- [src/lib/prisma.ts:1-10](file://src/lib/prisma.ts#L1-L10)

**Section sources**

- [prisma/schema.prisma:5-8](file://prisma/schema.prisma#L5-L8)
- [src/lib/prisma.ts:1-10](file://src/lib/prisma.ts#L1-L10)

### AWS S3 Integration

- Variables: AWS_REGION, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY,
  S3_BUCKET_NAME, NEXT_PUBLIC_AWS_BUCKET_URL
- Role: Configure S3 client, generate pre-signed URLs, and resolve public URLs
- Behavior:
  - S3 client is constructed using region and credentials
  - Pre-signed upload/download URLs are generated for temporary access
  - Frontend resolves public URLs using NEXT_PUBLIC_AWS_BUCKET_URL

```mermaid
flowchart TD
Params["Caller provides filename, contentType, submissionId, pageLabel"] --> BuildKey["Build S3 key"]
BuildKey --> ValidateType{"contentType in accepted list?"}
ValidateType --> |No| ErrType["Return 400 Invalid type"]
ValidateType --> |Yes| Presign["Generate pre-signed upload URL"]
Presign --> Return["Return { uploadUrl, s3Key }"]
```

**Diagram sources**

- [src/app/api/upload/presign/route.ts:1-37](file://src/app/api/upload/presign/route.ts#L1-L37)
- [src/lib/s3.ts:18-28](file://src/lib/s3.ts#L18-L28)
- [src/components/create/ImageUploader.tsx:42-51](file://src/components/create/ImageUploader.tsx#L42-51)

**Section sources**

- [src/lib/s3.ts:1-81](file://src/lib/s3.ts#L1-L81)
- [src/app/api/upload/presign/route.ts:1-37](file://src/app/api/upload/presign/route.ts#L1-L37)
- [src/components/create/ImageUploader.tsx:1-148](file://src/components/create/ImageUploader.tsx#L1-L148)

### Email System Integration

- Variables: RESEND_API_KEY, EMAIL_FROM, CONTACT_INBOX_EMAIL
- Role: Enable password reset and welcome email functionality via Resend API
- Behavior:
  - Email service initializes only when RESEND_API_KEY is configured
  - Falls back gracefully with warnings when email service is unavailable
  - Uses EMAIL_FROM as sender address (defaults to Resend's default if not set)
  - Supports both password reset and welcome email templates
  - CONTACT_INBOX_EMAIL overrides default support email for contact forms

```mermaid
flowchart TD
Init["Initialize Email Service"] --> CheckKey{"RESEND_API_KEY set?"}
CheckKey --> |No| Warn["Log warning about missing API key"]
CheckKey --> |Yes| InitResend["Create Resend client"]
Warn --> Ready["Service ready (disabled)"]
InitResend --> FromCheck{"EMAIL_FROM set?"}
FromCheck --> |No| UseDefault["Use default sender"]
FromCheck --> |Yes| UseCustom["Use custom sender"]
UseDefault --> Ready
UseCustom --> Ready
```

**Diagram sources**

- [src/lib/email.ts:4-15](file://src/lib/email.ts#L4-L15)

**Section sources**

- [src/lib/email.ts:1-160](file://src/lib/email.ts#L1-L160)
- [test-email.ts:1-51](file://test-email.ts#L1-L51)

### PDF Rendering Pipeline

- Variable: VECTOR_RENDER
- Role: Control PDF rendering quality and performance characteristics
- Behavior:
  - When set to "true", uses vector rendering pipeline for sharper text output
  - Defaults to raster rendering (SVG→PNG→PDF) when not set or set to other
    values
  - Vector rendering only supports editor-mode submissions
  - Provides better text quality and smaller file sizes for vector content

```mermaid
flowchart TD
Start["Generate PDF"] --> CheckVector{"VECTOR_RENDER === 'true'?"}
CheckVector --> |Yes| Vector["Use vector rendering pipeline"]
CheckVector --> |No| Raster["Use raster rendering pipeline"]
Vector --> EditorCheck{"Editor mode?"}
Raster --> Process["Process images/pages"]
EditorCheck --> |Yes| VectorRender["Render with pdf-lib"]
EditorCheck --> |No| Error["Throw error: vector only for editor mode"]
VectorRender --> Upload["Upload to S3"]
Process --> Compose["Compose PDF"]
Compose --> Upload
Upload --> Complete["Complete"]
Error --> Fail["Fail"]
```

**Diagram sources**

- [src/lib/pdf/generate.ts:39-43](file://src/lib/pdf/generate.ts#L39-L43)
- [src/lib/pdf/generate-vector.ts:51-55](file://src/lib/pdf/generate-vector.ts#L51-L55)

**Section sources**

- [src/lib/pdf/generate.ts:23-43](file://src/lib/pdf/generate.ts#L23-L43)
- [src/lib/pdf/generate-vector.ts:28-55](file://src/lib/pdf/generate-vector.ts#L28-L55)

### NextAuth Configuration with Secret Rotation

- Variables: NEXTAUTH_URL, NEXTAUTH_SECRET, AUTH_SECRET, AUTH_SECRET_1,
  AUTH_SECRET_2, AUTH_SECRET_3
- Role: Configure NextAuth base URL and JWT signing secret with rotation support
- Behavior: NextAuth handlers are exposed via API routes; middleware enforces
  protected routes; secret rotation allows seamless key updates

```mermaid
sequenceDiagram
participant Client as "Browser"
participant API as "NextAuth API"
participant Auth as "NextAuth Core"
participant MW as "Middleware"
Client->>MW : "Access /dashboard,/create,/admin"
MW->>Auth : "auth()"
Auth-->>MW : "Session or Unauthorized"
MW-->>Client : "Allow or Redirect"
Client->>API : "POST /api/auth/[...nextauth]"
API->>Auth : "Dispatch handlers"
Auth-->>API : "Response"
API-->>Client : "JSON"
```

**Diagram sources**

- [src/app/api/auth/[...nextauth]/route.ts](file://src/app/api/auth/[...nextauth]/route.ts#L1-L4)
- [src/middleware.ts:1-6](file://src/middleware.ts#L1-L6)
- [src/components/Providers.tsx:1-7](file://src/components/Providers.tsx#L1-L7)

**Section sources**

- [src/app/api/auth/[...nextauth]/route.ts](file://src/app/api/auth/[...nextauth]/route.ts#L1-L4)
- [src/middleware.ts:1-6](file://src/middleware.ts#L1-L6)
- [src/components/Providers.tsx:1-7](file://src/components/Providers.tsx#L1-L7)
- [src/lib/env-validation.ts:52-66](file://src/lib/env-validation.ts#L52-L66)

### Stripe Payment Integration

- Variables: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET
- Role: Handle payment processing, checkout sessions, and webhook verification
- Behavior:
  - Creates hosted Checkout sessions for secure payment processing
  - Verifies webhook signatures for payment events
  - Supports multiple currencies (HUF, EUR, GBP) with proper amount conversion
  - Validates payment sessions and prevents fraud
  - Handles marketplace-specific payment flows with origin tracking

```mermaid
flowchart TD
Checkout["Create Checkout Session"] --> Validate["Validate Amount & Currency"]
Validate --> Create["Create Stripe Session"]
Create --> Redirect["Redirect to Stripe"]
Redirect --> Webhook["Webhook Event"]
Webhook --> Verify["Verify Signature"]
Verify --> Process["Process Payment"]
Process --> Confirm["Confirm Order"]
```

**Diagram sources**

- [src/lib/stripe.ts:158-166](file://src/lib/stripe.ts#L158-L166)
- [src/lib/stripe.ts:168-190](file://src/lib/stripe.ts#L168-L190)

**Section sources**

- [src/lib/stripe.ts:1-199](file://src/lib/stripe.ts#L1-L199)

### Queue Monitoring and Job Drainage

- Variables: CRON_SECRET, DRAIN_BUDGET_MS, AI_BOOK_LEASE_MS, AI_HEARTBEAT_MS
- Role: Secure queue operations and manage job lifecycle in serverless
  environments
- Behavior:
  - CRON_SECRET secures unauthenticated work triggers
  - DRAIN_BUDGET_MS controls wall-clock limits per drain invocation
  - AI_BOOK_LEASE_MS manages job lease durations
  - AI_HEARTBEAT_MS handles job progress reporting intervals
  - Prevents double-claiming and ensures job recovery

```mermaid
flowchart TD
Drain["Queue Drain Triggered"] --> Auth["Verify CRON_SECRET"]
Auth --> Budget["Check DRAIN_BUDGET_MS"]
Budget --> Claim["Claim Jobs"]
Claim --> Process["Process Within Budget"]
Process --> Lease["Manage AI_BOOK_LEASE_MS"]
Lease --> Heartbeat["Handle AI_HEARTBEAT_MS"]
Heartbeat --> Complete["Complete or Yield"]
```

**Diagram sources**

- [src/lib/queue-drain.ts:34-45](file://src/lib/queue-drain.ts#L34-L45)
- [src/lib/queue-drain.ts:52-119](file://src/lib/queue-drain.ts#L52-L119)

**Section sources**

- [src/lib/queue-drain.ts:1-120](file://src/lib/queue-drain.ts#L1-L120)
- [src/lib/env-validation.ts:103-131](file://src/lib/env-validation.ts#L103-L131)

### Marketplace Feature Management

- Variables: MARKETPLACE_CATALOG_ENABLED, MARKETPLACE_LISTINGS_ENABLED,
  MARKETPLACE_CHECKOUT_ENABLED, MARKETPLACE_PRODUCTION_ENABLED,
  MARKETPLACE_STRIPE_ACCOUNT_ID, MARKETPLACE_STRIPE_MODE,
  MARKETPLACE_PRODUCTION_SECRET
- Role: Control marketplace functionality and operational modes
- Behavior:
  - Feature flags enable/disable specific marketplace capabilities
  - Stripe integration for marketplace payments with account isolation
  - Production secrets for secure marketplace operations
  - Granular control over marketplace lifecycle stages

**Section sources**

- [scripts/test-environment.mts:47-52](file://scripts/test-environment.mts#L47-L52)

### Administrative and Testing Configuration

- Variables: ADMIN_EMAIL, ADMIN_PASSWORD, TEST_EMAIL
- Role: Administrative account management and email testing
- Behavior:
  - ADMIN_EMAIL sets administrator contact address
  - ADMIN_PASSWORD required for initial admin account seeding
  - TEST_EMAIL specifies recipient for email testing scripts

**Section sources**

- [scripts/test-environment.mts:51-52](file://scripts/test-environment.mts#L51-L52)
- [test-email.ts:14-17](file://test-email.ts#L14-L17)

## Dependency Analysis

The following diagram shows how environment variables influence components at
runtime.

```mermaid
graph LR
ENV["Environment Variables"] --> PRISMA["Prisma Client"]
ENV --> S3LIB["S3 Client Library"]
ENV --> NEXTAUTH["NextAuth"]
ENV --> EMAIL["Email Service"]
ENV --> PDF["PDF Renderer"]
ENV --> STRIPE["Stripe Integration"]
ENV --> QUEUE["Queue Monitor"]
ENV --> MARKET["Marketplace Engine"]
PRISMA --> DB["PostgreSQL"]
S3LIB --> S3["AWS S3"]
NEXTAUTH --> APP["Next.js App"]
EMAIL --> RESEND["Resend API"]
PDF --> S3
STRIPE --> STRIPE_API["Stripe API"]
QUEUE --> DB
MARKET --> STRIPE
```

**Diagram sources**

- [prisma/schema.prisma:5-8](file://prisma/schema.prisma#L5-L8)
- [src/lib/s3.ts:8-16](file://src/lib/s3.ts#L8-L16)
- [src/lib/email.ts:4-8](file://src/lib/email.ts#L4-L8)
- [src/lib/pdf/generate.ts:40-43](file://src/lib/pdf/generate.ts#L40-L43)
- [src/lib/stripe.ts:18-32](file://src/lib/stripe.ts#L18-L32)
- [src/lib/queue-drain.ts:34-45](file://src/lib/queue-drain.ts#L34-L45)
- [src/app/api/auth/[...nextauth]/route.ts](file://src/app/api/auth/[...nextauth]/route.ts#L1-L4)

**Section sources**

- [prisma/schema.prisma:5-8](file://prisma/schema.prisma#L5-L8)
- [src/lib/s3.ts:1-81](file://src/lib/s3.ts#L1-L81)
- [src/lib/email.ts:1-160](file://src/lib/email.ts#L1-L160)
- [src/lib/pdf/generate.ts:23-43](file://src/lib/pdf/generate.ts#L23-L43)
- [src/lib/stripe.ts:1-199](file://src/lib/stripe.ts#L1-L199)
- [src/lib/queue-drain.ts:1-120](file://src/lib/queue-drain.ts#L1-L120)
- [src/app/api/auth/[...nextauth]/route.ts](file://src/app/api/auth/[...nextauth]/route.ts#L1-L4)

## Performance Considerations

- Minimize environment variable reads by caching values after initial load
  (already handled implicitly by process environment)
- Avoid frequent re-initialization of AWS SDK clients; reuse instances where
  possible
- Use short-lived pre-signed URLs to reduce exposure windows
- Keep bucket policies restrictive to limit access surface
- Vector rendering produces higher quality PDFs but may have longer processing
  times; consider enabling only for critical submissions
- Email sending is asynchronous and non-blocking; failures don't prevent core
  functionality
- **New**: Queue drainage respects DRAIN_BUDGET_MS to prevent function timeout
  issues
- **New**: Stripe webhook processing validates signatures to prevent fraudulent
  requests
- **New**: Marketplace feature flags allow gradual rollout and A/B testing
- **New**: Session secret rotation enables zero-downtime security updates

## Troubleshooting Guide

Common configuration errors and resolutions:

- Missing or invalid DATABASE_URL
  - Symptom: Application fails to start or Prisma client initialization errors
  - Resolution: Ensure DATABASE_URL points to a valid PostgreSQL URL

- Missing AWS_REGION or invalid region
  - Symptom: S3 client creation errors or signature mismatches
  - Resolution: Set AWS_REGION to a valid AWS region

- Missing or incorrect AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY
  - Symptom: Permission denied errors when generating pre-signed URLs or
    accessing S3
  - Resolution: Verify credentials and ensure they have appropriate S3
    permissions

- Missing S3_BUCKET_NAME
  - Symptom: Pre-sign URL generation fails or bucket not found
  - Resolution: Set S3_BUCKET_NAME to the target bucket

- Missing NEXT_PUBLIC_AWS_BUCKET_URL
  - Symptom: Client cannot resolve public URLs for assets
  - Resolution: Set NEXT_PUBLIC_AWS_BUCKET_URL to the HTTPS endpoint of the
    bucket

- Missing NEXTAUTH_URL or NEXTAUTH_SECRET
  - Symptom: NextAuth callback failures or JWT signing errors
  - Resolution: Set NEXTAUTH_URL to the reachable base URL and NEXTAUTH_SECRET
    to a strong secret

- **New**: Missing RESEND_API_KEY
  - Symptom: Email functionality disabled; logs show "Resend client NOT
    initialized"
  - Resolution: Set RESEND_API_KEY to a valid Resend API key for email
    functionality
  - Impact: Password reset and welcome emails will not be sent

- **New**: Invalid EMAIL_FROM
  - Symptom: Emails sent from unexpected default address
  - Resolution: Set EMAIL_FROM to your verified sender email address
  - Note: If not set, defaults to "onboarding@resend.dev"

- **New**: VECTOR_RENDER issues
  - Symptom: Vector rendering errors or falls back to raster automatically
  - Resolution: Ensure VECTOR_RENDER is set to exactly "true" (case-sensitive);
    verify submission is in editor mode
  - Debug: Check logs for "vector rendering is only supported for editor-mode
    submissions"

- **New**: Missing STRIPE_SECRET_KEY or STRIPE_WEBHOOK_SECRET
  - Symptom: Payment processing disabled; orders remain in manual-review status
  - Resolution: Set STRIPE_SECRET_KEY for payment processing and
    STRIPE_WEBHOOK_SECRET for webhook verification
  - Impact: Online checkout is disabled; orders stay in manual-review until
    manually settled

- **New**: Missing CRON_SECRET
  - Symptom: Queue drain endpoints return 401; queues silently stop processing
  - Resolution: Set CRON_SECRET to a secure value; ensure it's not a placeholder
    like "change-me"
  - Impact: Both AI and render queues will stall without proper authorization

- **New**: Invalid queue timing configuration
  - Symptom: Jobs double-claimed or stalled until lease expiry
  - Resolution: Ensure AI_BOOK_LEASE_MS >= 2 * AI_HEARTBEAT_MS and
    AI_BOOK_LEASE_MS > DRAIN_BUDGET_MS
  - Debug: Check validation errors for lease/budget relationships

- **New**: Marketplace features not working
  - Symptom: Marketplace pages inaccessible or checkout fails
  - Resolution: Set appropriate MARKETPLACE_* feature flags and ensure STRIPE
    integration is configured
  - Debug: Check feature flag combinations and marketplace readiness status

Debugging techniques:

- Log environment variables during startup to confirm values are loaded
- Test pre-signed URL generation independently to isolate S3 configuration
  issues
- Validate NextAuth callbacks using a simple test route
- Use AWS CLI or SDK to verify credentials and bucket access outside the app
- Use the provided test-email.ts script to validate email configuration:
  `node test-email.ts`
- Check console logs for email service initialization status and error messages
- Monitor vector rendering performance and quality differences between render
  modes
- **New**: Use environment validation functions to check configuration at
  startup
- **New**: Test Stripe webhook endpoints with Stripe CLI for local development
- **New**: Verify queue drain authorization with curl:
  `curl -H "Authorization: Bearer $CRON_SECRET" https://your-domain/api/admin/queue`
- **New**: Check marketplace feature flags in application health endpoints

**Section sources**

- [prisma/schema.prisma:5-8](file://prisma/schema.prisma#L5-L8)
- [src/lib/s3.ts:8-16](file://src/lib/s3.ts#L8-L16)
- [src/lib/email.ts:11-15](file://src/lib/email.ts#L11-L15)
- [src/lib/pdf/generate.ts:40-43](file://src/lib/pdf/generate.ts#L40-L43)
- [src/lib/stripe.ts:18-32](file://src/lib/stripe.ts#L18-L32)
- [src/lib/queue-drain.ts:34-45](file://src/lib/queue-drain.ts#L34-L45)
- [src/lib/env-validation.ts:73-145](file://src/lib/env-validation.ts#L73-L145)
- [src/app/api/upload/presign/route.ts:1-37](file://src/app/api/upload/presign/route.ts#L1-L37)
- [src/app/api/auth/[...nextauth]/route.ts](file://src/app/api/auth/[...nextauth]/route.ts#L1-L4)
- [test-email.ts:1-51](file://test-email.ts#L1-L51)

## Conclusion

Titchybook Creator requires a comprehensive set of environment variables to
connect to the database, integrate with AWS S3, secure NextAuth operations,
enable email functionality, control PDF rendering quality, process payments via
Stripe, monitor queue operations, and manage marketplace features. Correctly
setting and validating these variables is essential for reliable operation
across all environments. The enhanced security validation provides robust
protection against misconfigurations, while the new payment and marketplace
integrations expand the platform's capabilities. Follow the security and
operational guidance herein to maintain safe and robust deployments across
development, staging, and production environments.

## Appendices

### Environment Variable Reference

- DATABASE_URL: Prisma datasource URL for PostgreSQL
- AWS_REGION: AWS region for S3 client
- AWS_ACCESS_KEY_ID: AWS access key ID
- AWS_SECRET_ACCESS_KEY: AWS secret access key
- S3_BUCKET_NAME: Target S3 bucket name
- NEXT_PUBLIC_AWS_BUCKET_URL: Public HTTPS URL for S3 objects
- NEXTAUTH_URL: Base URL for NextAuth
- NEXTAUTH_SECRET / AUTH_SECRET: Secret for signing JWTs (supports rotation)
- AUTH_SECRET_1, AUTH_SECRET_2, AUTH_SECRET_3: Legacy rotation secrets
- RESEND_API_KEY: API key for Resend email service
- EMAIL_FROM: Sender email address for outgoing emails
- CONTACT_INBOX_EMAIL: Fallback inbox for contact requests
- VECTOR_RENDER: Toggle vector PDF rendering ("true" to enable)
- OPENAI_API_KEY: API key for OpenAI chat functionality
- OPENAI_MODEL: OpenAI model identifier (defaults to gpt-4o)
- STRIPE_SECRET_KEY: Stripe API secret key for payment processing
- STRIPE_WEBHOOK_SECRET: Webhook signature verification secret
- CRON_SECRET: Shared secret for queue drain endpoints
- DRAIN_BUDGET_MS: Wall-clock budget per drain invocation (milliseconds)
- AI_BOOK_LEASE_MS: Lease duration for AI book jobs (milliseconds)
- AI_HEARTBEAT_MS: Heartbeat interval for AI book jobs (milliseconds)
- MARKETPLACE_CATALOG_ENABLED: Enable marketplace catalog browsing
- MARKETPLACE_LISTINGS_ENABLED: Enable marketplace listings management
- MARKETPLACE_CHECKOUT_ENABLED: Enable marketplace checkout
- MARKETPLACE_PRODUCTION_ENABLED: Enable marketplace production workflow
- MARKETPLACE_STRIPE_ACCOUNT_ID: Stripe account ID for marketplace payments
- MARKETPLACE_STRIPE_MODE: Stripe mode for marketplace (live/test)
- MARKETPLACE_PRODUCTION_SECRET: Secret for marketplace production operations
- ORDER_SHIPPING_POLICY_JSON: JSON configuration for order shipping policies
- ADMIN_EMAIL: Administrator email address
- ADMIN_PASSWORD: Administrator password for initial setup
- TEST_EMAIL: Test recipient for email testing scripts

### Example .env File Structure

```bash
# Database
DATABASE_URL="postgresql://USER:PASSWORD@HOST:PORT/DATABASE?sslmode=require"

# AWS S3
AWS_REGION=us-east-1
AWS_ACCESS_KEY_ID=your-access-key
AWS_SECRET_ACCESS_KEY=your-secret-key
S3_BUCKET_NAME=your-bucket-name
NEXT_PUBLIC_AWS_BUCKET_URL=https://your-bucket.s3.amazonaws.com

# Authentication
NEXTAUTH_URL=https://yourdomain.com
NEXTAUTH_SECRET=your-jwt-secret
# Optional: Secret rotation
AUTH_SECRET_1=rotation-secret-1
AUTH_SECRET_2=rotation-secret-2
AUTH_SECRET_3=rotation-secret-3

# Email System
RESEND_API_KEY=re_your-resend-api-key
EMAIL_FROM=noreply@yourdomain.com
CONTACT_INBOX_EMAIL=support@yourdomain.com

# PDF Rendering
VECTOR_RENDER=false

# AI Features
OPENAI_API_KEY=sk-your-openai-api-key
OPENAI_MODEL=gpt-4o

# Stripe Payments
STRIPE_SECRET_KEY=sk_test_your-stripe-key
STRIPE_WEBHOOK_SECRET=whsec_your-webhook-secret

# Queue Monitoring
CRON_SECRET=your-cron-secret
DRAIN_BUDGET_MS=45000
AI_BOOK_LEASE_MS=120000
AI_HEARTBEAT_MS=60000

# Marketplace Features
MARKETPLACE_CATALOG_ENABLED=true
MARKETPLACE_LISTINGS_ENABLED=true
MARKETPLACE_CHECKOUT_ENABLED=true
MARKETPLACE_PRODUCTION_ENABLED=true
MARKETPLACE_STRIPE_ACCOUNT_ID=acct_your-account-id
MARKETPLACE_STRIPE_MODE=test
MARKETPLACE_PRODUCTION_SECRET=your-production-secret

# Shipping Policy
ORDER_SHIPPING_POLICY_JSON='{"policy":"manual"}'

# Administrative
ADMIN_EMAIL=admin@yourdomain.com
ADMIN_PASSWORD=secure-admin-password
TEST_EMAIL=test@example.com
```

### Docker Environment Configuration

- Define environment variables in the container or compose file
- Mount secrets via secure mechanisms (e.g., Docker secrets or Kubernetes
  secrets)
- Ensure NEXT_PUBLIC_* variables are available to the frontend build/runtime
- Include email service credentials for production deployments
- Configure VECTOR_RENDER based on deployment requirements
- **New**: Set up Stripe integration with environment-specific keys
- **New**: Configure queue monitoring secrets for production deployments
- **New**: Set marketplace feature flags based on deployment stage

### CI/CD Pipeline Variable Management

- Store secrets in your CI/CD system's secret storage
- Inject variables at build and deploy time
- Use separate variables for development, staging, and production
- Rotate secrets regularly and update CI/CD variables accordingly
- Implement email testing in CI/CD pipeline using test-email.ts
- Validate vector rendering configuration in staging environments
- **New**: Test Stripe webhook endpoints in CI/CD with Stripe CLI
- **New**: Validate queue drain authorization in deployment tests
- **New**: Run environment validation checks before deployment

### Local Development vs Production Differences

- Local: Use a local PostgreSQL database via DATABASE_URL; ensure AWS
  credentials are valid for testing
- Production: Use managed database and S3; restrict IAM policies; enforce HTTPS
  for NEXTAUTH_URL and NEXT_PUBLIC_AWS_BUCKET_URL
- Local development can run without email service; production should always have
  RESEND_API_KEY configured
- Enable VECTOR_RENDER in production for optimal PDF quality; disable in
  development for faster iteration
- Use TEST_EMAIL environment variable in test-email.ts to specify recipient for
  email testing
- **New**: Local development uses test Stripe keys; production uses live keys
- **New**: Queue monitoring requires CRON_SECRET in production; optional in
  development
- **New**: Marketplace features can be enabled/disabled per environment using
  feature flags
- **New**: Admin account seeding requires ADMIN_PASSWORD in development; use
  secure provisioning in production

### Email Testing and Validation

- Use the provided test-email.ts script to validate email configuration
- Set TEST_EMAIL environment variable to specify test recipient
- Verify both password reset and welcome email functionality
- Check console logs for email service initialization status
- Email functionality gracefully degrades when RESEND_API_KEY is missing
- **New**: Test contact form submissions to verify CONTACT_INBOX_EMAIL
  configuration

### Security Best Practices

- Use high-entropy secrets for all sensitive variables (minimum 16 characters)
- Never commit secrets to version control; use environment-specific files
- Rotate secrets regularly and implement zero-downtime rotation with
  AUTH_SECRET_1/2/3
- Restrict AWS IAM permissions to minimum required for S3 operations
- Validate all environment variables at startup using the built-in validation
  system
- Use HTTPS for all external-facing URLs (NEXTAUTH_URL,
  NEXT_PUBLIC_AWS_BUCKET_URL)
- **New**: Verify Stripe webhook signatures to prevent fraudulent requests
- **New**: Secure queue drain endpoints with CRON_SECRET authentication
- **New**: Isolate marketplace operations with dedicated secrets and feature
  flags
- **New**: Use offline credential guards for testing environments to prevent
  accidental credential access

### Environment Validation and Health Checks

- The application includes comprehensive environment validation that runs at
  startup
- Critical errors prevent boot in worker processes but log warnings in
  request-serving processes
- Validation checks include: database connectivity, session secret strength,
  queue timing relationships, and optional feature availability
- Use the validation results to monitor deployment health and configuration
  drift
- **New**: Stripe configuration validation warns when payment features are
  disabled
- **New**: Queue timing validation prevents double-claiming and job stalling
- **New**: Marketplace readiness checks validate feature flag combinations
