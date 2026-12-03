# Authentication & Authorization

<cite>
**Referenced Files in This Document**
- [src/auth.ts](file://src/auth.ts)
- [src/proxy.ts](file://src/proxy.ts)
- [src/lib/rate-limit.ts](file://src/lib/rate-limit.ts)
- [src/lib/env-validation.ts](file://src/lib/env-validation.ts)
- [prisma/schema.prisma](file://prisma/schema.prisma)
- [src/lib/prisma.ts](file://src/lib/prisma.ts)
- [src/app/(auth)/login/page.tsx](file://src/app/(auth)/login/page.tsx)
- [src/components/auth/LoginForm.tsx](file://src/components/auth/LoginForm.tsx)
- [src/app/(auth)/register/page.tsx](file://src/app/(auth)/register/page.tsx)
- [src/components/auth/RegisterForm.tsx](file://src/components/auth/RegisterForm.tsx)
- [src/app/api/register/route.ts](file://src/app/api/register/route.ts)
- [src/app/api/admin/submissions/route.ts](file://src/app/api/admin/submissions/route.ts)
- [src/app/api/admin/orders/route.ts](file://src/app/api/admin/orders/route.ts)
- [src/app/api/admin/templates/route.ts](file://src/app/api/admin/templates/route.ts)
- [src/app/api/admin/pricing-config/route.ts](file://src/app/api/admin/pricing-config/route.ts)
- [src/app/(admin)/admin/page.tsx](file://src/app/(admin)/admin/page.tsx)
- [src/app/(admin)/admin/orders/page.tsx](file://src/app/(admin)/admin/orders/page.tsx)
- [src/app/(admin)/admin/templates/page.tsx](file://src/app/(admin)/admin/templates/page.tsx)
- [src/app/(admin)/admin/pricing/page.tsx](file://src/app/(admin)/admin/pricing/page.tsx)
- [src/components/layout/Header.tsx](file://src/components/layout/Header.tsx)
- [src/components/admin/AdminDashboard.tsx](file://src/components/admin/AdminDashboard.tsx)
- [src/components/admin/OrderModeration.tsx](file://src/components/admin/OrderModeration.tsx)
- [src/components/admin/TemplateManager.tsx](file://src/components/admin/TemplateManager.tsx)
- [src/components/admin/PricingConfigForm.tsx](file://src/components/admin/PricingConfigForm.tsx)
- [src/app/(protected)/dashboard/page.tsx](file://src/app/(protected)/dashboard/page.tsx)
- [src/app/(protected)/create/page.tsx](file://src/app/(protected)/create/page.tsx)
</cite>

## Update Summary

**Changes Made**

- Updated authentication flow documentation to reflect hardened login rate
  limiting with dual email and IP buckets
- Added comprehensive coverage of durable Postgres-backed rate limiting
  implementation replacing in-memory maps
- Enhanced proxy security documentation including cross-site request validation
  and Sec-Fetch-Site header enforcement
- Updated session management section to cover secret rotation support and
  environment validation
- Added bearer token requirements for mutations and API endpoint protection
- Expanded security best practices with CSRF protection, rate limiting, and
  session secret rotation guidance

## Table of Contents

1. [Introduction](#introduction)
2. [Project Structure](#project-structure)
3. [Core Components](#core-components)
4. [Architecture Overview](#architecture-overview)
5. [Detailed Component Analysis](#detailed-component-analysis)
6. [Enhanced Role-Based Access Control](#enhanced-role-based-access-control)
7. [Admin Features Implementation](#admin-features-implementation)
8. [Security Enhancements](#security-enhancements)
9. [Dependency Analysis](#dependency-analysis)
10. [Performance Considerations](#performance-considerations)
11. [Security Best Practices](#security-best-practices)
12. [Troubleshooting Guide](#troubleshooting-guide)
13. [Conclusion](#conclusion)

## Introduction

This document explains the authentication and authorization system for
Titchybook Creator with enhanced security measures and role-based access
control. The system now features hardened login rate limiting with both email
and IP buckets, durable Postgres-backed rate limiting instead of in-memory maps,
enhanced proxy security with cross-site request validation, session secret
rotation support, and bearer token requirements for mutations. It covers
NextAuth configuration with JWT strategy, custom callbacks, and session
management; detailed user roles and permissions; the end-to-end authentication
flow from login to protected route access; the registration process and password
hashing; session persistence; middleware-based route protection and role-based
access control; and comprehensive security best practices including CSRF
protection, rate limiting, and token management.

## Project Structure

Authentication and authorization span several areas with enhanced security
features:

- NextAuth configuration with hardened rate limiting and JWT strategy
- Proxy layer with CSRF protection and cross-site request validation
- Durable rate limiting backed by Postgres database
- Environment validation for session secret rotation support
- Middleware for route protection including admin-specific patterns
- Public authentication pages and client components
- API endpoints for registration and comprehensive admin access
- Protected pages and admin-only pages with role enforcement
- Shared Prisma schema with user roles and rate limit buckets

```mermaid
graph TB
subgraph "Auth Runtime"
A["NextAuth Config<br/>JWT + Rate Limiting + Role Callbacks"]
P["Proxy Layer<br/>CSRF Protection + Cross-Site Validation"]
R["Rate Limiter<br/>Postgres-Backed Buckets"]
E["Env Validator<br/>Session Secret Rotation"]
end
subgraph "Public Pages"
L["Login Page"]
Rg["Register Page"]
end
subgraph "Client Components"
LF["LoginForm"]
RF["RegisterForm"]
HD["Header Navigation"]
end
subgraph "API Endpoints"
AR["/api/register"]
AS["/api/admin/submissions"]
AO["/api/admin/orders"]
AT["/api/admin/templates"]
AP["/api/admin/pricing-config"]
end
subgraph "Protected Areas"
D["/dashboard"]
C["/create"]
AD["/admin (Role: ADMIN)"]
ADO["/admin/orders (Role: ADMIN)"]
ADT["/admin/templates (Role: ADMIN)"]
ADP["/admin/pricing (Role: ADMIN)"]
end
subgraph "Admin Components"
ADM["AdminDashboard"]
OM["OrderModeration"]
TM["TemplateManager"]
PCF["PricingConfigForm"]
end
subgraph "Persistence"
Pm["Prisma Schema"]
PR["Prisma Client"]
RLB["RateLimitBucket"]
end
A --> LF
A --> RF
P --> D
P --> C
P --> AD
P --> ADO
P --> ADT
P --> ADP
LF --> A
RF --> AR
AS --> A
AO --> A
AT --> A
AP --> A
HD --> A
ADM --> AS
OM --> AO
TM --> AT
PCF --> AP
A --> Pm
Pm --> PR
A --> R
R --> RLB
E --> A
```

**Diagram sources**

- [src/auth.ts:28-132](file://src/auth.ts#L28-L132)
- [src/proxy.ts:1-87](file://src/proxy.ts#L1-L87)
- [src/lib/rate-limit.ts:1-141](file://src/lib/rate-limit.ts#L1-L141)
- [src/lib/env-validation.ts:52-66](file://src/lib/env-validation.ts#L52-L66)
- [prisma/schema.prisma:2157-2164](file://prisma/schema.prisma#L2157-L2164)

**Section sources**

- [src/auth.ts:28-132](file://src/auth.ts#L28-L132)
- [src/proxy.ts:1-87](file://src/proxy.ts#L1-L87)
- [src/lib/rate-limit.ts:1-141](file://src/lib/rate-limit.ts#L1-L141)
- [src/lib/env-validation.ts:52-66](file://src/lib/env-validation.ts#L52-L66)
- [prisma/schema.prisma:2157-2164](file://prisma/schema.prisma#L2157-L2164)

## Core Components

- NextAuth configuration with JWT strategy, hardened rate limiting, and custom
  callbacks for token/session propagation with role support
- Proxy layer implementing CSRF protection and cross-site request validation
  with Sec-Fetch-Site header enforcement
- Durable rate limiting system using Postgres-backed buckets instead of
  in-memory maps
- Environment validation supporting session secret rotation with
  AUTH_SECRET_1..3 fallback
- Middleware exporting the NextAuth auth function for route protection including
  admin-specific patterns
- Prisma schema defining user roles with default USER role, ADMIN enforcement,
  and rate limit bucket storage
- Login and registration UI flows with client-side form handling
- Registration API endpoint with validation and bcrypt hashing
- Comprehensive admin API endpoints for submissions, orders, templates, and
  pricing configuration
- Admin-only pages enforcing role-based redirection with conditional navigation
- Protected pages under designated route groups with enhanced middleware
  patterns

**Section sources**

- [src/auth.ts:28-132](file://src/auth.ts#L28-L132)
- [src/proxy.ts:1-87](file://src/proxy.ts#L1-L87)
- [src/lib/rate-limit.ts:1-141](file://src/lib/rate-limit.ts#L1-L141)
- [src/lib/env-validation.ts:52-66](file://src/lib/env-validation.ts#L52-L66)
- [prisma/schema.prisma:12-15](file://prisma/schema.prisma#L12-L15)
- [prisma/schema.prisma:2157-2164](file://prisma/schema.prisma#L2157-L2164)

## Architecture Overview

The system uses NextAuth with JWT strategy and enhanced security measures. Users
authenticate via credentials with hardened rate limiting protecting against
brute-force attacks through dual email and IP buckets. The proxy layer validates
cross-site requests and enforces CSRF protection. Session management supports
secret rotation with environment validation. Middleware protects routes by
invoking the NextAuth auth function with role enforcement patterns. Protected
pages and admin-only pages enforce role checks. Registration uses a dedicated
API endpoint with bcrypt hashing. Admin features include order moderation,
template management, and pricing configuration with comprehensive role-based
access control.

```mermaid
sequenceDiagram
participant U as "User"
participant UI as "LoginForm"
participant RL as "Rate Limiter"
participant NA as "NextAuth Server"
participant PR as "Prisma"
participant PX as "Proxy Layer"
participant MW as "Middleware"
participant AD as "Admin Page"
U->>UI : "Submit credentials"
UI->>NA : "signIn('credentials', {email,password})"
NA->>RL : "consumeRateLimit(ipKey)"
RL-->>NA : "IP bucket check passed"
NA->>RL : "consumeRateLimit(emailKey)"
RL-->>NA : "Email bucket check passed"
NA->>PR : "Find user by email"
PR-->>NA : "User record with role"
NA->>NA : "Compare password hash"
NA->>RL : "releaseRateLimit(success)"
NA-->>UI : "Success with role claim"
UI-->>U : "Redirect to dashboard"
U->>PX : "Navigate to /admin/orders"
PX->>PX : "Validate Sec-Fetch-Site header"
PX->>NA : "auth()"
NA-->>PX : "Session with user.id, role"
PX->>MW : "Check role === 'ADMIN'"
MW-->>AD : "Allow access to admin feature"
```

**Diagram sources**

- [src/components/auth/LoginForm.tsx:14-33](file://src/components/auth/LoginForm.tsx#L14-L33)
- [src/auth.ts:44-94](file://src/auth.ts#L44-L94)
- [src/proxy.ts:19-44](file://src/proxy.ts#L19-L44)
- [src/lib/rate-limit.ts:34-73](file://src/lib/rate-limit.ts#L34-L73)

## Detailed Component Analysis

### NextAuth Configuration (JWT, Callbacks, Session, Rate Limiting)

- Provider: Credentials provider with email/password fields and hardened rate
  limiting
- Authorization: Validates presence of credentials, applies dual email/IP rate
  limiting, queries user by email, compares password hash, returns user with
  role
- Session strategy: JWT with role claims and session secret rotation support
- Pages: Custom login page mapped to "/login"
- Trust Host: Configurable host trust for production environments
- Callbacks:
  - jwt: Attach user.id and role to the token
  - session: Populate session.user with id, email, name, and role from token
    with graceful degradation

```mermaid
flowchart TD
Start(["authorize(credentials)"]) --> CheckCreds["Check email and password present"]
CheckCreds --> |Missing| ReturnNull1["Return null"]
CheckCreds --> |Present| CheckIP["consumeRateLimit(ipKey)"]
CheckIP --> IPResult{"IP bucket allowed?"}
IPResult --> |No| ReturnNull2["Return null"]
IPResult --> |Yes| CheckEmail["consumeRateLimit(emailKey)"]
CheckEmail --> EmailResult{"Email bucket allowed?"}
EmailResult --> |No| RefundIP["releaseRateLimit(ipKey)"]
RefundIP --> ReturnNull3["Return null"]
EmailResult --> |Yes| FindUser["Find user by email"]
FindUser --> Found{"User exists?"}
Found --> |No| ReturnNull4["Return null"]
Found --> |Yes| Compare["Compare password hash"]
Compare --> Valid{"Valid?"}
Valid --> |No| ReturnNull5["Return null"]
Valid --> |Yes| ReleaseBoth["releaseRateLimit(emailKey, ipKey)"]
ReleaseBoth --> ReturnUser["Return user with id, email, name, role"]
```

**Diagram sources**

- [src/auth.ts:36-94](file://src/auth.ts#L36-L94)

**Section sources**

- [src/auth.ts:28-132](file://src/auth.ts#L28-L132)

### Proxy Layer and CSRF Protection

- Defense-in-depth CSRF check for cookie-authenticated API mutations
- Cross-site request validation using Sec-Fetch-Site headers
- Origin/Referer validation for browser requests
- Bearer token requirements for non-browser authenticated callers
- Exemptions for Stripe webhooks and NextAuth endpoints
- Same-origin pre-check before request reaches API routes

```mermaid
flowchart TD
A["Incoming Request"] --> MethodCheck{"SAFE_METHOD?"}
MethodCheck --> |Yes| Allow["Allow request"]
MethodCheck --> |No| PathCheck{"Path starts with /api/?"}
PathCheck --> |No| AuthCheck{"Has NextAuth session?"}
AuthCheck --> |Yes| Allow
AuthCheck --> |No| Redirect["Redirect to /login with callbackUrl"]
PathCheck --> |Yes| AuthExempt{"Is /api/auth/* or /api/stripe/webhook?"}
AuthExempt --> |Yes| Allow
AuthExempt --> |No| FetchSite["Check sec-fetch-site header"]
FetchSite --> CrossSite{"sec-fetch-site === 'cross-site'?"}
CrossSite --> |Yes| Block["Block request"]
CrossSite --> |No| ValidateOrigin["Validate Origin/Referer"]
ValidateOrigin --> ValidOrigin{"Origin matches?"}
ValidOrigin --> |No| Block
ValidOrigin --> |Yes| Allow
```

**Diagram sources**

- [src/proxy.ts:19-44](file://src/proxy.ts#L19-L44)

**Section sources**

- [src/proxy.ts:1-87](file://src/proxy.ts#L1-L87)

### Durable Rate Limiting System

- Postgres-backed fixed-window rate limiting replacing in-memory maps
- Dual bucket system: separate limits per email and per client IP
- Atomic UPSERT operations for concurrent safety
- Window expiry tracking with automatic cleanup
- Reservation and refund mechanism for successful authentications
- Client IP extraction from X-Forwarded-For headers

```mermaid
flowchart TD
A["Request arrives"] --> ExtractIP["Extract client IP"]
ExtractIP --> CreateKeys["Create emailKey and ipKey"]
CreateKeys --> ConsumeIP["consumeRateLimit(ipKey)"]
ConsumeIP --> IPAllowed{"IP bucket allows?"}
IPAllowed --> |No| Deny["Return null (rate limited)"]
IPAllowed --> |Yes| ConsumeEmail["consumeRateLimit(emailKey)"]
ConsumeEmail --> EmailAllowed{"Email bucket allows?"}
EmailAllowed --> |No| RefundIP["releaseRateLimit(ipKey)"]
RefundIP --> Deny
EmailAllowed --> |Yes| ProcessAuth["Process authentication"]
ProcessAuth --> Success{"Auth successful?"}
Success --> |Yes| ReleaseBoth["releaseRateLimit(emailKey, ipKey)"]
ReleaseBoth --> Allow["Allow access"]
Success --> |No| KeepLimits["Keep rate limit counts"]
KeepLimits --> Deny
```

**Diagram sources**

- [src/lib/rate-limit.ts:34-95](file://src/lib/rate-limit.ts#L34-L95)
- [src/auth.ts:44-94](file://src/auth.ts#L44-L94)

**Section sources**

- [src/lib/rate-limit.ts:1-141](file://src/lib/rate-limit.ts#L1-L141)

### Session Management and Token Lifecycle

- Session strategy: JWT with role claims and secret rotation support
- Token storage: Browser cookies managed by NextAuth
- Secret rotation: AUTH_SECRET / NEXTAUTH_SECRET take priority; AUTH_SECRET_3 > AUTH_SECRET_2 > AUTH_SECRET_1 are the fallback used only when neither primary secret is set
- Environment validation: Weak secret detection and rotation warnings
- Token population: jwt callback attaches id and role
- Session exposure: session callback exposes id, email, name, and role to
  client/server
- Graceful degradation: Session role falls back to USER on lookup failure

```mermaid
sequenceDiagram
participant C as "Client"
participant S as "Server"
participant SV as "Secret Validator"
participant T as "Token"
participant SE as "Session"
C->>S : "Request protected/admin route"
S->>SV : "validateRuntimeEnv()"
SV-->>S : "Secret rotation status"
S->>T : "Read JWT from cookie"
T-->>S : "Payload {id, role}"
S->>SE : "Build session from token"
SE-->>S : "Session {user : {id, role}}"
S->>S : "Check role for admin access"
S-->>C : "Allow or deny access"
```

**Diagram sources**

- [src/auth.ts:109-130](file://src/auth.ts#L109-L130)
- [src/lib/env-validation.ts:52-66](file://src/lib/env-validation.ts#L52-L66)

**Section sources**

- [src/auth.ts:98-132](file://src/auth.ts#L98-L132)
- [src/lib/env-validation.ts:52-66](file://src/lib/env-validation.ts#L52-L66)

### User Roles and Permissions

- Role field defaults to "USER" in Prisma schema
- Enhanced role-based access control with ADMIN enforcement across multiple
  admin interfaces:
  - Admin page component (redirects non-admins)
  - Admin API endpoints for submissions, orders, templates, and pricing
    configuration
  - Header renders Admin navigation links conditionally based on role
  - Order moderation, template management, and pricing configuration restricted
    to ADMIN users

```mermaid
classDiagram
class User {
+string id
+string email
+string name
+UserRole role
}
class Session {
+User user
}
class JWT {
+string id
+string role
}
class RateLimitBucket {
+string bucketKey
+DateTime windowStart
+int count
+DateTime expiresAt
}
Session --> User : "contains"
JWT --> User : "mapped from"
RateLimitBucket --> User : "tracks attempts"
```

**Diagram sources**

- [prisma/schema.prisma:12-15](file://prisma/schema.prisma#L12-L15)
- [prisma/schema.prisma:2157-2164](file://prisma/schema.prisma#L2157-L2164)
- [src/auth.ts:7-26](file://src/auth.ts#L7-L26)

**Section sources**

- [prisma/schema.prisma:15](file://prisma/schema.prisma#L15)
- [prisma/schema.prisma:2157-2164](file://prisma/schema.prisma#L2157-L2164)
- [src/app/(admin)/admin/page.tsx:5-12](file://src/app/(admin)/admin/page.tsx#L5-L12)
- [src/app/api/admin/submissions/route.ts:7-10](file://src/app/api/admin/submissions/route.ts#L7-L10)
- [src/app/api/admin/orders/route.ts:7-10](file://src/app/api/admin/orders/route.ts#L7-L10)
- [src/app/api/admin/templates/route.ts:14-17](file://src/app/api/admin/templates/route.ts#L14-L17)
- [src/app/api/admin/pricing-config/route.ts:7-10](file://src/app/api/admin/pricing-config/route.ts#L7-L10)
- [src/components/layout/Header.tsx:30-52](file://src/components/layout/Header.tsx#L30-L52)

### Authentication Flow: Login to Protected Routes

- Login page renders LoginForm with rate limiting protection
- LoginForm submits credentials to NextAuth with dual bucket rate limiting
- On success, redirects to dashboard
- Proxy layer validates cross-site requests and CSRF protection
- Middleware enforces auth on protected routes
- Protected pages render content after successful auth
- Admin routes additionally enforce role-based access control

```mermaid
sequenceDiagram
participant L as "LoginPage"
participant F as "LoginForm"
participant RL as "Rate Limiter"
participant PX as "Proxy Layer"
participant N as "NextAuth"
participant M as "Middleware"
participant D as "Dashboard"
L->>F : "Render form"
F->>N : "signIn('credentials')"
N->>RL : "Dual bucket rate limiting"
RL-->>N : "Rate limit check passed"
N-->>F : "Result with role"
F-->>D : "Redirect to /dashboard"
D->>PX : "Access protected route"
PX->>PX : "Validate Sec-Fetch-Site header"
PX-->>D : "Allow if authenticated"
D->>M : "Access /admin route"
M->>M : "Check role === 'ADMIN'"
M-->>D : "Allow if ADMIN"
```

**Diagram sources**

- [src/app/(auth)/login/page.tsx:1-13](file://src/app/(auth)/login/page.tsx#L1-L13)
- [src/components/auth/LoginForm.tsx:14-33](file://src/components/auth/LoginForm.tsx#L14-L33)
- [src/auth.ts:44-94](file://src/auth.ts#L44-L94)
- [src/proxy.ts:19-44](file://src/proxy.ts#L19-L44)

**Section sources**

- [src/app/(auth)/login/page.tsx:1-13](file://src/app/(auth)/login/page.tsx#L1-L13)
- [src/components/auth/LoginForm.tsx:14-33](file://src/components/auth/LoginForm.tsx#L14-L33)
- [src/auth.ts:44-94](file://src/auth.ts#L44-L94)
- [src/proxy.ts:19-44](file://src/proxy.ts#L19-L44)
- [src/app/(protected)/dashboard/page.tsx:1-20](file://src/app/(protected)/dashboard/page.tsx#L1-L20)
- [src/app/(admin)/admin/page.tsx:5-12](file://src/app/(admin)/admin/page.tsx#L5-L12)

### Registration Process and Password Hashing

- Register page renders RegisterForm
- RegisterForm posts to /api/register with name, email, password
- API endpoint validates input, checks uniqueness, hashes password with bcrypt,
  creates user with default USER role
- On success, redirects to login with a success indicator

```mermaid
sequenceDiagram
participant RP as "RegisterPage"
participant RF as "RegisterForm"
participant API as "/api/register"
participant PR as "Prisma"
RP->>RF : "Render form"
RF->>API : "POST {name,email,password}"
API->>API : "Validate input"
API->>PR : "Check unique email"
PR-->>API : "OK"
API->>API : "Hash password"
API->>PR : "Create user with role 'USER'"
PR-->>API : "Created"
API-->>RF : "{success : true}"
RF-->>RP : "Redirect to /login?registered=true"
```

**Diagram sources**

- [src/app/(auth)/register/page.tsx:1-13](file://src/app/(auth)/register/page.tsx#L1-L13)
- [src/components/auth/RegisterForm.tsx:14-39](file://src/components/auth/RegisterForm.tsx#L14-L39)
- [src/app/api/register/route.ts:12-46](file://src/app/api/register/route.ts#L12-L46)

**Section sources**

- [src/app/(auth)/register/page.tsx:1-13](file://src/app/(auth)/register/page.tsx#L1-L13)
- [src/components/auth/RegisterForm.tsx:14-39](file://src/components/auth/RegisterForm.tsx#L14-L39)
- [src/app/api/register/route.ts:12-46](file://src/app/api/register/route.ts#L12-L46)

### Protected Route Groups and Authorization Hooks

- Protected group: dashboard and create routes are protected by middleware
- Admin-only group: admin routes (/admin, /admin/orders, /admin/templates,
  /admin/pricing) require ADMIN role
- Authorization hooks:
  - Admin pages: server-side check of session.user.role
  - Admin API endpoints: server-side check of session.user.id and role
  - Header navigation: conditional rendering based on role
  - Proxy layer: cross-site request validation and CSRF protection

```mermaid
flowchart TD
A["/admin routes"] --> CheckRole{"session.user.role === 'ADMIN'?"}
CheckRole --> |No| RedirectDash["redirect('/dashboard')"]
CheckRole --> |Yes| RenderAdmin["render Admin Component"]
B["Admin API Endpoints"] --> CheckAuth["auth()"]
CheckAuth --> CheckRole2{"has user.id and role === 'ADMIN'?"}
CheckRole2 --> |No| Forbidden["403 Forbidden"]
CheckRole2 --> |Yes| ProcessReq["Process admin request"]
C["Header Navigation"] --> CheckRole3{"session.user.role === 'ADMIN'?"}
CheckRole3 --> |Yes| ShowAdminLinks["Show admin navigation"]
CheckRole3 --> |No| HideAdminLinks["Hide admin navigation"]
D["Proxy Layer"] --> ValidateCSRF["Validate Sec-Fetch-Site header"]
ValidateCSRF --> Allowed{"Cross-site blocked?"}
Allowed --> |Yes| BlockReq["Block request"]
Allowed --> |No| AllowReq["Allow request"]
```

**Diagram sources**

- [src/app/(admin)/admin/page.tsx:5-12](file://src/app/(admin)/admin/page.tsx#L5-L12)
- [src/app/api/admin/submissions/route.ts:7-10](file://src/app/api/admin/submissions/route.ts#L7-L10)
- [src/app/api/admin/orders/route.ts:7-10](file://src/app/api/admin/orders/route.ts#L7-L10)
- [src/app/api/admin/templates/route.ts:14-17](file://src/app/api/admin/templates/route.ts#L14-L17)
- [src/app/api/admin/pricing-config/route.ts:7-10](file://src/app/api/admin/pricing-config/route.ts#L7-L10)
- [src/components/layout/Header.tsx:30-52](file://src/components/layout/Header.tsx#L30-L52)
- [src/proxy.ts:19-44](file://src/proxy.ts#L19-L44)

**Section sources**

- [src/proxy.ts:1-87](file://src/proxy.ts#L1-L87)
- [src/app/(admin)/admin/page.tsx:5-12](file://src/app/(admin)/admin/page.tsx#L5-L12)
- [src/app/api/admin/submissions/route.ts:7-10](file://src/app/api/admin/submissions/route.ts#L7-L10)
- [src/app/api/admin/orders/route.ts:7-10](file://src/app/api/admin/orders/route.ts#L7-L10)
- [src/app/api/admin/templates/route.ts:14-17](file://src/app/api/admin/templates/route.ts#L14-L17)
- [src/app/api/admin/pricing-config/route.ts:7-10](file://src/app/api/admin/pricing-config/route.ts#L7-L10)
- [src/components/layout/Header.tsx:30-52](file://src/components/layout/Header.tsx#L30-L52)

## Enhanced Role-Based Access Control

### Role-Based Architecture

The system implements a hierarchical role-based access control system with two
primary roles:

**USER Role (Default)**

- Full access to dashboard and creation features
- Limited to basic user functionality
- Cannot access admin interfaces or administrative features

**ADMIN Role**

- Full access to all USER features plus administrative capabilities
- Access to order moderation interface
- Access to template management system
- Access to pricing configuration interface
- Ability to approve/reject submissions
- Full administrative control over system configuration

### Role Enforcement Mechanisms

#### Server-Side Role Checks

All admin endpoints implement comprehensive role-based access control:

```mermaid
flowchart TD
A["Admin Endpoint Request"] --> B["await auth()"]
B --> C{"session.user.id exists?"}
C --> |No| D["Return 401 Unauthorized"]
C --> |Yes| E{"session.user.role === 'ADMIN'?"}
E --> |No| F["Return 403 Forbidden"]
E --> |Yes| G["Execute admin functionality"]
```

**Diagram sources**

- [src/app/api/admin/submissions/route.ts:7-10](file://src/app/api/admin/submissions/route.ts#L7-L10)
- [src/app/api/admin/orders/route.ts:7-10](file://src/app/api/admin/orders/route.ts#L7-L10)
- [src/app/api/admin/templates/route.ts:14-17](file://src/app/api/admin/templates/route.ts#L14-L17)
- [src/app/api/admin/pricing-config/route.ts:7-10](file://src/app/api/admin/pricing-config/route.ts#L7-L10)

#### Client-Side Navigation Control

The header component dynamically renders admin navigation links based on user
role:

- ADMIN users see "Admin", "Templates", and "Pricing" navigation links
- Non-ADMIN users only see standard navigation links
- Admin pages enforce role checks server-side for security

**Section sources**

- [src/app/(admin)/admin/page.tsx:5-12](file://src/app/(admin)/admin/page.tsx#L5-L12)
- [src/components/layout/Header.tsx:30-52](file://src/components/layout/Header.tsx#L30-L52)
- [src/app/api/admin/submissions/route.ts:7-10](file://src/app/api/admin/submissions/route.ts#L7-L10)
- [src/app/api/admin/orders/route.ts:7-10](file://src/app/api/admin/orders/route.ts#L7-L10)
- [src/app/api/admin/templates/route.ts:14-17](file://src/app/api/admin/templates/route.ts#L14-L17)
- [src/app/api/admin/pricing-config/route.ts:7-10](file://src/app/api/admin/pricing-config/route.ts#L7-L10)

## Admin Features Implementation

### Order Moderation System

The order moderation interface provides comprehensive administrative control
over customer orders:

**Key Features:**

- Real-time order listing with filtering by status
- Direct status modification with validation
- Internal notes management
- Bulk status updates
- Geographic zone filtering
- Quantity-based order analysis

**Implementation Details:**

- Server-side validation using Zod schemas
- Controlled status transitions based on current order state
- Preserved order history and audit trails
- Responsive design with real-time updates

**Section sources**

- [src/app/(admin)/admin/orders/page.tsx:1-30](file://src/app/(admin)/admin/orders/page.tsx#L1-L30)
- [src/components/admin/OrderModeration.tsx:1-300](file://src/components/admin/OrderModeration.tsx#L1-L300)
- [src/app/api/admin/orders/route.ts:1-40](file://src/app/api/admin/orders/route.ts#L1-L40)

### Template Management System

The template management interface enables administrators to control reusable
content templates:

**Core Functionality:**

- Template creation with predefined page structures
- Template publishing workflow
- Template deletion with instance count validation
- Template versioning and approval system
- Instance tracking for published templates

**Security Measures:**

- Template deletion prevents removal of templates with active instances
- Publishing requires template approval status
- All template operations require ADMIN role

**Section sources**

- [src/app/(admin)/admin/templates/page.tsx:1-17](file://src/app/(admin)/admin/templates/page.tsx#L1-L17)
- [src/components/admin/TemplateManager.tsx:1-269](file://src/components/admin/TemplateManager.tsx#L1-L269)
- [src/app/api/admin/templates/route.ts:1-100](file://src/app/api/admin/templates/route.ts#L1-L100)

### Pricing Configuration Interface

The comprehensive pricing configuration system allows administrators to manage
complex pricing models:

**Configuration Areas:**

- Global pricing parameters (weight, handling costs)
- Multi-zone shipping tables with weight bands
- Volume-based price tiers with validation
- Currency exchange rate management
- Real-time pricing calculation preview

**Advanced Features:**

- Live pricing preview for immediate validation
- Default configuration reset capabilities
- Comprehensive input validation and error handling
- Version tracking for configuration changes

**Section sources**

- [src/app/(admin)/admin/pricing/page.tsx:1-30](file://src/app/(admin)/admin/pricing/page.tsx#L1-L30)
- [src/components/admin/PricingConfigForm.tsx:1-710](file://src/components/admin/PricingConfigForm.tsx#L1-L710)
- [src/app/api/admin/pricing-config/route.ts:1-47](file://src/app/api/admin/pricing-config/route.ts#L1-L47)

### Administrative Dashboard

The main admin dashboard provides centralized access to all administrative
functions:

**Dashboard Features:**

- Submission monitoring with approval controls
- Real-time order statistics
- Template management overview
- Pricing configuration status
- User activity monitoring

**Section sources**

- [src/components/admin/AdminDashboard.tsx:1-168](file://src/components/admin/AdminDashboard.tsx#L1-L168)
- [src/app/api/admin/submissions/route.ts:1-38](file://src/app/api/admin/submissions/route.ts#L1-L38)

## Security Enhancements

### Hardened Login Rate Limiting

The authentication system now implements robust rate limiting to prevent
brute-force attacks:

**Dual Bucket System:**

- Separate rate limits per email address (15 attempts per 15 minutes)
- Separate rate limits per client IP address (30 attempts per 15 minutes)
- Atomic reservation and refund mechanism to prevent race conditions
- Successful authentications refund their rate limit consumption

**Database-Backed Persistence:**

- All rate limit data stored in Postgres RateLimitBucket table
- Survives server restarts and works across multiple serverless instances
- Automatic cleanup of expired buckets to prevent unbounded growth
- Concurrent-safe atomic UPSERT operations

**Attack Mitigation:**

- Prevents credential stuffing across multiple accounts from single IP
- Limits brute-force attempts per account regardless of source IP
- Bounds bcrypt CPU cost exposure during authentication attempts
- No account enumeration signals for failed attempts

**Section sources**

- [src/auth.ts:44-94](file://src/auth.ts#L44-L94)
- [src/lib/rate-limit.ts:1-141](file://src/lib/rate-limit.ts#L1-L141)
- [prisma/schema.prisma:2157-2164](file://prisma/schema.prisma#L2157-L2164)

### Cross-Site Request Protection

Enhanced CSRF protection through multiple layers of defense:

**Sec-Fetch-Site Header Validation:**

- Trusts browser's cross-site labeling over spoofable headers
- Blocks requests labeled as cross-site by the browser
- Allows safe methods (GET, HEAD, OPTIONS) without restrictions
- Validates Origin/Referer headers for same-origin verification

**Bearer Token Requirements:**

- Non-browser clients must use bearer tokens for mutations
- Cron jobs and automated workflows use bearer token authentication
- Stripe webhooks exempted due to signature-based authenticity
- NextAuth endpoints exempted for proper authentication flow

**Section sources**

- [src/proxy.ts:1-87](file://src/proxy.ts#L1-L87)

### Session Secret Rotation Support

Environment validation and session secret rotation capabilities:

**Rotation Priority (matching `resolveSessionSecret`):**

- AUTH_SECRET or NEXTAUTH_SECRET (highest priority; used when set)
- AUTH_SECRET_3 (fallback, when neither primary secret is set)
- AUTH_SECRET_2
- AUTH_SECRET_1 (lowest priority)

**Validation and Security:**

- Weak secret detection (shorter than 16 characters or placeholder values)
- Boot-time validation in production environments
- Graceful degradation when secrets are missing or invalid
- Warnings logged for non-critical configuration issues

**Section sources**

- [src/lib/env-validation.ts:52-66](file://src/lib/env-validation.ts#L52-L66)
- [src/lib/env-validation.ts:73-145](file://src/lib/env-validation.ts#L73-L145)

## Dependency Analysis

- NextAuth depends on Prisma for user lookup and bcrypt for password comparison
- Rate limiter depends on Prisma for database-backed bucket storage
- Proxy layer depends on NextAuth for session validation and custom
  authorization logic
- Environment validator runs at boot time to validate session secrets and
  runtime configuration
- Middleware depends on NextAuth auth function for enforcement
- Protected pages depend on middleware for access control
- Admin-only resources depend on role checks in both page and API layers
- Header component reads session state from NextAuth client hooks
- Admin components depend on specialized API endpoints for administrative
  functions

```mermaid
graph LR
NA["NextAuth"] --> PR["Prisma"]
NA --> BC["bcryptjs"]
RL["Rate Limiter"] --> PR
PX["Proxy Layer"] --> NA
EV["Env Validator"] --> PR
MW["Middleware"] --> NA
PD["Protected Pages"] --> MW
AP["Admin Pages"] --> NA
AA["Admin API"] --> NA
HD["Header"] --> NA
AD["Admin Components"] --> AA
```

**Diagram sources**

- [src/auth.ts:3-5](file://src/auth.ts#L3-L5)
- [src/lib/rate-limit.ts:1-2](file://src/lib/rate-limit.ts#L1-L2)
- [src/proxy.ts:3-5](file://src/proxy.ts#L3-L5)
- [src/lib/env-validation.ts:1-20](file://src/lib/env-validation.ts#L1-L20)

**Section sources**

- [src/auth.ts:3-5](file://src/auth.ts#L3-L5)
- [src/lib/rate-limit.ts:1-2](file://src/lib/rate-limit.ts#L1-L2)
- [src/proxy.ts:3-5](file://src/proxy.ts#L3-L5)
- [src/lib/env-validation.ts:1-20](file://src/lib/env-validation.ts#L1-L20)

## Performance Considerations

- Prefer JWT strategy for reduced database load on protected routes
- Keep token payload minimal; only include necessary fields (id, role)
- Use middleware matchers to limit auth checks to protected paths
- Cache infrequent admin queries and avoid heavy computations in callbacks
- Implement efficient database indexing for admin queries (user, status,
  timestamps)
- Use pagination for admin interfaces to handle large datasets efficiently
- Rate limiting uses atomic database operations to minimize contention
- Background cleanup of expired rate limit buckets reduces database bloat
- Session secret rotation avoids performance impact during normal operation

## Security Best Practices

### Rate Limiting and Brute-Force Protection

- Dual bucket system protects against both per-account and per-IP attacks
- Database-backed rate limiting ensures consistency across server instances
- Atomic reservation/refund mechanism prevents race conditions
- Successful authentications don't consume rate limit budget
- Failed attempts are counted but don't reveal account existence

### Cross-Site Request Security

- Sec-Fetch-Site header validation prevents CSRF attacks
- Origin/Referer validation provides additional same-origin verification
- Bearer token requirements for non-browser authenticated mutations
- Safe method exemptions for GET, HEAD, and OPTIONS requests
- Stripe webhook and NextAuth endpoint exemptions for proper functionality

### Session Management

- Secret rotation via the numbered list: when neither `AUTH_SECRET` nor
  `NEXTAUTH_SECRET` is set, `@auth/core` builds a verification list from
  `AUTH_SECRET_1..3` and signs with the newest present entry, so a rotation that
  keeps the old secret in the list decodes existing sessions; replacing a single
  `AUTH_SECRET`/`NEXTAUTH_SECRET` value does invalidate existing cookies.
- Weak secret detection prevents insecure configurations
- Environment validation catches misconfigurations at boot time
- Graceful degradation maintains session availability during failures
- HTTPS enforcement recommended for production deployments

### Input Validation and Sanitization

- Validate all inputs using Zod schemas for admin endpoints
- Sanitize and validate all user inputs, especially for administrative functions
- Implement rate limiting for admin API endpoints
- Use prepared statements to prevent SQL injection attacks
- Database constraints provide additional validation layer

### Session Security

- Enforce role checks at both client and server boundaries
- Implement proper session invalidation on logout
- Monitor for suspicious authentication patterns
- Regular security audits of authentication flows
- Log all admin actions for audit trail purposes

## Troubleshooting Guide

- Login fails: Verify credentials are provided and password hash matches stored
  hash
- Rate limiting errors: Check both email and IP bucket limits, verify database
  connectivity
- Cross-site request blocked: Verify Sec-Fetch-Site header is not set to
  'cross-site'
- Session not persisting: Verify cookie settings, HTTPS configuration, and
  session secret validity
- Admin access denied: Confirm user role is ADMIN and session carries role claim
- Registration errors: Check validation messages and uniqueness constraints
- Secret rotation issues: Confirm AUTH_SECRET/NEXTAUTH_SECRET take priority; the
  AUTH_SECRET_3 > AUTH_SECRET_2 > AUTH_SECRET_1 fallback applies only when neither
  primary secret is set
- Admin feature inaccessible: Check that user has ADMIN role assigned in
  database
- API endpoint failures: Verify role-based access control and bearer token
  requirements
- Navigation issues: Ensure header component correctly handles role-based
  visibility
- Database connection problems: Check RateLimitBucket table exists and is
  accessible

**Section sources**

- [src/components/auth/LoginForm.tsx:27-32](file://src/components/auth/LoginForm.tsx#L27-L32)
- [src/auth.ts:44-94](file://src/auth.ts#L44-L94)
- [src/proxy.ts:19-44](file://src/proxy.ts#L19-L44)
- [src/lib/env-validation.ts:52-66](file://src/lib/env-validation.ts#L52-L66)
- [src/app/(admin)/admin/page.tsx:6-12](file://src/app/(admin)/admin/page.tsx#L6-L12)
- [src/app/api/register/route.ts:17-32](file://src/app/api/register/route.ts#L17-L32)
- [src/app/api/admin/submissions/route.ts:7-10](file://src/app/api/admin/submissions/route.ts#L7-L10)

## Conclusion

Titchybook Creator implements a robust, security-hardened authentication and
authorization system using NextAuth with JWT. The enhanced system includes
comprehensive administrative capabilities with multiple user roles (USER,
ADMIN), sophisticated middleware-based route protection, extensive role-based
access control across admin features, hardened login rate limiting with dual
email/IP buckets, durable Postgres-backed rate limiting, enhanced proxy security
with cross-site request validation, session secret rotation support, and bearer
token requirements for mutations. The architecture balances security and
performance while providing clear extension points for future enhancements. The
system demonstrates enterprise-grade security practices with proper role
enforcement, input validation, comprehensive audit capabilities, and
defense-in-depth protection against common attack vectors.
