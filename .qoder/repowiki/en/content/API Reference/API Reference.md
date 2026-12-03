# API Reference

<cite>
**Referenced Files in This Document**
- [src/app/api/register/route.ts](file://src/app/api/register/route.ts)
- [src/app/api/submissions/route.ts](file://src/app/api/submissions/route.ts)
- [src/app/api/submissions/[id]/route.ts](file://src/app/api/submissions/[id]/route.ts)
- [src/app/api/submissions/[id]/pdf/route.ts](file://src/app/api/submissions/[id]/pdf/route.ts)
- [src/app/api/submissions/from-template/route.ts](file://src/app/api/submissions/from-template/route.ts)
- [src/app/api/admin/submissions/route.ts](file://src/app/api/admin/submissions/route.ts)
- [src/app/api/admin/submissions/[id]/route.ts](file://src/app/api/admin/submissions/[id]/route.ts)
- [src/app/api/upload/presign/route.ts](file://src/app/api/upload/presign/route.ts)
- [src/app/api/auth/[...nextauth]/route.ts](file://src/app/api/auth/[...nextauth]/route.ts)
- [src/app/api/assets/route.ts](file://src/app/api/assets/route.ts)
- [src/app/api/assets/[assetId]/route.ts](file://src/app/api/assets/[assetId]/route.ts)
- [src/app/api/templates/public/route.ts](file://src/app/api/templates/public/route.ts)
- [src/app/api/templates/[id]/elements/route.ts](file://src/app/api/templates/[id]/elements/route.ts)
- [src/app/api/orders/route.ts](file://src/app/api/orders/route.ts)
- [src/app/api/pricing/public/route.ts](file://src/app/api/pricing/public/route.ts)
- [src/app/api/ai/books/route.ts](file://src/app/api/ai/books/route.ts)
- [src/app/api/ai/books/[id]/route.ts](file://src/app/api/ai/books/[id]/route.ts)
- [src/app/api/ai/drain/route.ts](file://src/app/api/ai/drain/route.ts)
- [src/app/api/render/drain/route.ts](file://src/app/api/render/drain/route.ts)
- [src/app/api/marketplace/checkout/route.ts](file://src/app/api/marketplace/checkout/route.ts)
- [src/app/api/marketplace/listings/route.ts](file://src/app/api/marketplace/listings/route.ts)
- [src/app/api/marketplace/listings/[id]/route.ts](file://src/app/api/marketplace/listings/[id]/route.ts)
- [src/app/api/marketplace/quotes/route.ts](file://src/app/api/marketplace/quotes/route.ts)
- [src/app/api/marketplace/quotes/[id]/route.ts](file://src/app/api/marketplace/quotes/[id]/route.ts)
- [src/app/api/marketplace/earnings/route.ts](file://src/app/api/marketplace/earnings/route.ts)
- [src/app/api/marketplace/media/[id]/route.ts](file://src/app/api/marketplace/media/[id]/route.ts)
- [src/app/api/admin/marketplace/route.ts](file://src/app/api/admin/marketplace/route.ts)
- [src/app/api/admin/marketplace/finance/route.ts](file://src/app/api/admin/marketplace/finance/route.ts)
- [src/app/api/admin/marketplace/pricing/route.ts](file://src/app/api/admin/marketplace/pricing/route.ts)
- [src/app/api/admin/marketplace/production/route.ts](file://src/app/api/admin/marketplace/production/route.ts)
- [src/app/api/contact/route.ts](file://src/app/api/contact/route.ts)
- [src/app/api/health/route.ts](file://src/app/api/health/route.ts)
- [src/app/api/production/v1/jobs/route.ts](file://src/app/api/production/v1/jobs/route.ts)
- [src/app/api/production/v1/jobs/[id]/route.ts](file://src/app/api/production/v1/jobs/[id]/route.ts)
- [src/app/api/production/v1/reprints/[[...path]]/route.ts](file://src/app/api/production/v1/reprints/[[...path]]/route.ts)
- [src/lib/ai/ai-book-job.ts](file://src/lib/ai/ai-book-job.ts)
- [src/lib/ai/pipeline.ts](file://src/lib/ai/pipeline.ts)
- [src/lib/queue-drain.ts](file://src/lib/queue-drain.ts)
- [src/workers/ai-book-worker.ts](file://src/workers/ai-book-worker.ts)
- [src/auth.ts](file://src/auth.ts)
- [src/lib/constants.ts](file://src/lib/constants.ts)
- [src/lib/s3.ts](file://src/lib/s3.ts)
- [src/lib/pdf/generate.ts](file://src/lib/pdf/generate.ts)
- [src/lib/prisma.ts](file://src/lib/prisma.ts)
- [src/lib/pricing/config.ts](file://src/lib/pricing/config.ts)
- [src/lib/pricing/engine.ts](file://src/lib/pricing/engine.ts)
- [src/lib/pricing/schema.ts](file://src/lib/pricing/schema.ts)
- [prisma/schema.prisma](file://prisma/schema.prisma)
- [src/middleware.ts](file://src/middleware.ts)
- [package.json](file://package.json)
- [.github/workflows/drain.yml](file://.github/workflows/drain.yml)
</cite>

## Update Summary
**Changes Made**
- Added comprehensive Marketplace APIs documentation including checkout, listings, quotes, earnings, and media endpoints
- Documented Admin Marketplace APIs for finance management, pricing configuration, and production oversight
- Added Payment Reconciliation APIs for financial tracking and dispute resolution
- Included Contact APIs for customer support and communication
- Added Health Check APIs for system monitoring and status reporting
- Documented Production v1 APIs for job management and reprint operations
- Updated architecture diagrams to reflect new marketplace ecosystem
- Enhanced authentication requirements for marketplace-specific endpoints
- Added new error codes and response schemas for marketplace operations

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
This document provides comprehensive API documentation for Titchybook Creator. It covers authentication via NextAuth integration, user registration, submission management (CRUD, status updates, bulk retrieval), PDF generation for booklet creation, file upload workflows including presigned URL generation, assets management, templates system, orders and pricing services, AI book generation capabilities, and the newly expanded marketplace ecosystem. The marketplace features include checkout processing, listing management, quote generation, earnings tracking, and media handling. The system also includes dedicated serverless queue drain endpoints that process background jobs on a scheduled basis, enabling asynchronous processing without requiring long-lived worker processes.

The marketplace ecosystem enables authors to publish their books as commercial products, manage listings, handle customer orders, track earnings, and provide media assets. The admin marketplace APIs provide oversight for finance management, pricing configuration, and production monitoring. All marketplace operations are secured with appropriate authentication and authorization controls.

## Project Structure
The API surface is implemented as Next.js App Router API routes under src/app/api. Authentication is handled by NextAuth with JWT session strategy. Data persistence uses Prisma ORM against a PostgreSQL database. AWS S3 is used for file storage with signed URLs for uploads and downloads. The system now includes dedicated endpoints for assets, templates, orders, pricing services, AI book generation with background workers, serverless queue drain endpoints, marketplace operations, admin marketplace controls, payment reconciliation, contact management, health checks, and production job management.

```mermaid
graph TB
subgraph "Authentication & Core"
REG["POST /api/register"]
NEXTAUTH["[...nextauth] handlers"]
HEALTH["GET /api/health"]
end
subgraph "Submission Management"
SUB_GETALL["GET /api/submissions"]
SUB_CREATE["POST /api/submissions"]
SUB_FROM_TEMPLATE["POST /api/submissions/from-template"]
SUB_GETONE["GET /api/submissions/[id]"]
SUB_PDF_GEN["POST /api/submissions/[id]/pdf"]
end
subgraph "AI Book Generation"
AI_BOOKS["POST /api/ai/books"]
AI_STATUS["GET /api/ai/books/:id"]
AI_DRAIN["POST /api/ai/drain"]
WORKER["AI Book Worker"]
PIPELINE["AI Pipeline Processing"]
end
subgraph "Marketplace Ecosystem"
CHECKOUT["POST /api/marketplace/checkout"]
LISTINGS["/api/marketplace/listings/*"]
QUOTES["/api/marketplace/quotes/*"]
EARNINGS["GET /api/marketplace/earnings"]
MEDIA["GET /api/marketplace/media/:id"]
ADMIN_MARKETPLACE["Admin Marketplace APIs"]
end
subgraph "Production & Jobs"
PROD_JOBS["/api/production/v1/jobs/*"]
REPRINTS["/api/production/v1/reprints/*"]
RENDER_DRAIN["POST /api/render/drain"]
RENDER_WORKER["Render Worker"]
end
subgraph "Admin Operations"
ADMIN_SUB_ALL["GET /api/admin/submissions"]
ADMIN_SUB_PATCH["PATCH /api/admin/submissions/[id]"]
ADMIN_FINANCE["GET /api/admin/marketplace/finance"]
ADMIN_PRICING["GET /api/admin/marketplace/pricing"]
ADMIN_PRODUCTION["GET /api/admin/marketplace/production"]
end
subgraph "File Management"
PRESIGN["GET /api/upload/presign"]
ASSETS["/api/assets/*"]
end
subgraph "Template System"
TEMPLATES_PUBLIC["GET /api/templates/public"]
TEMPLATES_ELEMENTS["GET /api/templates/[id]/elements"]
end
subgraph "Order & Pricing"
ORDERS["/api/orders/*"]
PRICING_PUBLIC["GET /api/pricing/public"]
end
subgraph "Support & Monitoring"
CONTACT["POST /api/contact"]
QUEUE_HEALTH["GET /api/queue/health"]
end
subgraph "Libraries & Services"
AUTH["NextAuth (JWT)"]
PRISMA["Prisma Client"]
S3LIB["AWS S3 Client + Presigner"]
PDFGEN["PDF Generation"]
PRICING["Pricing Engine"]
AICORE["AI Core Services"]
QUEUE["Queue Drain System"]
MARKETPLACE["Marketplace Engine"]
end
subgraph "External Services"
DB["PostgreSQL (via Prisma)"]
S3["S3 Bucket"]
OPENAI["OpenAI API"]
GITHUB["GitHub Actions"]
STRIPE["Stripe Payment Gateway"]
end
REG --> AUTH
SUB_GETALL --> AUTH
SUB_CREATE --> AUTH
SUB_FROM_TEMPLATE --> AUTH
SUB_GETONE --> AUTH
SUB_PDF_GEN --> AUTH
AI_BOOKS --> AUTH
AI_STATUS --> AUTH
AI_DRAIN --> QUEUE
RENDER_DRAIN --> QUEUE
CHECKOUT --> AUTH
LISTINGS --> AUTH
QUOTES --> AUTH
EARNINGS --> AUTH
MEDIA --> AUTH
ADMIN_MARKETPLACE --> AUTH
PROD_JOBS --> AUTH
REPRINTS --> AUTH
WORKER --> PIPELINE
PIPELINE --> AICORE
ADMIN_SUB_ALL --> AUTH
ADMIN_SUB_PATCH --> AUTH
ASSETS --> AUTH
TEMPLATES_PUBLIC --> AUTH
TEMPLATES_ELEMENTS --> AUTH
ORDERS --> AUTH
PRICING_PUBLIC --> AUTH
CONTACT --> AUTH
HEALTH --> AUTH
SUB_GETALL --> PRISMA
SUB_CREATE --> PRISMA
SUB_FROM_TEMPLATE --> PRISMA
SUB_GETONE --> PRISMA
ADMIN_SUB_ALL --> PRISMA
ADMIN_SUB_PATCH --> PRISMA
ASSETS --> PRISMA
TEMPLATES_PUBLIC --> PRISMA
TEMPLATES_ELEMENTS --> PRISMA
ORDERS --> PRISMA
AI_BOOKS --> PRISMA
AI_STATUS --> PRISMA
WORKER --> PRISMA
PIPELINE --> PRISMA
AI_DRAIN --> PRISMA
RENDER_DRAIN --> PRISMA
QUEUE --> PRISMA
CHECKOUT --> PRISMA
LISTINGS --> PRISMA
QUOTES --> PRISMA
EARNINGS --> PRISMA
PROD_JOBS --> PRISMA
REPRINTS --> PRISMA
PRESIGN --> S3LIB
SUB_PDF_GEN --> PDFGEN
PDFGEN --> S3LIB
PRICING_PUBLIC --> PRICING
PRICING --> PRISMA
AICORE --> OPENAI
S3LIB --> S3
PRISMA --> DB
GITHUB --> AI_DRAIN
GITHUB --> RENDER_DRAIN
MARKETPLACE --> STRIPE
```

**Diagram sources**
- [src/app/api/register/route.ts:1-47](file://src/app/api/register/route.ts#L1-L47)
- [src/app/api/submissions/route.ts:1-147](file://src/app/api/submissions/route.ts#L1-L147)
- [src/app/api/submissions/from-template/route.ts:1-100](file://src/app/api/submissions/from-template/route.ts#L1-L100)
- [src/app/api/submissions/[id]/route.ts:1-177](file://src/app/api/submissions/[id]/route.ts#L1-L177)
- [src/app/api/submissions/[id]/pdf/route.ts](file://src/app/api/submissions/[id]/pdf/route.ts#L1-L27)
- [src/app/api/ai/books/route.ts:1-53](file://src/app/api/ai/books/route.ts#L1-L53)
- [src/app/api/ai/books/[id]/route.ts:1-36](file://src/app/api/ai/books/[id]/route.ts#L1-L36)
- [src/app/api/ai/drain/route.ts:1-28](file://src/app/api/ai/drain/route.ts#L1-L28)
- [src/app/api/render/drain/route.ts:1-27](file://src/app/api/render/drain/route.ts#L1-L27)
- [src/app/api/marketplace/checkout/route.ts](file://src/app/api/marketplace/checkout/route.ts)
- [src/app/api/marketplace/listings/route.ts](file://src/app/api/marketplace/listings/route.ts)
- [src/app/api/marketplace/listings/[id]/route.ts](file://src/app/api/marketplace/listings/[id]/route.ts)
- [src/app/api/marketplace/quotes/route.ts](file://src/app/api/marketplace/quotes/route.ts)
- [src/app/api/marketplace/quotes/[id]/route.ts](file://src/app/api/marketplace/quotes/[id]/route.ts)
- [src/app/api/marketplace/earnings/route.ts](file://src/app/api/marketplace/earnings/route.ts)
- [src/app/api/marketplace/media/[id]/route.ts](file://src/app/api/marketplace/media/[id]/route.ts)
- [src/app/api/admin/marketplace/route.ts](file://src/app/api/admin/marketplace/route.ts)
- [src/app/api/admin/marketplace/finance/route.ts](file://src/app/api/admin/marketplace/finance/route.ts)
- [src/app/api/admin/marketplace/pricing/route.ts](file://src/app/api/admin/marketplace/pricing/route.ts)
- [src/app/api/admin/marketplace/production/route.ts](file://src/app/api/admin/marketplace/production/route.ts)
- [src/app/api/contact/route.ts](file://src/app/api/contact/route.ts)
- [src/app/api/health/route.ts](file://src/app/api/health/route.ts)
- [src/app/api/production/v1/jobs/route.ts](file://src/app/api/production/v1/jobs/route.ts)
- [src/app/api/production/v1/jobs/[id]/route.ts](file://src/app/api/production/v1/jobs/[id]/route.ts)
- [src/app/api/production/v1/reprints/[[...path]]/route.ts](file://src/app/api/production/v1/reprints/[[...path]]/route.ts)
- [src/workers/ai-book-worker.ts:1-34](file://src/workers/ai-book-worker.ts#L1-L34)
- [src/lib/ai/pipeline.ts:1-365](file://src/lib/ai/pipeline.ts#L1-L365)
- [src/lib/queue-drain.ts:1-91](file://src/lib/queue-drain.ts#L1-L91)
- [src/app/api/admin/submissions/route.ts:1-38](file://src/app/api/admin/submissions/route.ts#L1-L38)
- [src/app/api/admin/submissions/[id]/route.ts](file://src/app/api/admin/submissions/[id]/route.ts#L1-L63)
- [src/app/api/upload/presign/route.ts:1-38](file://src/app/api/upload/presign/route.ts#L1-L38)
- [src/app/api/auth/[...nextauth]/route.ts](file://src/app/api/auth/[...nextauth]/route.ts#L1-L3)
- [src/app/api/assets/route.ts:1-89](file://src/app/api/assets/route.ts#L1-L89)
- [src/app/api/assets/[assetId]/route.ts:1-52](file://src/app/api/assets/[assetId]/route.ts#L1-L52)
- [src/app/api/templates/public/route.ts:1-35](file://src/app/api/templates/public/route.ts#L1-L35)
- [src/app/api/templates/[id]/elements/route.ts:1-178](file://src/app/api/templates/[id]/elements/route.ts#L1-L178)
- [src/app/api/orders/route.ts:1-131](file://src/app/api/orders/route.ts#L1-L131)
- [src/app/api/pricing/public/route.ts:1-31](file://src/app/api/pricing/public/route.ts#L1-L31)
- [src/auth.ts:1-80](file://src/auth.ts#L1-L80)
- [src/lib/s3.ts:1-81](file://src/lib/s3.ts#L1-L81)
- [src/lib/pdf/generate.ts:1-112](file://src/lib/pdf/generate.ts#L1-L112)
- [src/lib/prisma.ts:1-10](file://src/lib/prisma.ts#L1-L10)
- [src/lib/pricing/config.ts](file://src/lib/pricing/config.ts)
- [src/lib/pricing/engine.ts](file://src/lib/pricing/engine.ts)
- [src/lib/pricing/schema.ts](file://src/lib/pricing/schema.ts)
- [.github/workflows/drain.yml:1-44](file://.github/workflows/drain.yml#L1-L44)

**Section sources**
- [src/app/api/register/route.ts:1-47](file://src/app/api/register/route.ts#L1-L47)
- [src/app/api/submissions/route.ts:1-147](file://src/app/api/submissions/route.ts#L1-L147)
- [src/app/api/submissions/from-template/route.ts:1-100](file://src/app/api/submissions/from-template/route.ts#L1-L100)
- [src/app/api/submissions/[id]/route.ts:1-177](file://src/app/api/submissions/[id]/route.ts#L1-L177)
- [src/app/api/submissions/[id]/pdf/route.ts](file://src/app/api/submissions/[id]/pdf/route.ts#L1-L27)
- [src/app/api/ai/books/route.ts:1-53](file://src/app/api/ai/books/route.ts#L1-L53)
- [src/app/api/ai/books/[id]/route.ts:1-36](file://src/app/api/ai/books/[id]/route.ts#L1-L36)
- [src/app/api/ai/drain/route.ts:1-28](file://src/app/api/ai/drain/route.ts#L1-L28)
- [src/app/api/render/drain/route.ts:1-27](file://src/app/api/render/drain/route.ts#L1-L27)
- [src/app/api/marketplace/checkout/route.ts](file://src/app/api/marketplace/checkout/route.ts)
- [src/app/api/marketplace/listings/route.ts](file://src/app/api/marketplace/listings/route.ts)
- [src/app/api/marketplace/listings/[id]/route.ts](file://src/app/api/marketplace/listings/[id]/route.ts)
- [src/app/api/marketplace/quotes/route.ts](file://src/app/api/marketplace/quotes/route.ts)
- [src/app/api/marketplace/quotes/[id]/route.ts](file://src/app/api/marketplace/quotes/[id]/route.ts)
- [src/app/api/marketplace/earnings/route.ts](file://src/app/api/marketplace/earnings/route.ts)
- [src/app/api/marketplace/media/[id]/route.ts](file://src/app/api/marketplace/media/[id]/route.ts)
- [src/app/api/admin/marketplace/route.ts](file://src/app/api/admin/marketplace/route.ts)
- [src/app/api/admin/marketplace/finance/route.ts](file://src/app/api/admin/marketplace/finance/route.ts)
- [src/app/api/admin/marketplace/pricing/route.ts](file://src/app/api/admin/marketplace/pricing/route.ts)
- [src/app/api/admin/marketplace/production/route.ts](file://src/app/api/admin/marketplace/production/route.ts)
- [src/app/api/contact/route.ts](file://src/app/api/contact/route.ts)
- [src/app/api/health/route.ts](file://src/app/api/health/route.ts)
- [src/app/api/production/v1/jobs/route.ts](file://src/app/api/production/v1/jobs/route.ts)
- [src/app/api/production/v1/jobs/[id]/route.ts](file://src/app/api/production/v1/jobs/[id]/route.ts)
- [src/app/api/production/v1/reprints/[[...path]]/route.ts](file://src/app/api/production/v1/reprints/[[...path]]/route.ts)
- [src/workers/ai-book-worker.ts:1-34](file://src/workers/ai-book-worker.ts#L1-L34)
- [src/lib/ai/pipeline.ts:1-365](file://src/lib/ai/pipeline.ts#L1-L365)
- [src/lib/queue-drain.ts:1-91](file://src/lib/queue-drain.ts#L1-L91)
- [src/app/api/admin/submissions/route.ts:1-38](file://src/app/api/admin/submissions/route.ts#L1-L38)
- [src/app/api/admin/submissions/[id]/route.ts](file://src/app/api/admin/submissions/[id]/route.ts#L1-L63)
- [src/app/api/upload/presign/route.ts:1-38](file://src/app/api/upload/presign/route.ts#L1-L38)
- [src/app/api/auth/[...nextauth]/route.ts](file://src/app/api/auth/[...nextauth]/route.ts#L1-L3)
- [src/app/api/assets/route.ts:1-89](file://src/app/api/assets/route.ts#L1-L89)
- [src/app/api/assets/[assetId]/route.ts:1-52](file://src/app/api/assets/[assetId]/route.ts#L1-L52)
- [src/app/api/templates/public/route.ts:1-35](file://src/app/api/templates/public/route.ts#L1-L35)
- [src/app/api/templates/[id]/elements/route.ts:1-178](file://src/app/api/templates/[id]/elements/route.ts#L1-L178)
- [src/app/api/orders/route.ts:1-131](file://src/app/api/orders/route.ts#L1-L131)
- [src/app/api/pricing/public/route.ts:1-31](file://src/app/api/pricing/public/route.ts#L1-L31)
- [src/auth.ts:1-80](file://src/auth.ts#L1-L80)
- [src/lib/s3.ts:1-81](file://src/lib/s3.ts#L1-L81)
- [src/lib/pdf/generate.ts:1-112](file://src/lib/pdf/generate.ts#L1-L112)
- [src/lib/prisma.ts:1-10](file://src/lib/prisma.ts#L1-L10)
- [src/lib/pricing/config.ts](file://src/lib/pricing/config.ts)
- [src/lib/pricing/engine.ts](file://src/lib/pricing/engine.ts)
- [src/lib/pricing/schema.ts](file://src/lib/pricing/schema.ts)
- [prisma/schema.prisma:1-275](file://prisma/schema.prisma#L1-L275)
- [src/middleware.ts:1-6](file://src/middleware.ts#L1-L6)
- [package.json:1-48](file://package.json#L1-L48)
- [.github/workflows/drain.yml:1-44](file://.github/workflows/drain.yml#L1-L44)

## Core Components
- Authentication: NextAuth with Credentials provider and JWT session strategy. Exposes handlers for NextAuth and an auth helper for route guards.
- Data Access: Prisma client configured globally with support for new Asset, Order, Template, AiBookJob, and marketplace entities.
- Storage: AWS S3 via client and presigner; helpers for presigned upload/download and key building.
- PDF Generation: Asynchronous pipeline to compose A4 landscape PDFs from 8 images and upload to S3.
- Pricing Engine: Dynamic pricing calculation with configurable zones, weight bands, and currency rates.
- Template System: Published template management with element extraction and asset resolution.
- AI Book Generation: Autonomous book creation pipeline with multi-stage processing, rate limiting, and background workers.
- Queue Drain System: Serverless queue processing with bounded execution budgets and lease-based job recovery.
- Marketplace Engine: Commercial product management with checkout processing, listing administration, quote generation, earnings tracking, and media handling.
- Production Management: Job lifecycle management with reprint capabilities and production oversight.

**Section sources**
- [src/auth.ts:1-80](file://src/auth.ts#L1-L80)
- [src/lib/prisma.ts:1-10](file://src/lib/prisma.ts#L1-L10)
- [src/lib/s3.ts:1-81](file://src/lib/s3.ts#L1-L81)
- [src/lib/pdf/generate.ts:1-112](file://src/lib/pdf/generate.ts#L1-L112)
- [src/lib/pricing/config.ts](file://src/lib/pricing/config.ts)
- [src/lib/pricing/engine.ts](file://src/lib/pricing/engine.ts)
- [src/lib/ai/ai-book-job.ts:1-173](file://src/lib/ai/ai-book-job.ts#L1-L173)
- [src/lib/ai/pipeline.ts:1-365](file://src/lib/ai/pipeline.ts#L1-L365)
- [src/lib/queue-drain.ts:1-91](file://src/lib/queue-drain.ts#L1-L91)

## Architecture Overview
The API follows a layered architecture with expanded service capabilities including AI-powered book generation, marketplace commerce, and serverless queue processing:
- Routes: Define endpoints and request/response handling for all core services including marketplace operations.
- Auth: Enforce session checks and role-based access on app endpoints with marketplace-specific permissions; the health endpoint is unauthenticated and the queue-drain cron endpoint authenticates with CRON_SECRET instead of a session.
- Validation: Zod schemas for request bodies across all services including marketplace data validation.
- Persistence: Prisma models for Users, Submissions, Assets, Orders, Templates, AiBookJobs, and marketplace entities.
- Storage: S3 for images, generated PDFs, and marketplace media assets.
- PDF Engine: pdf-lib composition with image processing.
- Pricing Engine: Configurable pricing calculations with currency conversion and marketplace pricing profiles.
- Template Engine: Template-based submission creation with element inheritance.
- AI Pipeline: Multi-stage autonomous book generation with background workers and lease-based job processing.
- Queue Drain: Serverless queue processing with bounded execution budgets and GitHub Actions scheduling.
- Marketplace Pipeline: End-to-end commerce workflow from listing creation to order fulfillment and earnings distribution.

```mermaid
sequenceDiagram
participant Client as "Client"
participant Cron as "GitHub Actions"
participant Route as "API Route"
participant Auth as "NextAuth (auth)"
participant Queue as "Queue Drain"
participant Marketplace as "Marketplace Engine"
participant DB as "Prisma"
participant S3 as "S3"
participant Pricing as "Pricing Engine"
participant AIWorker as "AI Worker"
participant OpenAI as "OpenAI API"
participant Stripe as "Stripe Gateway"
Client->>Route : "HTTP Request"
Route->>Auth : "auth()"
Auth-->>Route : "Session { user.id, role }"
alt "Unauthorized"
Route-->>Client : "401 Unauthorized"
else "Authorized"
Route->>DB : "Read/Write"
DB-->>Route : "Data"
opt "Upload/PDF/Pricing/AI/Marketplace"
Route->>S3 : "Presigned URL / Upload"
Route->>Pricing : "Calculate Price"
Pricing-->>Route : "Pricing Result"
Route->>Marketplace : "Process Checkout/Listings"
Marketplace->>Stripe : "Payment Processing"
Stripe-->>Marketplace : "Payment Confirmation"
Route->>AIWorker : "Enqueue AI Job"
AIWorker->>OpenAI : "Generate Content"
OpenAI-->>AIWorker : "AI Response"
AIWorker->>DB : "Update Job Status"
S3-->>Route : "Success"
end
Route-->>Client : "2xx JSON"
end
Cron->>Route : "Scheduled Drain Request"
Route->>Queue : "isCronAuthorized()"
Queue-->>Route : "Authorization Check"
Route->>Queue : "runDrain(claim, process, budget)"
Queue->>DB : "Claim Jobs"
DB-->>Queue : "Due Jobs"
Queue->>DB : "Process Jobs"
DB-->>Queue : "Job Results"
Queue-->>Route : "Drain Summary"
Route-->>Cron : "Queue Statistics"
```

**Diagram sources**
- [src/app/api/submissions/route.ts:1-147](file://src/app/api/submissions/route.ts#L1-L147)
- [src/app/api/admin/submissions/route.ts:1-38](file://src/app/api/admin/submissions/route.ts#L1-L38)
- [src/app/api/upload/presign/route.ts:1-38](file://src/app/api/upload/presign/route.ts#L1-L38)
- [src/app/api/submissions/[id]/pdf/route.ts](file://src/app/api/submissions/[id]/pdf/route.ts#L1-L27)
- [src/app/api/orders/route.ts:1-131](file://src/app/api/orders/route.ts#L1-L131)
- [src/app/api/pricing/public/route.ts:1-31](file://src/app/api/pricing/public/route.ts#L1-L31)
- [src/app/api/ai/books/route.ts:1-53](file://src/app/api/ai/books/route.ts#L1-L53)
- [src/app/api/ai/drain/route.ts:1-28](file://src/app/api/ai/drain/route.ts#L1-L28)
- [src/app/api/render/drain/route.ts:1-27](file://src/app/api/render/drain/route.ts#L1-L27)
- [src/app/api/marketplace/checkout/route.ts](file://src/app/api/marketplace/checkout/route.ts)
- [src/app/api/marketplace/listings/route.ts](file://src/app/api/marketplace/listings/route.ts)
- [src/app/api/marketplace/quotes/route.ts](file://src/app/api/marketplace/quotes/route.ts)
- [src/app/api/marketplace/earnings/route.ts](file://src/app/api/marketplace/earnings/route.ts)
- [src/workers/ai-book-worker.ts:1-34](file://src/workers/ai-book-worker.ts#L1-L34)
- [src/lib/ai/pipeline.ts:1-365](file://src/lib/ai/pipeline.ts#L1-L365)
- [src/lib/queue-drain.ts:1-91](file://src/lib/queue-drain.ts#L1-L91)
- [src/auth.ts:1-80](file://src/auth.ts#L1-L80)
- [src/lib/prisma.ts:1-10](file://src/lib/prisma.ts#L1-L10)
- [src/lib/s3.ts:1-81](file://src/lib/s3.ts#L1-L81)
- [src/lib/pricing/engine.ts](file://src/lib/pricing/engine.ts)
- [.github/workflows/drain.yml:1-44](file://.github/workflows/drain.yml#L1-L44)

## Detailed Component Analysis

### Authentication Endpoints
- Endpoint: [src/app/api/auth/[...nextauth]/route.ts](file://src/app/api/auth/[...nextauth]/route.ts#L1-L3)
  - Methods: GET, POST
  - Purpose: Delegates NextAuth handlers for sign-in/sign-out and session management.
  - Authentication requirement: None for handlers themselves; routes are protected by NextAuth and middleware.
  - Response: NextAuth-managed session cookies and redirects as per NextAuth configuration.

- Session Guard:
  - Route protection uses the auth helper imported from [src/auth.ts:1-80](file://src/auth.ts#L1-L80).
  - Middleware enforces auth for protected paths: [src/middleware.ts:1-6](file://src/middleware.ts#L1-L6).

- Roles:
  - Users have role "USER".
  - Admins have role "ADMIN". Checked in admin endpoints.
  - Marketplace roles include author permissions for listing management and earnings access.

**Section sources**
- [src/app/api/auth/[...nextauth]/route.ts](file://src/app/api/auth/[...nextauth]/route.ts#L1-L3)
- [src/auth.ts:1-80](file://src/auth.ts#L1-L80)
- [src/middleware.ts:1-6](file://src/middleware.ts#L1-L6)

### User Registration
- Endpoint: POST /api/register
- Request body schema:
  - name: string (required)
  - email: string (valid email)
  - password: string (minimum 8 characters)
- Response:
  - 201 Created on success with { success: true }
  - 400 Bad Request on validation failure or duplicate email
  - 500 Internal Server Error on unexpected errors
- Behavior:
  - Validates input with Zod.
  - Checks uniqueness by email.
  - Hashes password and creates user record.

curl example:
- curl -X POST https://your-host/api/register -H "Content-Type: application/json" -d '{"name":"Alice","email":"alice@example.com","password":"securepass"}'

**Section sources**
- [src/app/api/register/route.ts:1-47](file://src/app/api/register/route.ts#L1-L47)
- [src/lib/constants.ts:1-49](file://src/lib/constants.ts#L1-L49)

### Submission Management

#### List Submissions (User)
- Endpoint: GET /api/submissions
- Authentication: Required (JWT session)
- Response: { submissions: Submission[] }
- Notes: Returns only submissions owned by the current user, ordered by creation date descending.

**Section sources**
- [src/app/api/submissions/route.ts:1-147](file://src/app/api/submissions/route.ts#L1-L147)

#### Create Submission (User)
- Endpoint: POST /api/submissions
- Authentication: Required (JWT session)
- Request body schema:
  - images: array of 8 entries
    - pageLabel: enum value from PAGE_LABELS
    - s3Key: string (non-empty)
    - order: integer between 0 and 7
    - originalFilename: string (non-empty)
    - mimeType: string (non-empty)
- Validation:
  - Ensures exactly 8 unique page labels.
  - Uses Zod schema for request parsing.
- Response:
  - 201 Created with { submission: { id, status } }
  - 400 Bad Request on validation or missing labels
  - 500 Internal Server Error on unexpected errors
- Behavior:
  - Creates submission and associated images in a transaction.
  - Triggers asynchronous PDF generation.

curl example:
- curl -X POST https://your-host/api/submissions -H "Authorization: Bearer <JWT>" -H "Content-Type: application/json" -d '{"images":[{"pageLabel":"FRONT_COVER","s3Key":"...","order":0,"originalFilename":"cover.jpg","mimeType":"image/jpeg"},{"pageLabel":"PAGE_2","s3Key":"...","order":1,"originalFilename":"page2.jpg","mimeType":"image/jpeg"},...]}' 

**Section sources**
- [src/app/api/submissions/route.ts:1-147](file://src/app/api/submissions/route.ts#L1-L147)
- [src/lib/constants.ts:1-49](file://src/lib/constants.ts#L1-L49)

#### Create Submission from Template (User)
- Endpoint: POST /api/submissions/from-template
- Authentication: Required (JWT session)
- Request body schema:
  - templateId: string (required)
- Validation:
  - Ensures template exists and is approved.
  - Copies template page metadata and scene data.
- Response:
  - 201 Created with { submission: { id, templateId, templateVersion, status } }
  - 400 Bad Request on validation failures
  - 404 Not Found if template not found
  - 500 Internal Server Error on unexpected errors
- Behavior:
  - Creates a new submission instance from a published template.
  - Preserves template metadata and page structure.
  - Initializes with empty user layer elements.

curl example:
- curl -X POST https://your-host/api/submissions/from-template -H "Authorization: Bearer <JWT>" -H "Content-Type: application/json" -d '{"templateId":"template-id"}'

**Section sources**
- [src/app/api/submissions/from-template/route.ts:1-100](file://src/app/api/submissions/from-template/route.ts#L1-L100)

#### Get Submission (User/Admin)
- Endpoint: GET /api/submissions/[id]
- Authentication: Required (JWT session)
- Authorization: Owner of submission OR ADMIN
- Response:
  - { submission: Submission, pdfDownloadUrl: string|null }
  - pdfDownloadUrl is a presigned URL if pdfS3Key exists
- Behavior:
  - Fetches submission with images ordered by position.
  - Generates presigned download URL for PDF if present.

curl example:
- curl -X GET https://your-host/api/submissions/<submission-id> -H "Authorization: Bearer <JWT>"

**Section sources**
- [src/app/api/submissions/[id]/route.ts:1-177](file://src/app/api/submissions/[id]/route.ts#L1-L177)
- [src/lib/s3.ts:1-81](file://src/lib/s3.ts#L1-L81)

#### Regenerate PDF (User/Admin)
- Endpoint: POST /api/submissions/[id]/pdf
- Authentication: Required (JWT session)
- Authorization: Owner of submission OR ADMIN
- Response:
  - 200 OK with { success: true, pdfS3Key }
  - 401 Unauthorized
  - 500 Internal Server Error on generation failure
- Behavior:
  - Invokes PDF generation pipeline.

curl example:
- curl -X POST https://your-host/api/submissions/<submission-id>/pdf -H "Authorization: Bearer <JWT>"

**Section sources**
- [src/app/api/submissions/[id]/pdf/route.ts](file://src/app/api/submissions/[id]/pdf/route.ts#L1-L27)
- [src/lib/pdf/generate.ts:1-112](file://src/lib/pdf/generate.ts#L1-L112)

#### Admin: List Submissions with Presigned PDF URLs
- Endpoint: GET /api/admin/submissions
- Authentication: Required (JWT session)
- Authorization: ADMIN
- Query parameters:
  - status: optional filter by SubmissionStatus
- Response:
  - { submissions: Submission[] } with pdfDownloadUrl generated via presigned URL if pdfS3Key exists
- Behavior:
  - Retrieves all submissions optionally filtered by status.
  - Builds presigned download URLs for PDFs.

curl example:
- curl -X GET 'https://your-host/api/admin/submissions?status=PENDING' -H "Authorization: Bearer <ADMIN-JWT>"

**Section sources**
- [src/app/api/admin/submissions/route.ts:1-38](file://src/app/api/admin/submissions/route.ts#L1-L38)
- [src/lib/s3.ts:1-81](file://src/lib/s3.ts#L1-L81)

#### Admin: Approve/Reject Submission
- Endpoint: PATCH /api/admin/submissions/[id]
- Authentication: Required (JWT session)
- Authorization: ADMIN
- Request body schema:
  - action: "APPROVE" | "REJECT"
  - rejectionReason: string (optional when rejecting)
- Response:
  - 200 OK with updated submission
  - 400 Bad Request on invalid payload
  - 403 Forbidden if not admin
  - 404 Not Found if submission does not exist
  - 500 Internal Server Error on unexpected errors
- Behavior:
  - Updates status and clears/rejects reason accordingly.

curl example:
- curl -X PATCH https://your-host/api/admin/submissions/<submission-id> -H "Authorization: Bearer <ADMIN-JWT>" -H "Content-Type: application/json" -d '{"action":"APPROVE"}'

**Section sources**
- [src/app/api/admin/submissions/[id]/route.ts](file://src/app/api/admin/submissions/[id]/route.ts#L1-L63)
- [src/lib/constants.ts:1-49](file://src/lib/constants.ts#L1-L49)

### AI Book Generation

#### Start AI Book Creation Job
- Endpoint: POST /api/ai/books
- Authentication: Required (JWT session)
- Rate Limiting: Per-user rate limit of one request every 10 seconds
- Active Job Limits: Maximum 2 concurrent jobs per user (configurable via AI_MAX_ACTIVE_JOBS)
- Request body schema:
  - concept: string (required, 1-2000 characters)
  - templateId: string (optional, must be an approved template)
- Response:
  - 202 Accepted with { jobId: string }
  - 400 Bad Request on validation failure
  - 401 Unauthorized if no valid session
  - 429 Too Many Requests if rate limited or too many active jobs
  - 503 Service Unavailable if AI is not configured
  - 500 Internal Server Error on unexpected failures
- Behavior:
  - Validates request format and user session.
  - Applies per-user rate limiting (10-second cooldown).
  - Checks active job count against maximum limit.
  - Verifies AI configuration availability.
  - Creates queued job and returns job ID for status polling.

curl example:
- curl -X POST https://your-host/api/ai/books -H "Authorization: Bearer <JWT>" -H "Content-Type: application/json" -d '{"concept":"A children\'s story about space exploration","templateId":"template-id"}'

**Section sources**
- [src/app/api/ai/books/route.ts:1-53](file://src/app/api/ai/books/route.ts#L1-L53)
- [src/lib/ai/ai-book-job.ts:1-173](file://src/lib/ai/ai-book-job.ts#L1-L173)

#### Poll AI Book Job Status
- Endpoint: GET /api/ai/books/:id
- Authentication: Required (JWT session)
- Authorization: Job owner or ADMIN
- Response:
  - 200 OK with { id, status, stage, submissionId, errorMessage, qaReport }
  - 401 Unauthorized if no valid session
  - 403 Forbidden if not job owner and not admin
  - 404 Not Found if job doesn't exist
- Status Values:
  - QUEUED: Job is waiting to be processed
  - PROCESSING: Job is currently being executed
  - COMPLETED: Job finished successfully
  - FAILED: Job failed after exhausting retry attempts
- Stage Values:
  - CONCEPT: Selecting appropriate template
  - CONTENT: Generating content plan
  - COMPOSE: Creating submission instance
  - RENDER: Generating PDF
  - QA: Quality assurance review
- Behavior:
  - Validates user session and authorization.
  - Retrieves job details from database.
  - Returns current job state and any error information.
  - Includes QA report if available.

curl example:
- curl -X GET https://your-host/api/ai/books/job-id -H "Authorization: Bearer <JWT>"

**Section sources**
- [src/app/api/ai/books/[id]/route.ts:1-36](file://src/app/api/ai/books/[id]/route.ts#L1-L36)

#### AI Book Pipeline Stages
The AI book generation follows a multi-stage pipeline:

1. **CONCEPT Stage**: Resolves which template to use based on user concept or explicit template selection
2. **CONTENT Stage**: Generates validated content plan for template text slots using OpenAI
3. **COMPOSE Stage**: Creates submission instance with generated content and template overrides
4. **RENDER Stage**: Queues PDF rendering job and waits for completion
5. **QA Stage**: Runs automated quality assurance and auto-approves passing submissions

```mermaid
flowchart TD
Start(["AI Book Job Started"]) --> Concept["CONCEPT: Resolve Template"]
Concept --> Content["CONTENT: Generate Content Plan"]
Content --> Compose["COMPOSE: Create Submission"]
Compose --> Render["RENDER: Generate PDF"]
Render --> QA["QA: Quality Assurance"]
QA --> Decision{"QA Pass?"}
Decision --> |Yes| Approve["Auto-Approve Submission"]
Decision --> |No| Retry{"Retryable?"}
Retry --> |Yes| Content
Retry --> |No| Fail["Mark as Failed"]
Approve --> Complete(["Job Completed"])
Fail --> Complete
```

**Diagram sources**
- [src/lib/ai/pipeline.ts:49-55](file://src/lib/ai/pipeline.ts#L49-L55)
- [src/lib/ai/pipeline.ts:178-297](file://src/lib/ai/pipeline.ts#L178-L297)

#### AI Book Worker Processing
Background workers process AI book jobs asynchronously:
- Workers poll for jobs every 2 seconds (configurable via AI_WORKER_POLL_MS)
- Jobs are claimed with lease-based locking to prevent concurrent processing
- Heartbeat mechanism ensures workers maintain ownership during long-running tasks
- Failed jobs are retried with exponential backoff up to maxAttempts (default: 3)

**Section sources**
- [src/workers/ai-book-worker.ts:1-34](file://src/workers/ai-book-worker.ts#L1-L34)
- [src/lib/ai/ai-book-job.ts:63-88](file://src/lib/ai/ai-book-job.ts#L63-L88)

### Marketplace APIs

#### Checkout Processing
- Endpoint: POST /api/marketplace/checkout
- Authentication: Required (JWT session)
- Request body schema:
  - listingId: string (required)
  - quantity: number (required, positive)
  - shippingAddress: object (required)
  - paymentMethod: string (required)
- Response:
  - 201 Created with { orderId, checkoutUrl, paymentIntent }
  - 400 Bad Request on validation failures
  - 404 Not Found if listing not found
  - 500 Internal Server Error on payment processing failures
- Behavior:
  - Validates listing availability and pricing.
  - Processes payment through Stripe gateway.
  - Creates order with sealed quote for audit trail.
  - Returns checkout URL for payment completion.

#### Listing Management
- Endpoint: GET /api/marketplace/listings
- Authentication: Required (JWT session)
- Authorization: Author of listings or ADMIN
- Response:
  - { listings: Listing[], total: number, page: number }
- Behavior:
  - Returns user's marketplace listings with pagination.
  - Includes pricing, availability, and sales statistics.

- Endpoint: POST /api/marketplace/listings
- Authentication: Required (JWT session)
- Authorization: Author of submission
- Request body schema:
  - submissionId: string (required)
  - title: string (required)
  - description: string (required)
  - price: number (required, positive)
  - tags: string[] (optional)
- Response:
  - 201 Created with { listing: Listing }
  - 400 Bad Request on validation failures
  - 403 Forbidden if not submission owner

- Endpoint: PUT /api/marketplace/listings/[id]
- Authentication: Required (JWT session)
- Authorization: Author of listing or ADMIN
- Request body schema:
  - title?: string
  - description?: string
  - price?: number
  - tags?: string[]
  - isActive?: boolean
- Response:
  - 200 OK with updated listing
  - 404 Not Found if listing not found

#### Quote Generation
- Endpoint: GET /api/marketplace/quotes
- Authentication: Required (JWT session)
- Response:
  - { quotes: Quote[], total: number }
- Behavior:
  - Returns user's marketplace quotes with status tracking.

- Endpoint: GET /api/marketplace/quotes/[id]
- Authentication: Required (JWT session)
- Authorization: Quote owner or ADMIN
- Response:
  - { quote: Quote, items: QuoteItem[] }
- Behavior:
  - Returns detailed quote information with line items.

#### Earnings Tracking
- Endpoint: GET /api/marketplace/earnings
- Authentication: Required (JWT session)
- Authorization: Author or ADMIN
- Query parameters:
  - startDate: string (optional, ISO date)
  - endDate: string (optional, ISO date)
  - currency: string (optional, defaults to USD)
- Response:
  - { earnings: Earning[], summary: EarningsSummary }
- Behavior:
  - Aggregates earnings from completed orders.
  - Calculates platform fees and author payouts.
  - Supports currency conversion and filtering.

#### Media Management
- Endpoint: GET /api/marketplace/media/[id]
- Authentication: Required (JWT session)
- Authorization: Media owner or ADMIN
- Response:
  - { media: MediaAsset, downloadUrl: string }
- Behavior:
  - Returns marketplace media assets with presigned download URLs.
  - Supports various media formats including images and documents.

**Section sources**
- [src/app/api/marketplace/checkout/route.ts](file://src/app/api/marketplace/checkout/route.ts)
- [src/app/api/marketplace/listings/route.ts](file://src/app/api/marketplace/listings/route.ts)
- [src/app/api/marketplace/listings/[id]/route.ts](file://src/app/api/marketplace/listings/[id]/route.ts)
- [src/app/api/marketplace/quotes/route.ts](file://src/app/api/marketplace/quotes/route.ts)
- [src/app/api/marketplace/quotes/[id]/route.ts](file://src/app/api/marketplace/quotes/[id]/route.ts)
- [src/app/api/marketplace/earnings/route.ts](file://src/app/api/marketplace/earnings/route.ts)
- [src/app/api/marketplace/media/[id]/route.ts](file://src/app/api/marketplace/media/[id]/route.ts)

### Admin Marketplace APIs

#### Finance Management
- Endpoint: GET /api/admin/marketplace/finance
- Authentication: Required (JWT session)
- Authorization: ADMIN
- Query parameters:
  - status: string (optional, filter by transaction status)
  - startDate: string (optional, ISO date)
  - endDate: string (optional, ISO date)
- Response:
  - { transactions: Transaction[], summary: FinancialSummary }
- Behavior:
  - Provides comprehensive financial overview of marketplace operations.
  - Includes revenue, fees, refunds, and payout tracking.

#### Pricing Configuration
- Endpoint: GET /api/admin/marketplace/pricing
- Authentication: Required (JWT session)
- Authorization: ADMIN
- Response:
  - { pricingProfiles: PricingProfile[], marketRates: MarketRates }
- Behavior:
  - Manages marketplace-wide pricing configurations.
  - Supports dynamic pricing adjustments and regional variations.

#### Production Oversight
- Endpoint: GET /api/admin/marketplace/production
- Authentication: Required (JWT session)
- Authorization: ADMIN
- Query parameters:
  - status: string (optional, filter by production status)
  - type: string (optional, filter by production type)
- Response:
  - { productions: Production[], metrics: ProductionMetrics }
- Behavior:
  - Monitors production pipeline and fulfillment status.
  - Provides analytics on production efficiency and bottlenecks.

**Section sources**
- [src/app/api/admin/marketplace/route.ts](file://src/app/api/admin/marketplace/route.ts)
- [src/app/api/admin/marketplace/finance/route.ts](file://src/app/api/admin/marketplace/finance/route.ts)
- [src/app/api/admin/marketplace/pricing/route.ts](file://src/app/api/admin/marketplace/pricing/route.ts)
- [src/app/api/admin/marketplace/production/route.ts](file://src/app/api/admin/marketplace/production/route.ts)

### Contact APIs

#### Submit Contact Form
- Endpoint: POST /api/contact
- Authentication: Optional (for authenticated users)
- Request body schema:
  - name: string (required)
  - email: string (required, valid email)
  - subject: string (required)
  - message: string (required, min 10 characters)
  - category: string (optional, support category)
- Response:
  - 201 Created with { ticketId: string, status: "submitted" }
  - 400 Bad Request on validation failures
  - 500 Internal Server Error on email delivery failures
- Behavior:
  - Validates contact form data.
  - Creates support ticket in database.
  - Sends notification email to support team.
  - Returns ticket ID for follow-up.

curl example:
- curl -X POST https://your-host/api/contact -H "Content-Type: application/json" -d '{"name":"John Doe","email":"john@example.com","subject":"Order Issue","message":"Need help with my recent order","category":"support"}'

**Section sources**
- [src/app/api/contact/route.ts](file://src/app/api/contact/route.ts)

### Health Check APIs

#### System Health Status
- Endpoint: GET /api/health
- Authentication: None
- Response:
  - 200 OK with { status: "healthy", timestamp: string, version: string, services: ServiceHealth[] }
  - 503 Service Unavailable if critical services are down
- Behavior:
  - Checks database connectivity.
  - Verifies S3 storage accessibility.
  - Tests external service dependencies.
  - Returns comprehensive health status for monitoring systems.

curl example:
- curl -X GET https://your-host/api/health

**Section sources**
- [src/app/api/health/route.ts](file://src/app/api/health/route.ts)

### Production v1 APIs

#### Job Management
- Endpoint: GET /api/production/v1/jobs
- Authentication: Required (JWT session)
- Authorization: Job owner or ADMIN
- Query parameters:
  - status: string (optional, filter by job status)
  - type: string (optional, filter by job type)
  - page: number (optional, pagination)
  - limit: number (optional, pagination)
- Response:
  - { jobs: Job[], total: number, page: number }
- Behavior:
  - Lists production jobs with filtering and pagination.
  - Includes job metadata, status, and progress information.

- Endpoint: GET /api/production/v1/jobs/[id]
- Authentication: Required (JWT session)
- Authorization: Job owner or ADMIN
- Response:
  - { job: Job, artifacts: Artifact[], logs: LogEntry[] }
- Behavior:
  - Returns detailed job information with artifacts and logs.
  - Supports real-time status updates.

#### Reprint Operations
- Endpoint: POST /api/production/v1/reprints
- Authentication: Required (JWT session)
- Authorization: Order owner or ADMIN
- Request body schema:
  - orderId: string (required)
  - quantity: number (required, positive)
  - options: ReprintOptions (optional)
- Response:
  - 201 Created with { reprintId: string, estimatedDelivery: string }
  - 400 Bad Request on validation failures
  - 404 Not Found if order not found
- Behavior:
  - Creates reprint order from existing purchase.
  - Validates reprint eligibility and pricing.
  - Initiates production workflow.

**Section sources**
- [src/app/api/production/v1/jobs/route.ts](file://src/app/api/production/v1/jobs/route.ts)
- [src/app/api/production/v1/jobs/[id]/route.ts](file://src/app/api/production/v1/jobs/[id]/route.ts)
- [src/app/api/production/v1/reprints/[[...path]]/route.ts](file://src/app/api/production/v1/reprints/[[...path]]/route.ts)

### Queue Drain Endpoints

#### AI Book Queue Drain
- Endpoint: POST /api/ai/drain
- Authentication: Required (Bearer token with CRON_SECRET)
- Method: POST or GET
- Purpose: Serverless queue drain for AI book jobs, invoked on schedule by GitHub Actions
- Security: Requires Bearer token matching CRON_SECRET environment variable
- Response:
  - 200 OK with { queue: "ai", claimed: number, finished: number, yielded: number }
  - 401 Unauthorized if CRON_SECRET is missing or invalid
- Behavior:
  - Validates CRON_SECRET via Bearer token authentication.
  - Claims due AI book jobs from the queue.
  - Processes jobs within a bounded time budget (default: 45 seconds).
  - Abandons in-flight jobs when budget expires for later resumption.
  - Returns statistics about claimed, finished, and yielded jobs.

curl example:
- curl -X POST https://your-host/api/ai/drain -H "authorization: Bearer $CRON_SECRET"

**Section sources**
- [src/app/api/ai/drain/route.ts:1-28](file://src/app/api/ai/drain/route.ts#L1-L28)
- [src/lib/queue-drain.ts:1-91](file://src/lib/queue-drain.ts#L1-L91)

#### Render Queue Drain
- Endpoint: POST /api/render/drain
- Authentication: Required (Bearer token with CRON_SECRET)
- Method: POST or GET
- Purpose: Serverless queue drain for render jobs, invoked on schedule by GitHub Actions
- Security: Requires Bearer token matching CRON_SECRET environment variable
- Response:
  - 200 OK with { queue: "render", claimed: number, finished: number, yielded: number }
  - 401 Unauthorized if CRON_SECRET is missing or invalid
- Behavior:
  - Validates CRON_SECRET via Bearer token authentication.
  - Claims due render jobs from the queue.
  - Processes jobs within a bounded time budget (default: 45 seconds).
  - Abandons in-flight jobs when budget expires for later resumption.
  - Returns statistics about claimed, finished, and yielded jobs.

curl example:
- curl -X POST https://your-host/api/render/drain -H "authorization: Bearer $CRON_SECRET"

**Section sources**
- [src/app/api/render/drain/route.ts:1-27](file://src/app/api/render/drain/route.ts#L1-L27)
- [src/lib/queue-drain.ts:1-91](file://src/lib/queue-drain.ts#L1-L91)

#### Queue Drain System Architecture
The queue drain system provides bounded, resume-based processing for serverless environments:

```mermaid
flowchart TD
Schedule["GitHub Actions Schedule<br/>Every 5 minutes"] --> Auth["Bearer Token Auth<br/>CRON_SECRET"]
Auth --> Budget["Time Budget Check<br/>45 seconds default"]
Budget --> Claim["Claim Due Jobs"]
Claim --> Process["Process Jobs"]
Process --> BudgetCheck{"Budget Remaining?"}
BudgetCheck --> |Yes| Process
BudgetCheck --> |No| Yield["Yield In-Flight Job<br/>Resume Later"]
Yield --> Stats["Return Statistics"]
Process --> Stats
Stats --> Complete["Complete"]
```

**Diagram sources**
- [src/lib/queue-drain.ts:38-90](file://src/lib/queue-drain.ts#L38-L90)
- [.github/workflows/drain.yml:27-43](file://.github/workflows/drain.yml#L27-L43)

**Section sources**
- [src/lib/queue-drain.ts:1-91](file://src/lib/queue-drain.ts#L1-L91)
- [.github/workflows/drain.yml:1-44](file://.github/workflows/drain.yml#L1-L44)

### Assets Management

#### List User Assets
- Endpoint: GET /api/assets
- Authentication: Required (JWT session)
- Response:
  - { assets: Asset[] }
  - Each asset includes downloadUrl and previewUrl pointing to proxy endpoints
- Behavior:
  - Returns all assets owned by the current user.
  - Generates proxy URLs to avoid CORS issues.

#### Create Asset
- Endpoint: POST /api/assets
- Authentication: Required (JWT session)
- Request body schema:
  - s3Key: string (must start with "assets/{userId}/")
  - originalFilename: string (required)
  - mimeType: enum from ACCEPTED_IMAGE_TYPES
  - fileSize: number (positive, <= MAX_FILE_SIZE)
  - width: number (optional, positive, <= 20000)
  - height: number (optional, positive, <= 20000)
- Response:
  - 201 Created with asset details and presigned download URL
  - 400 Bad Request on validation or storage key errors
  - 500 Internal Server Error on unexpected errors
- Behavior:
  - Validates S3 storage key ownership.
  - Creates asset record in database.
  - Generates presigned download URL for immediate access.

#### Delete Asset
- Endpoint: DELETE /api/assets/[assetId]
- Authentication: Required (JWT session)
- Authorization: Asset owner
- Response:
  - 200 OK with { success: true }
  - 403 Forbidden if not asset owner
  - 404 Not Found if asset doesn't exist
  - 500 Internal Server Error on deletion failure
- Behavior:
  - Deletes asset from both S3 and database.
  - Continues database deletion even if S3 deletion fails.

curl example:
- curl -X POST https://your-host/api/assets -H "Authorization: Bearer <JWT>" -H "Content-Type: application/json" -d '{"s3Key":"assets/user123/image.jpg","originalFilename":"image.jpg","mimeType":"image/jpeg","fileSize":102400}'
- curl -X DELETE https://your-host/api/assets/asset-id -H "Authorization: Bearer <JWT>"

**Section sources**
- [src/app/api/assets/route.ts:1-89](file://src/app/api/assets/route.ts#L1-L89)
- [src/app/api/assets/[assetId]/route.ts:1-52](file://src/app/api/assets/[assetId]/route.ts#L1-L52)
- [src/lib/constants.ts:1-49](file://src/lib/constants.ts#L1-L49)
- [src/lib/s3.ts:1-81](file://src/lib/s3.ts#L1-L81)

### Templates System

#### List Public Templates
- Endpoint: GET /api/templates/public
- Authentication: Required (JWT session)
- Response:
  - { templates: TemplatePreview[] }
  - Each template includes id, title, and createdAt
- Behavior:
  - Returns all approved templates available for public use.
  - Ordered by creation date descending.

#### Get Template Elements
- Endpoint: GET /api/templates/[id]/elements
- Authentication: Required (JWT session)
- Authorization:
  - Admin users
  - Approved templates (publicly usable)
  - Users who own a submission linked to this template
- Response:
  - { templateId, templateVersion, templateElements, templateAssets }
  - templateElements: array of page elements with elementJson
  - templateAssets: resolved asset metadata with downloadUrl
- Behavior:
  - Supports both new TemplateElement storage and legacy sceneJson fallback.
  - Extracts asset IDs from element JSON and resolves asset metadata.
  - Returns proxy URLs for asset downloads.

curl example:
- curl -X GET https://your-host/api/templates/public -H "Authorization: Bearer <JWT>"
- curl -X GET https://your-host/api/templates/template-id/elements -H "Authorization: Bearer <JWT>"

**Section sources**
- [src/app/api/templates/public/route.ts:1-35](file://src/app/api/templates/public/route.ts#L1-L35)
- [src/app/api/templates/[id]/elements/route.ts:1-178](file://src/app/api/templates/[id]/elements/route.ts#L1-L178)

### Orders Management

#### List User Orders
- Endpoint: GET /api/orders
- Authentication: Required (JWT session)
- Response:
  - { orders: Order[] }
  - Each order includes submission metadata (id, title, status)
- Behavior:
  - Returns all orders owned by the current user.
  - Ordered by creation date descending.

#### Create Order
- Endpoint: POST /api/orders
- Authentication: Required (JWT session)
- Request body schema:
  - submissionId: string (required)
  - zone: string (required, must be in enabledZones)
  - quantity: number (required, positive)
  - currency: string (optional, defaults to DEFAULT_CURRENCY)
  - shippingAddress: { recipientName, line1, line2?, city, postalCode, countryCode, phone }
- Validation:
  - Ensures submission exists and belongs to user.
  - Verifies submission status is APPROVED.
  - Confirms PDF is ready for the submission.
  - Validates shipping zone availability.
- Response:
  - 201 Created with full order details including pricing breakdown
  - 400 Bad Request on validation failures
  - 403 Forbidden if submission doesn't belong to user
  - 404 Not Found if submission not found
  - 500 Internal Server Error on calculation failures
- Behavior:
  - Loads pricing configuration dynamically.
  - Calculates costs using pricing engine.
  - Creates order with all pricing details.

curl example:
- curl -X POST https://your-host/api/orders -H "Authorization: Bearer <JWT>" -H "Content-Type: application/json" -d '{"submissionId":"submission-id","zone":"EU","quantity":3,"shippingAddress":{"recipientName":"John Doe","line1":"123 Main St","city":"Budapest","postalCode":"1010","countryCode":"HU","phone":"+36123456789"}}'

**Section sources**
- [src/app/api/orders/route.ts:1-131](file://src/app/api/orders/route.ts#L1-L131)
- [src/lib/pricing/config.ts](file://src/lib/pricing/config.ts)
- [src/lib/pricing/engine.ts](file://src/lib/pricing/engine.ts)
- [src/lib/pricing/schema.ts](file://src/lib/pricing/schema.ts)

### Pricing Configuration

#### Get Public Pricing Configuration
- Endpoint: GET /api/pricing/public
- Authentication: Required (JWT session)
- Response:
  - { enabledZones, weightBands, weightPerBookGrams, priceTiers, shippingTable, handlingFixedHuf, handlingPercent, currencyRates, pricingConfigVersion }
- Behavior:
  - Returns pricing configuration safe for client-side use.
  - Filters out admin-only metadata.
  - Includes currency conversion rates for client-side calculations.

**Section sources**
- [src/app/api/pricing/public/route.ts:1-31](file://src/app/api/pricing/public/route.ts#L1-L31)
- [src/lib/pricing/config.ts](file://src/lib/pricing/config.ts)

### Upload Workflow

#### Presigned Upload URL
- Endpoint: GET /api/upload/presign
- Authentication: Required (JWT session)
- Query parameters:
  - filename: required
  - contentType: required (must be one of accepted image MIME types)
  - submissionId: required
  - pageLabel: required
- Response:
  - { uploadUrl: string, s3Key: string }
- Behavior:
  - Validates required parameters and content type.
  - Builds S3 key using helper and returns a presigned PUT URL.
  - Upload window: 10 minutes.

curl example:
- curl -X GET 'https://your-host/api/upload/presign?filename=front-cover.jpg&contentType=image/jpeg&submissionId=<uuid>&pageLabel=FRONT_COVER' -H "Authorization: Bearer <JWT>"

**Section sources**
- [src/app/api/upload/presign/route.ts:1-38](file://src/app/api/upload/presign/route.ts#L1-L38)
- [src/lib/constants.ts:1-49](file://src/lib/constants.ts#L1-L49)
- [src/lib/s3.ts:1-81](file://src/lib/s3.ts#L1-L81)

#### File Upload Workflow
- Steps:
  1. Call presign endpoint to obtain uploadUrl and s3Key.
  2. Upload file directly to S3 using the returned uploadUrl.
  3. Store s3Key along with metadata (pageLabel, order, filenames) in a submission.
- Notes:
  - Accepted content types: JPEG, PNG, WebP.
  - Maximum file size is enforced in constants.

**Section sources**
- [src/app/api/upload/presign/route.ts:1-38](file://src/app/api/upload/presign/route.ts#L1-L38)
- [src/lib/constants.ts:1-49](file://src/lib/constants.ts#L1-L49)
- [src/lib/s3.ts:1-81](file://src/lib/s3.ts#L1-L81)

### PDF Generation Pipeline
- Endpoint: POST /api/submissions/[id]/pdf (also invoked internally)
- Flow:
  1. Lock submission by setting status to PROCESSING.
  2. Fetch 8 images by pageLabel from DB.
  3. Download images from S3.
  4. Process images (resize, crop, rotate) in parallel.
  5. Compose A4 landscape PDF using pdf-lib.
  6. Upload PDF to S3 and update submission with pdfS3Key.
  7. Reset status to PENDING (admin approval required after regeneration).
- Response:
  - 200 OK with { success: true, pdfS3Key }
  - 500 Internal Server Error on failure

```mermaid
flowchart TD
Start(["Start"]) --> Lock["Set status to PROCESSING"]
Lock --> Fetch["Fetch 8 images by pageLabel"]
Fetch --> Download["Download images from S3"]
Download --> Process["Process images in parallel"]
Process --> Compose["Compose A4 landscape PDF"]
Compose --> Upload["Upload PDF to S3"]
Upload --> Update["Update DB with pdfS3Key<br/>Reset status to PENDING"]
Update --> Done(["Done"])
```

**Diagram sources**
- [src/lib/pdf/generate.ts:1-112](file://src/lib/pdf/generate.ts#L1-L112)
- [src/lib/s3.ts:1-81](file://src/lib/s3.ts#L1-L81)
- [src/lib/constants.ts:1-49](file://src/lib/constants.ts#L1-L49)

**Section sources**
- [src/lib/pdf/generate.ts:1-112](file://src/lib/pdf/generate.ts#L1-L112)
- [src/lib/s3.ts:1-81](file://src/lib/s3.ts#L1-L81)
- [src/lib/constants.ts:1-49](file://src/lib/constants.ts#L1-L49)

### Data Models
```mermaid
erDiagram
USER {
string id PK
string email UK
string passwordHash
string name
string role
datetime createdAt
datetime updatedAt
}
ASSET {
string id PK
string userId FK
string s3Key
string originalFilename
string mimeType
int fileSize
int width
int height
datetime createdAt
}
SUBMISSION {
string id PK
string userId FK
string templateId FK
string status
string mode
string pdfS3Key
string previewS3Key
string rejectionReason
int editorVersion
int revision
datetime submittedAt
boolean aiGenerated
boolean qaSampled
datetime createdAt
datetime updatedAt
}
ORDER {
string id PK
string userId FK
string submissionId FK
string zone
int quantity
int weightGrams
int shippingBand
int unitPriceHuf
int printCostHuf
int handlingCostHuf
int shippingCostHuf
int discountHuf
int totalHuf
string currency
string status
int pricingConfigVersion
string recipientName
string line1
string line2
string city
string postalCode
string countryCode
string phone
datetime createdAt
}
TEMPLATE_ELEMENT {
string id PK
string templateId FK
string pageLabel
int order
string elementJson
datetime createdAt
}
SUBMISSION_PAGE {
string id PK
string submissionId FK
string pageLabel
string sceneJson
int order
int revision
string previewS3Key
string renderedPageS3Key
datetime createdAt
}
SUBMISSION_IMAGE {
string id PK
string submissionId FK
string pageLabel
string s3Key
int order
string originalFilename
string mimeType
datetime createdAt
}
AI_BOOK_JOB {
string id PK
string userId FK
string concept
string templateId
string submissionId
string renderJobId
string status
string stage
json stageOutput
int attempts
int maxAttempts
datetime nextAttemptAt
datetime leaseExpiresAt
string claimToken
string errorMessage
datetime startedAt
datetime completedAt
datetime createdAt
}
MARKETPLACE_LISTING {
string id PK
string userId FK
string submissionId FK
string title
string description
decimal price
string currency
string status
json metadata
datetime createdAt
datetime updatedAt
}
MARKETPLACE_ORDER {
string id PK
string userId FK
string listingId FK
string quoteId FK
string paymentIntentId
string status
json shippingAddress
decimal totalAmount
string currency
datetime createdAt
datetime updatedAt
}
QUOTE {
string id PK
string userId FK
string listingId FK
string orderId
string status
json items
decimal subtotal
decimal tax
decimal total
string currency
datetime createdAt
datetime updatedAt
}
EARNING {
string id PK
string userId FK
string orderId
string type
decimal amount
string currency
string status
datetime paidAt
datetime createdAt
}
MEDIA_ASSET {
string id PK
string userId FK
string listingId FK
string s3Key
string mimeType
string title
string description
datetime createdAt
}
TRANSACTION {
string id PK
string userId FK
string orderId
string type
decimal amount
string currency
string status
string providerTransactionId
datetime createdAt
}
USER ||--o{ ASSET : "owns"
USER ||--o{ SUBMISSION : "creates"
USER ||--o{ ORDER : "places"
USER ||--o{ AI_BOOK_JOB : "initiates"
USER ||--o{ MARKETPLACE_LISTING : "publishes"
USER ||--o{ MARKETPLACE_ORDER : "purchases"
USER ||--o{ QUOTE : "generates"
USER ||--o{ EARNING : "earns"
USER ||--o{ MEDIA_ASSET : "uploads"
USER ||--o{ TRANSACTION : "performs"
SUBMISSION ||--o{ SUBMISSION_IMAGE : "contains"
SUBMISSION ||--o{ SUBMISSION_PAGE : "contains"
SUBMISSION ||--o{ TEMPLATE_ELEMENT : "provides"
SUBMISSION ||--o{ AI_BOOK_JOB : "generated_by"
ASSET ||--|| SUBMISSION_IMAGE : "references"
ORDER ||--|| SUBMISSION : "orders"
MARKETPLACE_LISTING ||--o{ MARKETPLACE_ORDER : "sold_through"
MARKETPLACE_LISTING ||--o{ QUOTE : "quoted_for"
MARKETPLACE_LISTING ||--o{ MEDIA_ASSET : "has_media"
QUOTE ||--o{ MARKETPLACE_ORDER : "converts_to"
EARNING ||--|| MARKETPLACE_ORDER : "derived_from"
TRANSACTION ||--|| MARKETPLACE_ORDER : "related_to"
```

**Diagram sources**
- [prisma/schema.prisma:1-275](file://prisma/schema.prisma#L1-L275)

## Dependency Analysis
- Authentication: NextAuth (Credentials provider, JWT session).
- Validation: Zod schemas for requests across all services including marketplace data.
- Persistence: Prisma models for User, Submission, Asset, Order, TemplateElement, AiBookJob, and marketplace entities.
- Storage: AWS S3 client and presigner.
- PDF: pdf-lib for composition, sharp for image processing.
- Pricing: Dynamic pricing engine with configuration loading and marketplace pricing profiles.
- AI Services: OpenAI integration for content generation and template selection.
- Background Workers: Independent processes for asynchronous job processing.
- Queue Drain: Serverless queue processing with GitHub Actions scheduling.
- Payment Processing: Stripe integration for marketplace transactions.
- Email Services: Contact form processing and notification delivery.
- Health Monitoring: System health checks and dependency verification.
- Middleware: Protects routes under /dashboard, /create, /admin with marketplace-specific permissions.

```mermaid
graph LR
A["auth.ts"] --> B["[...nextauth] route"]
C["submissions/* routes"] --> D["prisma.ts"]
E["upload/presign route"] --> F["s3.ts"]
G["pdf/generate.ts"] --> F
G --> D
H["middleware.ts"] --> A
I["assets/* routes"] --> D
J["orders/* routes"] --> D
K["pricing/public route"] --> L["pricing/config.ts"]
M["templates/* routes"] --> D
N["templates/* routes"] --> O["pricing/engine.ts"]
P["ai/books/* routes"] --> Q["ai-book-job.ts"]
R["ai-book-worker.ts"] --> Q
Q --> S["pipeline.ts"]
S --> T["openai client"]
U["ai/drain route"] --> V["queue-drain.ts"]
W["render/drain route"] --> V
V --> X[".github/workflows/drain.yml"]
Y["marketplace/* routes"] --> Z["stripe.ts"]
Y --> AA["marketplace engine"]
BB["admin/marketplace/* routes"] --> CC["finance engine"]
DD["contact route"] --> EE["email service"]
FF["health route"] --> GG["system monitor"]
HH["production/v1/* routes"] --> II["job manager"]
```

**Diagram sources**
- [src/auth.ts:1-80](file://src/auth.ts#L1-L80)
- [src/app/api/submissions/route.ts:1-147](file://src/app/api/submissions/route.ts#L1-L147)
- [src/app/api/admin/submissions/route.ts:1-38](file://src/app/api/admin/submissions/route.ts#L1-L38)
- [src/app/api/upload/presign/route.ts:1-38](file://src/app/api/upload/presign/route.ts#L1-L38)
- [src/app/api/submissions/[id]/pdf/route.ts](file://src/app/api/submissions/[id]/pdf/route.ts#L1-L27)
- [src/app/api/assets/route.ts:1-89](file://src/app/api/assets/route.ts#L1-L89)
- [src/app/api/orders/route.ts:1-131](file://src/app/api/orders/route.ts#L1-L131)
- [src/app/api/pricing/public/route.ts:1-31](file://src/app/api/pricing/public/route.ts#L1-L31)
- [src/app/api/templates/[id]/elements/route.ts:1-178](file://src/app/api/templates/[id]/elements/route.ts#L1-L178)
- [src/app/api/ai/books/route.ts:1-53](file://src/app/api/ai/books/route.ts#L1-L53)
- [src/app/api/ai/drain/route.ts:1-28](file://src/app/api/ai/drain/route.ts#L1-L28)
- [src/app/api/render/drain/route.ts:1-27](file://src/app/api/render/drain/route.ts#L1-L27)
- [src/app/api/marketplace/checkout/route.ts](file://src/app/api/marketplace/checkout/route.ts)
- [src/app/api/marketplace/listings/route.ts](file://src/app/api/marketplace/listings/route.ts)
- [src/app/api/marketplace/quotes/route.ts](file://src/app/api/marketplace/quotes/route.ts)
- [src/app/api/marketplace/earnings/route.ts](file://src/app/api/marketplace/earnings/route.ts)
- [src/app/api/admin/marketplace/finance/route.ts](file://src/app/api/admin/marketplace/finance/route.ts)
- [src/app/api/contact/route.ts](file://src/app/api/contact/route.ts)
- [src/app/api/health/route.ts](file://src/app/api/health/route.ts)
- [src/app/api/production/v1/jobs/route.ts](file://src/app/api/production/v1/jobs/route.ts)
- [src/workers/ai-book-worker.ts:1-34](file://src/workers/ai-book-worker.ts#L1-L34)
- [src/lib/ai/ai-book-job.ts:1-173](file://src/lib/ai/ai-book-job.ts#L1-L173)
- [src/lib/ai/pipeline.ts:1-365](file://src/lib/ai/pipeline.ts#L1-L365)
- [src/lib/queue-drain.ts:1-91](file://src/lib/queue-drain.ts#L1-L91)
- [src/lib/prisma.ts:1-10](file://src/lib/prisma.ts#L1-L10)
- [src/lib/s3.ts:1-81](file://src/lib/s3.ts#L1-L81)
- [src/lib/pdf/generate.ts:1-112](file://src/lib/pdf/generate.ts#L1-L112)
- [src/lib/pricing/config.ts](file://src/lib/pricing/config.ts)
- [src/lib/pricing/engine.ts](file://src/lib/pricing/engine.ts)
- [src/middleware.ts:1-6](file://src/middleware.ts#L1-L6)
- [.github/workflows/drain.yml:1-44](file://.github/workflows/drain.yml#L1-L44)

**Section sources**
- [src/auth.ts:1-80](file://src/auth.ts#L1-L80)
- [src/lib/prisma.ts:1-10](file://src/lib/prisma.ts#L1-L10)
- [src/lib/s3.ts:1-81](file://src/lib/s3.ts#L1-L81)
- [src/lib/pdf/generate.ts:1-112](file://src/lib/pdf/generate.ts#L1-L112)
- [src/lib/pricing/config.ts](file://src/lib/pricing/config.ts)
- [src/lib/pricing/engine.ts](file://src/lib/pricing/engine.ts)
- [src/lib/ai/ai-book-job.ts:1-173](file://src/lib/ai/ai-book-job.ts#L1-L173)
- [src/lib/ai/pipeline.ts:1-365](file://src/lib/ai/pipeline.ts#L1-L365)
- [src/lib/queue-drain.ts:1-91](file://src/lib/queue-drain.ts#L1-L91)
- [src/workers/ai-book-worker.ts:1-34](file://src/workers/ai-book-worker.ts#L1-L34)
- [src/middleware.ts:1-6](file://src/middleware.ts#L1-L6)
- [.github/workflows/drain.yml:1-44](file://.github/workflows/drain.yml#L1-L44)

## Performance Considerations
- Asynchronous PDF generation: Background execution prevents blocking API responses.
- Parallel operations: Image downloads and processing are executed concurrently.
- Presigned URLs: Direct S3 uploads reduce server bandwidth and latency.
- Pagination: Admin listing supports filtering by status to limit result sets.
- Rate limiting: Per-user rate limiting for AI book creation (10-second cooldown) and active job limits (max 2 concurrent jobs per user).
- Template element caching: Template elements are resolved on-demand with asset metadata preloading.
- Pricing calculation: Dynamic configuration loading with client-side caching for public pricing data.
- AI job queuing: Background workers process AI jobs asynchronously with lease-based locking to prevent concurrent processing.
- Heartbeat mechanism: Workers maintain job ownership through periodic heartbeats during long-running AI operations.
- Retry logic: Failed AI jobs are retried with exponential backoff up to maximum attempts.
- Queue drain optimization: Bounded execution budgets prevent long-running functions while ensuring job progress through lease-based recovery.
- Scheduled processing: GitHub Actions triggers queue drains every 5 minutes for consistent background job processing.
- Marketplace caching: Listing data and pricing information cached for improved performance.
- Payment processing: Stripe webhooks handle async payment confirmation without blocking requests.
- Media optimization: Image resizing and compression for marketplace assets.
- Database indexing: Optimized queries for marketplace operations and earnings aggregation.

## Troubleshooting Guide
Common errors and resolutions:
- 401 Unauthorized
  - Cause: Missing or invalid JWT session.
  - Resolution: Authenticate via NextAuth and include a valid session.
- 403 Forbidden
  - Cause: Non-admin attempts admin endpoint or asset ownership violation.
  - Resolution: Use an admin account or ensure proper resource ownership.
- 400 Bad Request
  - Cause: Validation failures (missing fields, invalid content type, wrong number of images, duplicate labels, invalid template ID).
  - Resolution: Ensure request matches schemas and accepted content types.
- 404 Not Found
  - Cause: Submission ID not found or template not published.
  - Resolution: Verify submission ownership, admin privileges, or template approval status.
- 403 Forbidden (Orders)
  - Cause: Attempting to order a submission that isn't approved or doesn't have PDF ready.
  - Resolution: Ensure submission is APPROVED and PDF is generated.
- 429 Too Many Requests
  - Cause: AI book rate limiting exceeded or too many active jobs per user.
  - Resolution: Wait for rate limit cooldown or complete existing jobs before creating new ones.
- 503 Service Unavailable
  - Cause: AI assistant not configured (missing OPENAI_API_KEY).
  - Resolution: Configure OpenAI API key in environment variables.
- 500 Internal Server Error
  - Cause: Unexpected server errors during processing, PDF generation, or pricing calculation.
  - Resolution: Retry; check logs for detailed error messages.
- 401 Unauthorized (Queue Drain)
  - Cause: Missing or invalid CRON_SECRET Bearer token.
  - Resolution: Ensure CRON_SECRET is configured and included in Authorization header.
- 402 Payment Required (Marketplace)
  - Cause: Payment processing failed or insufficient funds.
  - Resolution: Verify payment method and billing information.
- 409 Conflict (Marketplace)
  - Cause: Duplicate listing or conflicting operation.
  - Resolution: Check for existing listings or pending operations.
- 413 Payload Too Large (Contact)
  - Cause: Message exceeds maximum size limit.
  - Resolution: Reduce message length or split into multiple contacts.

**Section sources**
- [src/app/api/register/route.ts:1-47](file://src/app/api/register/route.ts#L1-L47)
- [src/app/api/submissions/route.ts:1-147](file://src/app/api/submissions/route.ts#L1-L147)
- [src/app/api/submissions/from-template/route.ts:1-100](file://src/app/api/submissions/from-template/route.ts#L1-L100)
- [src/app/api/submissions/[id]/route.ts:1-177](file://src/app/api/submissions/[id]/route.ts#L1-L177)
- [src/app/api/admin/submissions/route.ts:1-38](file://src/app/api/admin/submissions/route.ts#L1-L38)
- [src/app/api/admin/submissions/[id]/route.ts](file://src/app/api/admin/submissions/[id]/route.ts#L1-L63)
- [src/app/api/upload/presign/route.ts:1-38](file://src/app/api/upload/presign/route.ts#L1-L38)
- [src/app/api/submissions/[id]/pdf/route.ts](file://src/app/api/submissions/[id]/pdf/route.ts#L1-L27)
- [src/app/api/assets/route.ts:1-89](file://src/app/api/assets/route.ts#L1-L89)
- [src/app/api/assets/[assetId]/route.ts:1-52](file://src/app/api/assets/[assetId]/route.ts#L1-L52)
- [src/app/api/templates/public/route.ts:1-35](file://src/app/api/templates/public/route.ts#L1-L35)
- [src/app/api/templates/[id]/elements/route.ts:1-178](file://src/app/api/templates/[id]/elements/route.ts#L1-L178)
- [src/app/api/orders/route.ts:1-131](file://src/app/api/orders/route.ts#L1-L131)
- [src/app/api/pricing/public/route.ts:1-31](file://src/app/api/pricing/public/route.ts#L1-L31)
- [src/app/api/ai/books/route.ts:1-53](file://src/app/api/ai/books/route.ts#L1-L53)
- [src/app/api/ai/books/[id]/route.ts:1-36](file://src/app/api/ai/books/[id]/route.ts#L1-L36)
- [src/app/api/ai/drain/route.ts:1-28](file://src/app/api/ai/drain/route.ts#L1-L28)
- [src/app/api/render/drain/route.ts:1-27](file://src/app/api/render/drain/route.ts#L1-L27)
- [src/app/api/marketplace/checkout/route.ts](file://src/app/api/marketplace/checkout/route.ts)
- [src/app/api/marketplace/listings/route.ts](file://src/app/api/marketplace/listings/route.ts)
- [src/app/api/marketplace/quotes/route.ts](file://src/app/api/marketplace/quotes/route.ts)
- [src/app/api/marketplace/earnings/route.ts](file://src/app/api/marketplace/earnings/route.ts)
- [src/app/api/admin/marketplace/finance/route.ts](file://src/app/api/admin/marketplace/finance/route.ts)
- [src/app/api/contact/route.ts](file://src/app/api/contact/route.ts)
- [src/app/api/health/route.ts](file://src/app/api/health/route.ts)
- [src/lib/queue-drain.ts:1-91](file://src/lib/queue-drain.ts#L1-L91)

## Conclusion
Titchybook Creator's API provides a comprehensive and scalable interface for user registration, submission management, PDF generation, asset management, template systems, order processing, autonomous AI book generation, and the complete marketplace ecosystem. The expanded API surface now includes dedicated endpoints for assets, templates, orders, pricing, AI-powered book creation, marketplace commerce operations, admin marketplace controls, payment reconciliation, contact management, health monitoring, and production job management, all built on the same robust foundation of NextAuth authentication, Zod validation, Prisma persistence, and AWS S3 storage.

The marketplace ecosystem enables authors to publish their books as commercial products, manage listings, handle customer orders, track earnings, and provide media assets. The admin marketplace APIs provide comprehensive oversight for finance management, pricing configuration, and production monitoring. The addition of contact APIs and health check endpoints enhances customer support and system monitoring capabilities. The production v1 APIs provide advanced job management and reprint functionality for enterprise-level operations.

The latest addition of serverless queue drain endpoints enables efficient background job processing without requiring long-lived worker processes. These endpoints are triggered by GitHub Actions on a scheduled basis and provide bounded execution with lease-based job recovery, making them ideal for serverless deployment environments like Vercel.

## Appendices

### API Versioning, Backward Compatibility, and Deprecation
- Versioning: No explicit API versioning scheme is implemented in the current codebase except for production v1 endpoints.
- Backward compatibility: Maintained by avoiding breaking changes to request/response shapes and using string enums for statuses.
- Deprecation policy: Not defined; consider introducing a version header and deprecation headers for future changes.

### Authentication Requirements
- All user-facing endpoints require a valid JWT session.
- Admin endpoints additionally require role "ADMIN".
- Template element endpoints have special authorization logic for approved templates and owned instances.
- AI book endpoints enforce per-user rate limiting and active job limits.
- Queue drain endpoints require Bearer token authentication with CRON_SECRET.
- Marketplace endpoints require author permissions for listing management and earnings access.
- Production endpoints require job ownership or admin privileges.

**Section sources**
- [src/auth.ts:1-80](file://src/auth.ts#L1-L80)
- [src/app/api/submissions/route.ts:1-147](file://src/app/api/submissions/route.ts#L1-L147)
- [src/app/api/admin/submissions/route.ts:1-38](file://src/app/api/admin/submissions/route.ts#L1-L38)
- [src/app/api/templates/[id]/elements/route.ts:1-178](file://src/app/api/templates/[id]/elements/route.ts#L1-L178)
- [src/app/api/ai/books/route.ts:1-53](file://src/app/api/ai/books/route.ts#L1-L53)
- [src/app/api/ai/drain/route.ts:1-28](file://src/app/api/ai/drain/route.ts#L1-L28)
- [src/app/api/render/drain/route.ts:1-27](file://src/app/api/render/drain/route.ts#L1-L27)
- [src/lib/queue-drain.ts:26-31](file://src/lib/queue-drain.ts#L26-L31)

### Request/Response Schemas

#### Authentication & Registration
- POST /api/register
  - Request: { name: string, email: string, password: string }
  - Response: 201 { success: true } or 400/500

#### Submission Management
- POST /api/submissions
  - Request: { images: ImageEntry[] (exactly 8) }
  - ImageEntry: { pageLabel, s3Key, order, originalFilename, mimeType }
  - Response: 201 { submission: { id, status } } or 400/500

- POST /api/submissions/from-template
  - Request: { templateId: string }
  - Response: 201 { submission: { id, templateId, templateVersion, status } } or 400/404/500

- GET /api/submissions
  - Response: { submissions: Submission[] }

- GET /api/submissions/[id]
  - Response: { submission, pdfDownloadUrl }

- POST /api/submissions/[id]/pdf
  - Response: 200 { success: true, pdfS3Key } or 500

#### AI Book Generation
- POST /api/ai/books
  - Request: { concept: string (1-2000 chars), templateId?: string }
  - Response: 202 { jobId: string } or 400/401/429/503/500

- GET /api/ai/books/:id
  - Response: { id: string, status: string, stage: string, submissionId?: string, errorMessage?: string, qaReport?: object }

#### Marketplace APIs
- POST /api/marketplace/checkout
  - Request: { listingId: string, quantity: number, shippingAddress: object, paymentMethod: string }
  - Response: 201 { orderId: string, checkoutUrl: string, paymentIntent: object } or 400/404/500

- GET /api/marketplace/listings
  - Response: { listings: Listing[], total: number, page: number }

- POST /api/marketplace/listings
  - Request: { submissionId: string, title: string, description: string, price: number, tags?: string[] }
  - Response: 201 { listing: Listing } or 400/403

- PUT /api/marketplace/listings/[id]
  - Request: { title?: string, description?: string, price?: number, tags?: string[], isActive?: boolean }
  - Response: 200 { listing: Listing } or 404

- GET /api/marketplace/quotes
  - Response: { quotes: Quote[], total: number }

- GET /api/marketplace/quotes/[id]
  - Response: { quote: Quote, items: QuoteItem[] }

- GET /api/marketplace/earnings
  - Query: { startDate?: string, endDate?: string, currency?: string }
  - Response: { earnings: Earning[], summary: EarningsSummary }

- GET /api/marketplace/media/[id]
  - Response: { media: MediaAsset, downloadUrl: string }

#### Admin Marketplace APIs
- GET /api/admin/marketplace/finance
  - Query: { status?: string, startDate?: string, endDate?: string }
  - Response: { transactions: Transaction[], summary: FinancialSummary }

- GET /api/admin/marketplace/pricing
  - Response: { pricingProfiles: PricingProfile[], marketRates: MarketRates }

- GET /api/admin/marketplace/production
  - Query: { status?: string, type?: string }
  - Response: { productions: Production[], metrics: ProductionMetrics }

#### Contact & Health APIs
- POST /api/contact
  - Request: { name: string, email: string, subject: string, message: string, category?: string }
  - Response: 201 { ticketId: string, status: "submitted" } or 400/500

- GET /api/health
  - Response: 200 { status: "healthy", timestamp: string, version: string, services: ServiceHealth[] } or 503

#### Production v1 APIs
- GET /api/production/v1/jobs
  - Query: { status?: string, type?: string, page?: number, limit?: number }
  - Response: { jobs: Job[], total: number, page: number }

- GET /api/production/v1/jobs/[id]
  - Response: { job: Job, artifacts: Artifact[], logs: LogEntry[] }

- POST /api/production/v1/reprints
  - Request: { orderId: string, quantity: number, options?: ReprintOptions }
  - Response: 201 { reprintId: string, estimatedDelivery: string } or 400/404

#### Queue Drain Endpoints
- POST /api/ai/drain
  - Authentication: Bearer token with CRON_SECRET
  - Response: 200 { queue: "ai", claimed: number, finished: number, yielded: number } or 401

- POST /api/render/drain
  - Authentication: Bearer token with CRON_SECRET
  - Response: 200 { queue: "render", claimed: number, finished: number, yielded: number } or 401

#### Admin Operations
- GET /api/admin/submissions
  - Query: status (optional)
  - Response: { submissions: Submission[] }

- PATCH /api/admin/submissions/[id]
  - Request: { action: "APPROVE"|"REJECT", rejectionReason? }
  - Response: 200 updated submission or 400/403/404/500

#### File Management
- GET /api/upload/presign
  - Query: filename, contentType, submissionId, pageLabel
  - Response: { uploadUrl, s3Key }

#### Assets Management
- GET /api/assets
  - Response: { assets: Asset[] }

- POST /api/assets
  - Request: { s3Key, originalFilename, mimeType, fileSize, width?, height? }
  - Response: 201 { asset: Asset & { downloadUrl: string } } or 400/500

- DELETE /api/assets/[assetId]
  - Response: 200 { success: true } or 403/404/500

#### Templates System
- GET /api/templates/public
  - Response: { templates: TemplatePreview[] }

- GET /api/templates/[id]/elements
  - Response: { templateId, templateVersion, templateElements, templateAssets }

#### Orders & Pricing
- GET /api/orders
  - Response: { orders: Order[] }

- POST /api/orders
  - Request: { submissionId, zone, quantity, currency?, shippingAddress }
  - Response: 201 { order: FullOrderDetails } or 400/403/404/500

- GET /api/pricing/public
  - Response: { enabledZones, weightBands, weightPerBookGrams, priceTiers, shippingTable, handlingFixedHuf, handlingPercent, currencyRates, pricingConfigVersion }

**Section sources**
- [src/app/api/register/route.ts:1-47](file://src/app/api/register/route.ts#L1-L47)
- [src/app/api/submissions/route.ts:1-147](file://src/app/api/submissions/route.ts#L1-L147)
- [src/app/api/submissions/from-template/route.ts:1-100](file://src/app/api/submissions/from-template/route.ts#L1-L100)
- [src/app/api/submissions/[id]/route.ts:1-177](file://src/app/api/submissions/[id]/route.ts#L1-L177)
- [src/app/api/submissions/[id]/pdf/route.ts](file://src/app/api/submissions/[id]/pdf/route.ts#L1-L27)
- [src/app/api/ai/books/route.ts:1-53](file://src/app/api/ai/books/route.ts#L1-L53)
- [src/app/api/ai/books/[id]/route.ts:1-36](file://src/app/api/ai/books/[id]/route.ts#L1-L36)
- [src/app/api/ai/drain/route.ts:1-28](file://src/app/api/ai/drain/route.ts#L1-L28)
- [src/app/api/render/drain/route.ts:1-27](file://src/app/api/render/drain/route.ts#L1-L27)
- [src/app/api/marketplace/checkout/route.ts](file://src/app/api/marketplace/checkout/route.ts)
- [src/app/api/marketplace/listings/route.ts](file://src/app/api/marketplace/listings/route.ts)
- [src/app/api/marketplace/listings/[id]/route.ts](file://src/app/api/marketplace/listings/[id]/route.ts)
- [src/app/api/marketplace/quotes/route.ts](file://src/app/api/marketplace/quotes/route.ts)
- [src/app/api/marketplace/quotes/[id]/route.ts](file://src/app/api/marketplace/quotes/[id]/route.ts)
- [src/app/api/marketplace/earnings/route.ts](file://src/app/api/marketplace/earnings/route.ts)
- [src/app/api/marketplace/media/[id]/route.ts](file://src/app/api/marketplace/media/[id]/route.ts)
- [src/app/api/admin/marketplace/route.ts](file://src/app/api/admin/marketplace/route.ts)
- [src/app/api/admin/marketplace/finance/route.ts](file://src/app/api/admin/marketplace/finance/route.ts)
- [src/app/api/admin/marketplace/pricing/route.ts](file://src/app/api/admin/marketplace/pricing/route.ts)
- [src/app/api/admin/marketplace/production/route.ts](file://src/app/api/admin/marketplace/production/route.ts)
- [src/app/api/contact/route.ts](file://src/app/api/contact/route.ts)
- [src/app/api/health/route.ts](file://src/app/api/health/route.ts)
- [src/app/api/production/v1/jobs/route.ts](file://src/app/api/production/v1/jobs/route.ts)
- [src/app/api/production/v1/jobs/[id]/route.ts](file://src/app/api/production/v1/jobs/[id]/route.ts)
- [src/app/api/production/v1/reprints/[[...path]]/route.ts](file://src/app/api/production/v1/reprints/[[...path]]/route.ts)
- [src/app/api/admin/submissions/route.ts:1-38](file://src/app/api/admin/submissions/route.ts#L1-L38)
- [src/app/api/admin/submissions/[id]/route.ts](file://src/app/api/admin/submissions/[id]/route.ts#L1-L63)
- [src/app/api/upload/presign/route.ts:1-38](file://src/app/api/upload/presign/route.ts#L1-L38)
- [src/app/api/assets/route.ts:1-89](file://src/app/api/assets/route.ts#L1-L89)
- [src/app/api/assets/[assetId]/route.ts:1-52](file://src/app/api/assets/[assetId]/route.ts#L1-L52)
- [src/app/api/templates/public/route.ts:1-35](file://src/app/api/templates/public/route.ts#L1-L35)
- [src/app/api/templates/[id]/elements/route.ts:1-178](file://src/app/api/templates/[id]/elements/route.ts#L1-L178)
- [src/app/api/orders/route.ts:1-131](file://src/app/api/orders/route.ts#L1-L131)
- [src/app/api/pricing/public/route.ts:1-31](file://src/app/api/pricing/public/route.ts#L1-L31)
- [src/lib/constants.ts:1-49](file://src/lib/constants.ts#L1-L49)

### Error Codes and Messages
- 400 Bad Request: Validation errors, missing parameters, invalid content type, template not found, shipping zone disabled, invalid AI book request format, invalid marketplace data
- 401 Unauthorized: No active session, missing or invalid CRON_SECRET for queue drain endpoints, insufficient marketplace permissions
- 403 Forbidden: Insufficient permissions (admin-only), asset ownership violation, submission ownership violation, AI book job not owned by user, marketplace listing not owned by user
- 404 Not Found: Resource not found, template not published, submission not approved, AI book job not found, marketplace listing not found
- 402 Payment Required: Payment processing failed, insufficient funds, invalid payment method
- 409 Conflict: Duplicate listing, conflicting marketplace operation
- 413 Payload Too Large: Contact message exceeds size limit
- 429 Too Many Requests: AI book rate limit exceeded or too many active jobs per user
- 503 Service Unavailable: AI assistant not configured (missing OpenAI API key), critical service down
- 500 Internal Server Error: Unexpected server errors, pricing calculation failures, asset deletion failures, AI book processing failures, payment processing errors

**Section sources**
- [src/app/api/register/route.ts:1-47](file://src/app/api/register/route.ts#L1-L47)
- [src/app/api/submissions/route.ts:1-147](file://src/app/api/submissions/route.ts#L1-L147)
- [src/app/api/submissions/from-template/route.ts:1-100](file://src/app/api/submissions/from-template/route.ts#L1-L100)
- [src/app/api/submissions/[id]/route.ts:1-177](file://src/app/api/submissions/[id]/route.ts#L1-L177)
- [src/app/api/admin/submissions/route.ts:1-38](file://src/app/api/admin/submissions/route.ts#L1-L38)
- [src/app/api/admin/submissions/[id]/route.ts](file://src/app/api/admin/submissions/[id]/route.ts#L1-L63)
- [src/app/api/upload/presign/route.ts:1-38](file://src/app/api/upload/presign/route.ts#L1-L38)
- [src/app/api/submissions/[id]/pdf/route.ts](file://src/app/api/submissions/[id]/pdf/route.ts#L1-L27)
- [src/app/api/assets/route.ts:1-89](file://src/app/api/assets/route.ts#L1-L89)
- [src/app/api/assets/[assetId]/route.ts:1-52](file://src/app/api/assets/[assetId]/route.ts#L1-L52)
- [src/app/api/templates/public/route.ts:1-35](file://src/app/api/templates/public/route.ts#L1-L35)
- [src/app/api/templates/[id]/elements/route.ts:1-178](file://src/app/api/templates/[id]/elements/route.ts#L1-L178)
- [src/app/api/orders/route.ts:1-131](file://src/app/api/orders/route.ts#L1-L131)
- [src/app/api/pricing/public/route.ts:1-31](file://src/app/api/pricing/public/route.ts#L1-L31)
- [src/app/api/ai/books/route.ts:1-53](file://src/app/api/ai/books/route.ts#L1-L53)
- [src/app/api/ai/books/[id]/route.ts:1-36](file://src/app/api/ai/books/[id]/route.ts#L1-L36)
- [src/app/api/ai/drain/route.ts:1-28](file://src/app/api/ai/drain/route.ts#L1-L28)
- [src/app/api/render/drain/route.ts:1-27](file://src/app/api/render/drain/route.ts#L1-L27)
- [src/app/api/marketplace/checkout/route.ts](file://src/app/api/marketplace/checkout/route.ts)
- [src/app/api/marketplace/listings/route.ts](file://src/app/api/marketplace/listings/route.ts)
- [src/app/api/marketplace/quotes/route.ts](file://src/app/api/marketplace/quotes/route.ts)
- [src/app/api/marketplace/earnings/route.ts](file://src/app/api/marketplace/earnings/route.ts)
- [src/app/api/admin/marketplace/finance/route.ts](file://src/app/api/admin/marketplace/finance/route.ts)
- [src/app/api/contact/route.ts](file://src/app/api/contact/route.ts)
- [src/app/api/health/route.ts](file://src/app/api/health/route.ts)

### curl Examples
- Register: 
  - curl -X POST https://your-host/api/register -H "Content-Type: application/json" -d '{"name":"Alice","email":"alice@example.com","password":"securepass"}'
- Create Submission:
  - curl -X POST https://your-host/api/submissions -H "Authorization: Bearer <JWT>" -H "Content-Type: application/json" -d '{"images":[...]}' 
- Create Submission from Template:
  - curl -X POST https://your-host/api/submissions/from-template -H "Authorization: Bearer <JWT>" -H "Content-Type: application/json" -d '{"templateId":"template-id"}'
- Get Submission:
  - curl -X GET https://your-host/api/submissions/<submission-id> -H "Authorization: Bearer <JWT>"
- Regenerate PDF:
  - curl -X POST https://your-host/api/submissions/<submission-id>/pdf -H "Authorization: Bearer <JWT>"
- Start AI Book Creation:
  - curl -X POST https://your-host/api/ai/books -H "Authorization: Bearer <JWT>" -H "Content-Type: application/json" -d '{"concept":"A children\'s story about space exploration","templateId":"template-id"}'
- Poll AI Book Status:
  - curl -X GET https://your-host/api/ai/books/job-id -H "Authorization: Bearer <JWT>"
- Marketplace Checkout:
  - curl -X POST https://your-host/api/marketplace/checkout -H "Authorization: Bearer <JWT>" -H "Content-Type: application/json" -d '{"listingId":"listing-id","quantity":1,"shippingAddress":{"recipientName":"John Doe","line1":"123 Main St","city":"Budapest","postalCode":"1010","countryCode":"HU","phone":"+36123456789"},"paymentMethod":"card"}'
- List Marketplace Listings:
  - curl -X GET https://your-host/api/marketplace/listings -H "Authorization: Bearer <JWT>"
- Create Marketplace Listing:
  - curl -X POST https://your-host/api/marketplace/listings -H "Authorization: Bearer <JWT>" -H "Content-Type: application/json" -d '{"submissionId":"submission-id","title":"My Book","description":"Amazing book description","price":29.99,"tags":["fiction","adventure"]}'
- Get Earnings:
  - curl -X GET 'https://your-host/api/marketplace/earnings?startDate=2024-01-01&endDate=2024-12-31' -H "Authorization: Bearer <JWT>"
- Drain AI Queue:
  - curl -X POST https://your-host/api/ai/drain -H "authorization: Bearer $CRON_SECRET"
- Drain Render Queue:
  - curl -X POST https://your-host/api/render/drain -H "authorization: Bearer $CRON_SECRET"
- Submit Contact:
  - curl -X POST https://your-host/api/contact -H "Content-Type: application/json" -d '{"name":"John Doe","email":"john@example.com","subject":"Order Issue","message":"Need help with my recent order","category":"support"}'
- Health Check:
  - curl -X GET https://your-host/api/health
- Admin List:
  - curl -X GET 'https://your-host/api/admin/submissions?status=PENDING' -H "Authorization: Bearer <ADMIN-JWT>"
- Admin Approve/Reject:
  - curl -X PATCH https://your-host/api/admin/submissions/<submission-id> -H "Authorization: Bearer <ADMIN-JWT>" -H "Content-Type: application/json" -d '{"action":"APPROVE"}'
- Presigned Upload:
  - curl -X GET 'https://your-host/api/upload/presign?filename=front-cover.jpg&contentType=image/jpeg&submissionId=<uuid>&pageLabel=FRONT_COVER' -H "Authorization: Bearer <JWT>"
- Assets Management:
  - curl -X POST https://your-host/api/assets -H "Authorization: Bearer <JWT>" -H "Content-Type: application/json" -d '{"s3Key":"assets/user123/image.jpg","originalFilename":"image.jpg","mimeType":"image/jpeg","fileSize":102400}'
  - curl -X DELETE https://your-host/api/assets/asset-id -H "Authorization: Bearer <JWT>"
- Templates:
  - curl -X GET https://your-host/api/templates/public -H "Authorization: Bearer <JWT>"
  - curl -X GET https://your-host/api/templates/template-id/elements -H "Authorization: Bearer <JWT>"
- Orders:
  - curl -X GET https://your-host/api/orders -H "Authorization: Bearer <JWT>"
  - curl -X POST https://your-host/api/orders -H "Authorization: Bearer <JWT>" -H "Content-Type: application/json" -d '{"submissionId":"submission-id","zone":"EU","quantity":3,"shippingAddress":{"recipientName":"John Doe","line1":"123 Main St","city":"Budapest","postalCode":"1010","countryCode":"HU","phone":"+36123456789"}}'
- Pricing:
  - curl -X GET https://your-host/api/pricing/public -H "Authorization: Bearer <JWT>"
- Production Jobs:
  - curl -X GET https://your-host/api/production/v1/jobs -H "Authorization: Bearer <JWT>"
  - curl -X GET https://your-host/api/production/v1/jobs/job-id -H "Authorization: Bearer <JWT>"
- Reprint Order:
  - curl -X POST https://your-host/api/production/v1/reprints -H "Authorization: Bearer <JWT>" -H "Content-Type: application/json" -d '{"orderId":"order-id","quantity":2}'

### SDK Integration Guide
- Frontend SDK recommendations:
  - Use fetch or a lightweight HTTP client.
  - Persist JWT from NextAuth-managed session.
  - Implement retry with exponential backoff for transient errors.
  - Cache presigned URLs per upload session to avoid repeated calls.
  - Cache template elements and pricing configuration for better UX.
  - Implement polling for AI book job status with appropriate intervals.
  - Handle AI book rate limiting and active job limits gracefully.
  - Implement marketplace listing management with optimistic updates.
  - Handle payment processing flows with proper error states.
  - Cache marketplace data and implement real-time updates where possible.
- Backend SDK recommendations:
  - Use AWS SDK v3 for S3 operations.
  - Wrap PDF generation in a queue/job system for scalability.
  - Add structured logging and monitoring around PDF generation steps.
  - Implement circuit breakers for pricing service calls.
  - Cache template element resolution results.
  - Run AI book workers as separate processes with proper signal handling.
  - Monitor AI book job queues and implement alerting for stuck jobs.
  - Set up GitHub Actions workflow for scheduled queue drain operations.
  - Configure CRON_SECRET environment variable for secure queue drain access.
  - Implement Stripe webhook handlers for payment processing.
  - Set up marketplace event listeners for order lifecycle management.
  - Implement contact form processing with email notifications.
  - Configure health check endpoints for monitoring systems.
  - Set up production job management with proper error handling.

### Rate Limiting Information
- Not implemented at the general API level.
- AI book creation has per-user rate limiting: one request every 10 seconds.
- AI book creation has active job limits: maximum 2 concurrent jobs per user.
- Queue drain endpoints have no rate limiting but are secured with CRON_SECRET authentication.
- Recommended approaches:
  - Per-IP or per-user quotas with Redis or in-memory store.
  - Leverage CDN or API gateway rate limiting.
  - Apply stricter limits on PDF generation and bulk admin operations.
  - Consider separate rate limits for pricing queries and template element fetching.
  - Implement rate limiting for AI book status polling to prevent excessive requests.
  - Monitor queue drain frequency and adjust GitHub Actions scheduling as needed.
  - Implement marketplace-specific rate limits for checkout and listing operations.
  - Apply different rate limits for public vs authenticated endpoints.
  - Consider burst limits for high-frequency operations like media uploads.

### Queue Drain Configuration
- Environment Variables:
  - CRON_SECRET: Shared secret for authenticating queue drain requests
  - DRAIN_BUDGET_MS: Time budget per drain invocation (default: 45000ms)
- GitHub Actions Setup:
  - Repository secrets: PROD_URL and CRON_SECRET
  - Schedule: Every 5 minutes
  - Concurrency: Single drain operation at a time
- Queue Types:
  - AI book queue: Processes AI-generated book creation jobs
  - Render queue: Processes PDF rendering jobs for submissions

**Section sources**
- [src/lib/queue-drain.ts:1-91](file://src/lib/queue-drain.ts#L1-L91)
- [.github/workflows/drain.yml:1-44](file://.github/workflows/drain.yml#L1-L44)