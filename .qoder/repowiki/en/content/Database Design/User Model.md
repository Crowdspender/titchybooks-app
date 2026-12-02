# User Model

<cite>
**Referenced Files in This Document**
- [schema.prisma](file://prisma/schema.prisma)
- [prisma.ts](file://src/lib/prisma.ts)
- [auth.ts](file://src/auth.ts)
- [route.ts](file://src/app/api/register/route.ts)
- [LoginForm.tsx](file://src/components/auth/LoginForm.tsx)
- [RegisterForm.tsx](file://src/components/auth/RegisterForm.tsx)
- [middleware.ts](file://src/middleware.ts)
- [page.tsx](file://src/app/(admin)/admin/page.tsx)
- [route.ts](file://src/app/api/submissions/route.ts)
- [SubmissionList.tsx](file://src/components/submissions/SubmissionList.tsx)
- [constants.ts](file://src/lib/constants.ts)
- [route.ts](file://src/app/api/ai/books/route.ts)
- [migration.sql](file://prisma/migrations/20270101000000_ai_premium_covers/migration.sql)
- [ai-books-route.test.ts](file://tests/unit/ai-books-route.test.ts)
</cite>

## Update Summary
**Changes Made**
- Added documentation for the new `aiCoverPremium` boolean field in the User model
- Updated User model definition section to include the premium cover feature
- Added new Premium Cover Generation section documenting the premium entitlement system
- Updated architecture diagrams to reflect the new field and its usage
- Enhanced authentication and session management section to include premium status propagation
- Added troubleshooting guidance for premium cover access issues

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
This document provides comprehensive documentation for the User model in Titchybook Creator's database. It explains the entity structure, field constraints, defaults, and indexes; describes authentication and session management via NextAuth; documents the relationship with the Submission model; and outlines role-based access patterns. Security considerations for password hashing and session storage are addressed, along with practical examples for user creation, authentication workflows, and role-based access checks. The document also covers the new premium cover generation feature that allows eligible users to request premium AI-generated cover art.

## Project Structure
The User model is defined in the Prisma schema and is used across the application for authentication, authorization, and data relations. Supporting components include:
- Prisma client initialization
- NextAuth configuration for credentials-based authentication and JWT sessions
- Registration API endpoint with Zod validation and bcrypt password hashing
- Login and registration UI components
- Middleware enforcing protected routes
- Admin route gated by role
- Submission APIs and UI that consume user context
- AI book generation API with premium cover entitlement checking

```mermaid
graph TB
subgraph "Prisma Schema"
U["User model<br/>id, email, passwordHash, name, role, aiCoverPremium, createdAt, updatedAt"]
S["Submission model<br/>userId, status, images[], createdAt, updatedAt"]
ABJ["AiBookJob model<br/>userId, concept, coverFrontPrompt, coverBackPrompt, ..."]
end
subgraph "Runtime"
PC["Prisma Client"]
NA["NextAuth"]
REG["/api/register"]
SUB["/api/submissions"]
AI["/api/ai/books"]
MW["Middleware"]
ADM["Admin Route"]
end
U --> S
U --> ABJ
PC <- --> U
PC <- --> S
PC <- --> ABJ
NA --> PC
REG --> PC
SUB --> PC
AI --> PC
MW --> NA
ADM --> NA
```

**Diagram sources**
- [schema.prisma:186-258](file://prisma/schema.prisma#L186-L258)
- [schema.prisma:2063-2109](file://prisma/schema.prisma#L2063-L2109)
- [prisma.ts:1-10](file://src/lib/prisma.ts#L1-L10)
- [auth.ts:27-79](file://src/auth.ts#L27-L79)
- [route.ts:12-46](file://src/app/api/register/route.ts#L12-L46)
- [route.ts:20-95](file://src/app/api/submissions/route.ts#L20-L95)
- [route.ts:34-171](file://src/app/api/ai/books/route.ts#L34-L171)
- [middleware.ts:1-6](file://src/middleware.ts#L1-L6)
- [page.tsx:5-12](file://src/app/(admin)/admin/page.tsx#L5-L12)

**Section sources**
- [schema.prisma:186-258](file://prisma/schema.prisma#L186-L258)
- [prisma.ts:1-10](file://src/lib/prisma.ts#L1-L10)
- [auth.ts:27-79](file://src/auth.ts#L27-L79)
- [route.ts:12-46](file://src/app/api/register/route.ts#L12-L46)
- [route.ts:20-95](file://src/app/api/submissions/route.ts#L20-L95)
- [route.ts:34-171](file://src/app/api/ai/books/route.ts#L34-L171)
- [middleware.ts:1-6](file://src/middleware.ts#L1-L6)
- [page.tsx:5-12](file://src/app/(admin)/admin/page.tsx#L5-L12)

## Core Components
- User model fields and constraints
  - id: String, @id, @default(cuid())
  - email: String, @unique
  - passwordHash: String
  - name: String? (nullable)
  - role: UserRole enum, @default(USER)
  - **aiCoverPremium: Boolean, @default(false)** - Identifies users with premium cover generation capabilities
  - passwordResetToken: String?
  - passwordResetExpires: DateTime?
  - createdAt: DateTime, @default(now())
  - updatedAt: DateTime, @updatedAt
  - submissions: Relation to Submission[]
  - aiBookJobs: Relation to AiBookJob[]
- Submission model (relevant for relationship)
  - userId: String (foreign key)
  - user: Relation to User
  - status: String, @default("PENDING")
  - pdfS3Key: String?
  - rejectionReason: String?
  - images: Relation to SubmissionImage[]
  - createdAt: DateTime, @default(now())
  - updatedAt: DateTime, @updatedAt
  - Index: [userId]
- AiBookJob model (for premium cover functionality)
  - userId: String (foreign key)
  - user: Relation to User
  - concept: String
  - **coverFrontPrompt: String?** - Optional premium front cover description
  - **coverBackPrompt: String?** - Optional premium back cover description
  - templateId: String?
  - submissionId: String?
  - renderJobId: String?
  - status: AiBookJobStatus, @default(QUEUED)
  - stage: AiBookStage, @default(CONCEPT)
  - stageOutput: Json?
  - attempts: Int, @default(0)
  - failureCount: Int, @default(0)
  - maxAttempts: Int, @default(3)
  - repairCount: Int, @default(0)
  - maxRepairs: Int, @default(2)
  - deadlineAt: DateTime?
  - requestKey: String?
  - payloadDigest: String?
  - nextAttemptAt: DateTime, @default(now())
  - leaseExpiresAt: DateTime?
  - claimToken: String?
  - errorMessage: String?
  - startedAt: DateTime?
  - completedAt: DateTime?
  - createdAt: DateTime, @default(now())
  - updatedAt: DateTime, @updatedAt
  - Unique constraint: [userId, requestKey]
  - Indexes: [userId], [submissionId], [status, nextAttemptAt], [status, leaseExpiresAt]
- Prisma client initialization
  - Singleton PrismaClient with global leak protection
- Authentication and session
  - NextAuth with Credentials provider and JWT strategy
  - Role propagated in JWT and session
- Registration API
  - Zod validation for name, email, password
  - bcrypt hashing with salt rounds
  - Unique email enforcement
- Middleware and admin gating
  - Matcher for protected routes
  - Admin route requires role === "ADMIN"

**Updated** Added aiCoverPremium boolean field and AiBookJob model documentation for premium cover generation functionality

**Section sources**
- [schema.prisma:186-258](file://prisma/schema.prisma#L186-L258)
- [schema.prisma:2063-2109](file://prisma/schema.prisma#L2063-L2109)
- [prisma.ts:1-10](file://src/lib/prisma.ts#L1-L10)
- [auth.ts:27-79](file://src/auth.ts#L27-L79)
- [route.ts:12-46](file://src/app/api/register/route.ts#L12-L46)
- [middleware.ts:1-6](file://src/middleware.ts#L1-L6)
- [page.tsx:5-12](file://src/app/(admin)/admin/page.tsx#L5-L12)

## Architecture Overview
The User model integrates with Prisma ORM, NextAuth for authentication, and route handlers for registration, submissions, and AI book generation. The Submission model maintains a foreign key relationship to User via userId, enabling per-user submission queries and management. The new aiCoverPremium field enables premium cover generation capabilities through the AI book generation system, which validates user entitlements before allowing premium cover requests.

```mermaid
classDiagram
class User {
+string id
+string email
+string passwordHash
+string name
+UserRole role
+boolean aiCoverPremium
+datetime createdAt
+datetime updatedAt
}
class Submission {
+string id
+string userId
+string status
+string pdfS3Key
+string rejectionReason
+datetime createdAt
+datetime updatedAt
}
class AiBookJob {
+string id
+string userId
+string concept
+string coverFrontPrompt
+string coverBackPrompt
+string templateId
+string submissionId
+AiBookJobStatus status
+AiBookStage stage
+json stageOutput
+int attempts
+int failureCount
+int maxAttempts
+int repairCount
+int maxRepairs
+datetime deadlineAt
+string requestKey
+string payloadDigest
+datetime nextAttemptAt
+datetime leaseExpiresAt
+string claimToken
+string errorMessage
+datetime startedAt
+datetime completedAt
+datetime createdAt
+datetime updatedAt
}
User "1" --> "many" Submission : "submissions"
User "1" --> "many" AiBookJob : "aiBookJobs"
```

**Diagram sources**
- [schema.prisma:186-258](file://prisma/schema.prisma#L186-L258)
- [schema.prisma:2063-2109](file://prisma/schema.prisma#L2063-L2109)

**Section sources**
- [schema.prisma:186-258](file://prisma/schema.prisma#L186-L258)
- [schema.prisma:2063-2109](file://prisma/schema.prisma#L2063-L2109)

## Detailed Component Analysis

### User Model Definition and Constraints
- Identity and uniqueness
  - id: cuid() primary key
  - email: unique index enforced at DB level
- Security and defaults
  - passwordHash: stores bcrypt-hashed passwords
  - role: defaults to "USER"; ADMIN role enforced at route level
  - **aiCoverPremium: defaults to false; controls access to premium cover generation**
  - timestamps: createdAt defaults to now(); updatedAt auto-updated
- Relationship
  - One-to-many with Submission via submissions[]
  - One-to-many with AiBookJob via aiBookJobs[]
- Indexing
  - Implicit unique index on email
  - Explicit index on Submission.userId for efficient joins
  - Unique constraint on AiBookJob.[userId, requestKey] for idempotency

**Updated** Added aiCoverPremium field and AiBookJob relationship documentation

**Section sources**
- [schema.prisma:186-258](file://prisma/schema.prisma#L186-L258)
- [schema.prisma:2063-2109](file://prisma/schema.prisma#L2063-L2109)

### Authentication and Session Management
- Provider and strategy
  - Credentials provider validates email/password against stored hash
  - Session strategy: JWT
- Token and session propagation
  - JWT payload includes id and role
  - Session response includes id and role
- Pages and callbacks
  - Redirects to /login on sign-in page
  - JWT and session callbacks attach role and id

```mermaid
sequenceDiagram
participant C as "Client"
participant L as "LoginForm"
participant A as "NextAuth"
participant P as "Prisma User"
participant S as "Session/JWT"
C->>L : Submit credentials
L->>A : signIn("credentials", {email,password})
A->>P : findUnique({email})
P-->>A : User or null
A->>A : compare(password, passwordHash)
A-->>L : {id,email,name,role} or null
A->>S : Store JWT with {id,role}
L-->>C : Redirect to /dashboard
```

**Diagram sources**
- [LoginForm.tsx:14-33](file://src/components/auth/LoginForm.tsx#L14-L33)
- [auth.ts:27-79](file://src/auth.ts#L27-L79)
- [route.ts:43-57](file://src/app/api/register/route.ts#L43-L57)

**Section sources**
- [auth.ts:27-79](file://src/auth.ts#L27-L79)
- [LoginForm.tsx:14-33](file://src/components/auth/LoginForm.tsx#L14-L33)

### User Registration Workflow
- Validation
  - Zod schema enforces name, email format, and minimum password length
- Uniqueness and hashing
  - Checks for existing email; rejects duplicates
  - Hashes password using bcrypt with configured salt rounds
- Persistence
  - Creates User record with hashed password
- Response
  - Returns success on creation; otherwise returns appropriate errors

```mermaid
flowchart TD
Start(["POST /api/register"]) --> Parse["Parse and validate JSON"]
Parse --> Valid{"Valid?"}
Valid --> |No| Err400["Return 400 with issue"]
Valid --> |Yes| CheckEmail["Check unique email"]
CheckEmail --> Exists{"Exists?"}
Exists --> |Yes| ErrDup["Return 400: already registered"]
Exists --> |No| Hash["Hash password with bcrypt"]
Hash --> Create["Create User with hashed password"]
Create --> Ok201["Return 201 success"]
```

**Diagram sources**
- [route.ts:12-46](file://src/app/api/register/route.ts#L12-L46)

**Section sources**
- [route.ts:12-46](file://src/app/api/register/route.ts#L12-L46)

### Premium Cover Generation System
**New** The aiCoverPremium boolean field enables premium cover generation capabilities for eligible users.

- Field definition
  - aiCoverPremium: Boolean, @default(false)
  - Controls whether users can request premium AI-generated cover art
- Premium cover validation
  - Checked when users submit cover descriptions (front/back prompts)
  - Returns 403 error if user lacks premium entitlement
  - Idempotent requests bypass entitlement check after initial validation
- API integration
  - GET /api/ai/books returns premiumCovers flag based on user's aiCoverPremium status
  - POST /api/ai/books validates premium entitlement before processing cover descriptions
  - Cover prompts stored in AiBookJob.coverFrontPrompt and AiBookJob.coverBackPrompt
- Rate limiting
  - Premium cover requests subject to same rate limiting as regular AI book jobs
  - Per-user spacing: 1 job per 10 seconds

```mermaid
sequenceDiagram
participant C as "Client"
participant A as "AI Books API"
participant P as "Prisma User"
participant Q as "Queue"
C->>A : POST /api/ai/books with cover descriptions
A->>P : Check aiCoverPremium status
P-->>A : {aiCoverPremium : true/false}
alt Premium entitlement granted
A->>Q : Enqueue job with cover prompts
Q-->>A : jobId
A-->>C : 202 Accepted
else No premium entitlement
A-->>C : 403 Forbidden
end
```

**Diagram sources**
- [route.ts:137-146](file://src/app/api/ai/books/route.ts#L137-L146)
- [route.ts:43-46](file://src/app/api/ai/books/route.ts#L43-L46)

**Section sources**
- [route.ts:34-171](file://src/app/api/ai/books/route.ts#L34-L171)
- [schema.prisma:192](file://prisma/schema.prisma#L192)
- [schema.prisma:2068-2069](file://prisma/schema.prisma#L2068-L2069)
- [migration.sql:1-7](file://prisma/migrations/20270101000000_ai_premium_covers/migration.sql#L1-L7)

### Role-Based Access Patterns
- Middleware
  - Protects routes under /dashboard, /create, and /admin
- Admin route
  - Requires session with role === "ADMIN"
  - Otherwise redirects to /dashboard

```mermaid
sequenceDiagram
participant R as "Request"
participant M as "Middleware"
participant A as "Admin Page"
participant S as "Session"
R->>M : Match /admin/*
M->>S : auth()
S-->>M : {user : {role}}
M->>A : Proceed or redirect
A-->>R : Render AdminDashboard or redirect
```

**Diagram sources**
- [middleware.ts:1-6](file://src/middleware.ts#L1-L6)
- [page.tsx:5-12](file://src/app/(admin)/admin/page.tsx#L5-L12)

**Section sources**
- [middleware.ts:1-6](file://src/middleware.ts#L1-L6)
- [page.tsx:5-12](file://src/app/(admin)/admin/page.tsx#L5-L12)

### User Profile Management and Submissions
- Retrieving user submissions
  - API filters submissions by current user id
  - Includes associated images ordered by position
- UI rendering
  - Submission list displays status badges, creation date, and actions
  - Provides download links for approved PDFs and re-upload for rejected ones

```mermaid
sequenceDiagram
participant C as "Client"
participant API as "GET /api/submissions"
participant A as "Auth"
participant P as "Prisma"
participant UI as "SubmissionList"
C->>API : GET /api/submissions
API->>A : auth()
A-->>API : {user : {id}}
API->>P : findMany({where : {userId}})
P-->>API : Submissions with images
API-->>UI : JSON {submissions}
UI-->>C : Render cards and actions
```

**Diagram sources**
- [route.ts:20-33](file://src/app/api/submissions/route.ts#L20-L33)
- [SubmissionList.tsx:15-60](file://src/components/submissions/SubmissionList.tsx#L15-L60)

**Section sources**
- [route.ts:20-33](file://src/app/api/submissions/route.ts#L20-L33)
- [SubmissionList.tsx:15-60](file://src/components/submissions/SubmissionList.tsx#L15-L60)

## Dependency Analysis
- Prisma client
  - Used by NextAuth for user lookup during sign-in
  - Used by registration API for uniqueness and persistence
  - Used by submissions API for querying user-owned records
  - Used by AI books API for premium entitlement checking
- NextAuth
  - Depends on Prisma adapter (via generated client)
  - Propagates role and id in JWT/session
- Middleware
  - Wraps application to enforce protected routes
- Admin route
  - Enforces role-based access using session data
- AI books API
  - Validates aiCoverPremium status for premium cover requests
  - Integrates with rate limiting and job queuing systems

```mermaid
graph LR
PRIS["Prisma Client"] <- --> AUTH["NextAuth"]
PRIS <- --> REG["/api/register"]
PRIS <- --> SUBAPI["/api/submissions"]
PRIS <- --> AIAPI["/api/ai/books"]
AUTH --> MW["Middleware"]
MW --> ADMIN["/admin/*"]
AIAPI <- --> RL["Rate Limit"]
AIAPI <- --> QUEUE["Job Queue"]
```

**Diagram sources**
- [prisma.ts:1-10](file://src/lib/prisma.ts#L1-L10)
- [auth.ts:27-79](file://src/auth.ts#L27-L79)
- [route.ts:12-46](file://src/app/api/register/route.ts#L12-L46)
- [route.ts:20-95](file://src/app/api/submissions/route.ts#L20-L95)
- [route.ts:34-171](file://src/app/api/ai/books/route.ts#L34-L171)
- [middleware.ts:1-6](file://src/middleware.ts#L1-L6)
- [page.tsx:5-12](file://src/app/(admin)/admin/page.tsx#L5-L12)

**Section sources**
- [prisma.ts:1-10](file://src/lib/prisma.ts#L1-L10)
- [auth.ts:27-79](file://src/auth.ts#L27-L79)
- [route.ts:12-46](file://src/app/api/register/route.ts#L12-L46)
- [route.ts:20-95](file://src/app/api/submissions/route.ts#L20-L95)
- [route.ts:34-171](file://src/app/api/ai/books/route.ts#L34-L171)
- [middleware.ts:1-6](file://src/middleware.ts#L1-L6)
- [page.tsx:5-12](file://src/app/(admin)/admin/page.tsx#L5-L12)

## Performance Considerations
- Indexing
  - Unique index on User.email ensures fast lookups and prevents duplicates
  - Index on Submission.userId supports efficient per-user queries
  - Unique constraint on AiBookJob.[userId, requestKey] enables idempotent operations
  - Index on AiBookJob.status, nextAttemptAt optimizes job scheduling queries
- Hashing cost
  - bcrypt salt rounds are configured in the registration handler; adjust based on target verification latency and server capacity
- Query patterns
  - Prefer filtering by userId in submission queries to limit result sets
  - Use include with ordering to minimize client-side sorting
  - Premium cover checks use selective field projection for minimal overhead
- Background tasks
  - PDF generation is initiated asynchronously to avoid blocking submission creation
  - AI book jobs are queued with rate limiting to prevent resource exhaustion
- Premium cover optimization
  - aiCoverPremium field checked once per request for premium features
  - Cover prompts stored separately from core job data to optimize query performance

[No sources needed since this section provides general guidance]

## Troubleshooting Guide
- Authentication failures
  - Ensure email exists and password matches stored hash
  - Confirm NextAuth callbacks are attaching id and role to JWT/session
- Registration errors
  - Validate input against Zod schema (name, email, password length)
  - Check for duplicate email before attempting creation
- Role access denied
  - Verify session contains role and value is "ADMIN" for admin route
  - Confirm middleware matcher includes intended paths
- Submission retrieval unauthorized
  - Ensure session carries a valid user id
  - Confirm API filters by userId
- **Premium cover access issues**
  - Verify user has aiCoverPremium set to true in database
  - Check that cover descriptions are provided (front/back prompts)
  - Ensure idempotent requests use the same requestKey for retries
  - Confirm rate limiting hasn't blocked the request
  - Review 403 responses for "not enabled" error messages

**Updated** Added troubleshooting guidance for premium cover access issues

**Section sources**
- [auth.ts:27-79](file://src/auth.ts#L27-L79)
- [route.ts:12-46](file://src/app/api/register/route.ts#L12-L46)
- [page.tsx:5-12](file://src/app/(admin)/admin/page.tsx#L5-L12)
- [route.ts:20-33](file://src/app/api/submissions/route.ts#L20-L33)
- [route.ts:137-146](file://src/app/api/ai/books/route.ts#L137-L146)

## Conclusion
The User model in Titchybook Creator is designed with clear constraints, defaults, and indexes to support secure and efficient operations. Authentication leverages NextAuth with JWT sessions, while registration enforces validation and secure password hashing. Role-based access is enforced at the route level, and the Submission model's foreign key relationship enables robust per-user workflows. The new aiCoverPremium boolean field extends the model's capabilities by enabling premium cover generation features through the AI book generation system. Together, these components form a cohesive foundation for user management, authentication, content submission, and premium AI-powered features.