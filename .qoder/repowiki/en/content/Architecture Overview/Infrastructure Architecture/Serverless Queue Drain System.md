# Serverless Queue Drain System

<cite>
**Referenced Files in This Document**
- [queue-drain.ts](file://src/lib/queue-drain.ts)
- [queue-health.ts](file://src/lib/queue-health.ts)
- [route.ts (AI drain)](file://src/app/api/ai/drain/route.ts)
- [route.ts (Render drain)](file://src/app/api/render/drain/route.ts)
- [route.ts (Queue health)](file://src/app/api/queue/health/route.ts)
- [drain.yml](file://.github/workflows/drain.yml)
- [ai-book-worker.ts](file://src/workers/ai-book-worker.ts)
- [render-worker.ts](file://src/workers/render-worker.ts)
- [ai-book-job.ts](file://src/lib/ai/ai-book-job.ts)
- [pipeline.ts](file://src/lib/ai/pipeline.ts)
- [render-job.ts](file://src/lib/pdf/render-job.ts)
- [schema.prisma](file://prisma/schema.prisma)
- [QueueMonitor.tsx](file://src/components/admin/QueueMonitor.tsx)
- [queue-drain.test.ts](file://tests/unit/queue-drain.test.ts)
- [env-validation.ts](file://src/lib/env-validation.ts)
</cite>

## Update Summary
**Changes Made**
- Enhanced CI/CD drain workflows with explicit HTTP status code validation and improved Vercel SSO protection handling
- Added comprehensive error reporting for secret drift scenarios with specific HTTP status code diagnostics
- Improved queue health monitoring with fail-closed security and better operational visibility
- Updated troubleshooting guidance with enhanced error detection and resolution procedures

## Table of Contents
1. [Introduction](#introduction)
2. [Project Structure](#project-structure)
3. [Core Components](#core-components)
4. [Architecture Overview](#architecture-overview)
5. [Detailed Component Analysis](#detailed-component-analysis)
6. [Health Monitoring System](#health-monitoring-system)
7. [CI/CD Workflow Enhancements](#cicd-workflow-enhancements)
8. [Dependency Analysis](#dependency-analysis)
9. [Performance Considerations](#performance-considerations)
10. [Troubleshooting Guide](#troubleshooting-guide)
11. [Conclusion](#conclusion)

## Introduction
This document explains the Serverless Queue Drain System used by the application to process background jobs on serverless platforms such as Vercel. Because long-lived worker processes cannot be hosted there, the system exposes short-lived HTTP endpoints that claim and process due jobs within a strict wall-clock budget. A GitHub Actions workflow triggers these endpoints every five minutes. If a job is still running when the budget expires, its lease expires and a later invocation resumes it from the last persisted stage.

The system supports two queues:
- AI book pipeline queue
- Render queue

Both queues use database-backed leases, heartbeat-based renewal, retry backoff, and terminal failure handling. The enhanced system now includes comprehensive health monitoring, queue health validation, real-time visibility into drain status, failed jobs, and backlog conditions through dedicated queue monitoring endpoints, plus robust CI/CD workflows with explicit HTTP status code validation and improved Vercel SSO protection handling.

## Project Structure
The queue drain system spans API routes, shared draining logic, queue-specific claim/process implementations, workers for non-serverless environments, scheduled CI triggers, Prisma models, comprehensive health monitoring components, and enhanced CI/CD workflows.

```mermaid
graph TB
subgraph "Scheduler"
GH["GitHub Actions<br/>drain.yml"]
end
subgraph "Serverless API"
AI_DRAIN["/api/ai/drain<br/>route.ts"]
RENDER_DRAIN["/api/render/drain<br/>route.ts"]
QUEUE_HEALTH["/api/queue/health<br/>route.ts"]
LIB_DRAIN["queue-drain.ts"]
LIB_HEALTH["queue-health.ts"]
ADMIN_API["/api/admin/queue<br/>route.ts"]
end
subgraph "Queues"
AI_JOB["ai-book-job.ts"]
PIPELINE["pipeline.ts"]
RENDER_JOB["render-job.ts"]
end
subgraph "Workers"
AI_WORKER["ai-book-worker.ts"]
RENDER_WORKER["render-worker.ts"]
end
subgraph "Admin UI"
QUEUE_MONITOR["QueueMonitor.tsx"]
end
DB[("PostgreSQL")]
GH --> AI_DRAIN
GH --> RENDER_DRAIN
GH --> QUEUE_HEALTH
AI_DRAIN --> LIB_DRAIN
RENDER_DRAIN --> LIB_DRAIN
AI_DRAIN --> LIB_HEALTH
RENDER_DRAIN --> LIB_HEALTH
QUEUE_HEALTH --> LIB_HEALTH
ADMIN_API --> LIB_HEALTH
LIB_DRAIN --> AI_JOB
LIB_DRAIN --> RENDER_JOB
LIB_HEALTH --> DB
AI_JOB --> PIPELINE
RENDER_JOB --> DB
AI_WORKER --> AI_JOB
RENDER_WORKER --> RENDER_JOB
AI_JOB --> DB
PIPELINE --> DB
QUEUE_MONITOR --> ADMIN_API
```

**Diagram sources**
- [drain.yml:1-79](file://.github/workflows/drain.yml#L1-L79)
- [route.ts (AI drain):1-38](file://src/app/api/ai/drain/route.ts#L1-L38)
- [route.ts (Render drain):1-32](file://src/app/api/render/drain/route.ts#L1-L32)
- [route.ts (Queue health):1-24](file://src/app/api/queue/health/route.ts#L1-L24)
- [queue-drain.ts:1-120](file://src/lib/queue-drain.ts#L1-L120)
- [queue-health.ts:1-383](file://src/lib/queue-health.ts#L1-L383)
- [QueueMonitor.tsx:1-675](file://src/components/admin/QueueMonitor.tsx#L1-L675)

**Section sources**
- [drain.yml:1-79](file://.github/workflows/drain.yml#L1-L79)
- [route.ts (AI drain):1-38](file://src/app/api/ai/drain/route.ts#L1-L38)
- [route.ts (Render drain):1-32](file://src/app/api/render/drain/route.ts#L1-L32)
- [route.ts (Queue health):1-24](file://src/app/api/queue/health/route.ts#L1-L24)
- [queue-drain.ts:1-120](file://src/lib/queue-drain.ts#L1-L120)
- [queue-health.ts:1-383](file://src/lib/queue-health.ts#L1-L383)

## Core Components
- Shared drain runtime: bounded loop, authorization check, budget enforcement, and summary reporting.
- Serverless drain endpoints: one per queue, guarded by a shared secret.
- Queue claim and process modules: atomic claim with lease, heartbeat, retry/backoff, terminal failures, and completion.
- Workers: long-lived polling loops for environments that support them.
- Scheduler: GitHub Actions workflow invoking drains on schedule with enhanced error handling.
- Health monitoring system: comprehensive queue health validation, drain run tracking, and real-time status reporting.
- Admin dashboard: visual interface for monitoring queue health, failed jobs, and recent drain runs.
- Data model: Prisma models for AI book jobs, render jobs, and drain run history with status, attempts, lease, and output snapshots.

Key responsibilities:
- `queue-drain.ts`: Budgeted execution loop and cron authorization helper.
- `/api/ai/drain` and `/api/render/drain`: Route handlers that enforce auth, delegate to `runDrain`, and record drain runs.
- `queue-health.ts`: Comprehensive health monitoring, drain run recording, and queue status assessment.
- `/api/queue/health`: Machine-readable health endpoint for external monitors with fail-closed security.
- `ai-book-job.ts` and `pipeline.ts`: AI book lifecycle, stages, retries, and state persistence.
- `render-job.ts`: PDF rendering lifecycle, snapshot capture, and artifact publishing.
- Workers: Continuous poll-and-process loops mirroring drain behavior.
- `QueueMonitor.tsx`: Admin UI component displaying queue health metrics and operational data.
- `drain.yml`: Scheduled invocations using repository secrets with explicit HTTP status code validation.

**Section sources**
- [queue-drain.ts:1-120](file://src/lib/queue-drain.ts#L1-L120)
- [queue-health.ts:1-383](file://src/lib/queue-health.ts#L1-L383)
- [route.ts (AI drain):1-38](file://src/app/api/ai/drain/route.ts#L1-L38)
- [route.ts (Render drain):1-32](file://src/app/api/render/drain/route.ts#L1-L32)
- [route.ts (Queue health):1-24](file://src/app/api/queue/health/route.ts#L1-L24)
- [QueueMonitor.tsx:1-675](file://src/components/admin/QueueMonitor.tsx#L1-L675)

## Architecture Overview
The system uses a dual-mode processing model with comprehensive health monitoring and enhanced CI/CD workflows:
- Serverless mode: Short-lived functions invoked by GitHub Actions with explicit HTTP status code validation. They claim due jobs and process them until the function budget expires.
- Long-lived worker mode: Node processes that continuously poll and process jobs.
- Health monitoring mode: Real-time queue health assessment and status reporting with fail-closed security.
- CI/CD mode: GitHub Actions workflow with Vercel SSO protection handling and detailed error reporting.

Lease-based recovery ensures safe interruption:
- Claiming sets a lease expiration time and a unique token.
- Heartbeats extend the lease while work continues.
- If the lease expires, another runner can reclaim the job.
- Processors persist stage outputs so resumed runs continue from the last completed stage.

Enhanced health monitoring provides:
- Drain run history tracking with structured logging
- Queue health validation with configurable thresholds
- Real-time visibility into due, processing, and failed jobs
- Backlog detection and stale drain alerts
- Admin dashboard integration for operational oversight

```mermaid
sequenceDiagram
participant GH as "GitHub Actions"
participant API_AI as "/api/ai/drain"
participant API_RENDER as "/api/render/drain"
participant API_HEALTH as "/api/queue/health"
participant DRAIN as "runDrain()"
participant HEALTH as "collectQueueHealth()"
participant RECORD as "recordDrainRun()"
participant CLAIM_AI as "claimAiBookJob()"
participant PROCESS_AI as "processAiBookJob()"
participant CLAIM_RENDER as "claimRenderJob()"
participant PROCESS_RENDER as "processRenderJob()"
participant DB as "PostgreSQL"
participant ADMIN_UI as "QueueMonitor.tsx"
GH->>API_AI : POST with Bearer CRON_SECRET + HTTP 200 validation
API_AI->>DRAIN : runDrain(claimAiBookJob, processAiBookJob, budget)
DRAIN->>CLAIM_AI : claim()
CLAIM_AI->>DB : SELECT FOR UPDATE + UPDATE with lease
DB-->>CLAIM_AI : Job or null
CLAIM_AI-->>DRAIN : Job or null
alt Job available
DRAIN->>PROCESS_AI : process(job)
PROCESS_AI->>DB : heartbeat / advanceStage / complete/fail
else No job
DRAIN-->>API_AI : summary {claimed, finished, yielded}
end
API_AI->>RECORD : recordDrainRun("ai", summary)
RECORD->>DB : INSERT queueDrainRun
DB-->>RECORD : success
API_AI-->>GH : {queue, claimed, finished, yielded} + HTTP 200
GH->>API_RENDER : POST with Bearer CRON_SECRET + HTTP 200 validation
API_RENDER->>DRAIN : runDrain(claimRenderJob, processRenderJob, budget)
DRAIN->>CLAIM_RENDER : claim()
CLAIM_RENDER->>DB : SELECT FOR UPDATE + UPDATE with lease
DB-->>CLAIM_RENDER : Job or null
CLAIM_RENDER-->>DRAIN : Job or null
alt Job available
DRAIN->>PROCESS_RENDER : process(job)
PROCESS_RENDER->>DB : heartbeat / publish / fail
else No job
DRAIN-->>API_RENDER : summary {claimed, finished, yielded}
end
API_RENDER->>RECORD : recordDrainRun("render", summary)
RECORD->>DB : INSERT queueDrainRun
DB-->>RECORD : success
API_RENDER-->>GH : {queue, claimed, finished, yielded} + HTTP 200
GH->>API_HEALTH : GET with Bearer CRON_SECRET + HTTP 200 validation
API_HEALTH->>HEALTH : collectQueueHealth()
HEALTH->>DB : Query queue metrics and drain runs
DB-->>HEALTH : Queue statistics and history
HEALTH-->>API_HEALTH : QueueHealthReport
API_HEALTH-->>GH : 200 (healthy) or 503 (unhealthy)
ADMIN_UI->>API_HEALTH : GET /api/queue/health
API_HEALTH->>HEALTH : collectQueueHealth()
HEALTH->>DB : Query queue metrics and drain runs
DB-->>HEALTH : Queue statistics and history
HEALTH-->>API_HEALTH : QueueHealthReport
API_HEALTH-->>ADMIN_UI : Health report with status
```

**Diagram sources**
- [drain.yml:27-79](file://.github/workflows/drain.yml#L27-L79)
- [route.ts (AI drain):14-37](file://src/app/api/ai/drain/route.ts#L14-L37)
- [route.ts (Render drain):13-31](file://src/app/api/render/drain/route.ts#L13-L31)
- [route.ts (Queue health):11-23](file://src/app/api/queue/health/route.ts#L11-L23)
- [queue-drain.ts:52-119](file://src/lib/queue-drain.ts#L52-L119)
- [queue-health.ts:307-382](file://src/lib/queue-health.ts#L307-L382)

## Detailed Component Analysis

### Shared Drain Runtime
The shared runtime provides:
- Cron authorization via a required `CRON_SECRET` bearer token.
- A configurable wall-clock budget per invocation.
- A bounded loop that claims jobs and processes them until either no work remains or the budget is exhausted.
- Safe yielding when remaining time is too small to perform meaningful work.
- Summary metrics: claimed, finished, yielded, errored, duration.

```mermaid
flowchart TD
Start(["Start drain"]) --> Auth["Check CRON_SECRET"]
Auth --> |Unauthorized| Return401["Return 401 unauthorized"]
Auth --> |Authorized| Loop["While Date.now() < deadline"]
Loop --> Claim["Claim next due job"]
Claim --> |Error| Stop["Stop on transient DB error"]
Claim --> |Null| Done["No work; return summary"]
Claim --> |Job| CheckBudget["Check remaining budget"]
CheckBudget --> |Too small| Yield["Yield and stop"]
CheckBudget --> |Enough| Process["Run processor(job)"]
Process --> Outcome{"Settled before budget?"}
Outcome --> |Yes| Finish["Mark finished"]
Outcome --> |No| Yield
Finish --> Loop
Yield --> Done
Stop --> Done
```

**Diagram sources**
- [queue-drain.ts:41-45](file://src/lib/queue-drain.ts#L41-L45)
- [queue-drain.ts:52-119](file://src/lib/queue-drain.ts#L52-L119)

**Section sources**
- [queue-drain.ts:1-120](file://src/lib/queue-drain.ts#L1-L120)
- [queue-drain.test.ts:10-57](file://tests/unit/queue-drain.test.ts#L10-L57)
- [queue-drain.test.ts:59-98](file://tests/unit/queue-drain.test.ts#L59-L98)

### AI Book Queue
Responsibilities:
- Enqueue with active job limits and configuration checks.
- Atomic claim with lease and attempt tracking.
- Stage-based pipeline: CONCEPT, CONTENT, COMPOSE, RENDER, QA.
- Persistent stage outputs enabling resume after interruption.
- Retry backoff and terminal failure classification.
- Heartbeat-based lease renewal.

```mermaid
classDiagram
class AiBookJobModel {
+id
+userId
+concept
+templateId
+submissionId
+renderJobId
+status
+stage
+stageOutput
+attempts
+maxAttempts
+nextAttemptAt
+leaseExpiresAt
+claimToken
+errorMessage
+startedAt
+completedAt
}
class AiBookJobModule {
+enqueueAiBookJob(userId, concept, templateId)
+claimAiBookJob()
+heartbeatAiBookJob(job)
+advanceStage(job, stage, outputPatch, data)
+completeAiBook(job, outputPatch, extra)
+failAiBook(job, terminal, message)
}
class Pipeline {
+processAiBookJob(job)
-runConceptStage(job, state)
-runContentStage(job, state)
-runComposeStage(job, state)
-runRenderStage(job, state, lostLease)
-runQaStage(job, state)
}
AiBookJobModule --> AiBookJobModel : "reads/writes"
Pipeline --> AiBookJobModule : "uses"
```

**Diagram sources**
- [schema.prisma:223-250](file://prisma/schema.prisma#L223-L250)
- [ai-book-job.ts:42-60](file://src/lib/ai/ai-book-job.ts#L42-L60)
- [ai-book-job.ts:66-91](file://src/lib/ai/ai-book-job.ts#L66-L91)
- [ai-book-job.ts:105-185](file://src/lib/ai/ai-book-job.ts#L105-L185)
- [pipeline.ts:50-56](file://src/lib/ai/pipeline.ts#L50-L56)
- [pipeline.ts:179-301](file://src/lib/ai/pipeline.ts#L179-L301)
- [pipeline.ts:317-370](file://src/lib/ai/pipeline.ts#L317-L370)

**Section sources**
- [ai-book-job.ts:1-186](file://src/lib/ai/ai-book-job.ts#L1-L186)
- [pipeline.ts:1-371](file://src/lib/ai/pipeline.ts#L1-L371)
- [schema.prisma:223-250](file://prisma/schema.prisma#L223-L250)

### Render Queue
Responsibilities:
- Enqueue under submission locks with optional retry and force options.
- Atomic claim with lease and attempt tracking.
- Snapshot-based input capture for deterministic renders.
- Heartbeat-based lease renewal during rendering.
- Publishing artifacts and updating submission/page states.
- Terminal vs retryable failure classification.

```mermaid
flowchart TD
Start(["Process render job"]) --> Exhausted{"Exhausted attempts?"}
Exhausted --> |Yes| FailTerminal["Fail terminal"]
Exhausted --> |No| Capture["Capture or load frozen input"]
Capture --> Validate["Validate snapshot identity"]
Validate --> Generate["Generate PDF/artifacts"]
Generate --> LeaseOK{"Lease still valid?"}
LeaseOK --> |Yes| Publish["Publish artifacts and mark COMPLETED"]
LeaseOK --> |No| Skip["Skip publish; lease lost"]
Generate --> Error{"Exception?"}
Error --> |Yes| Classify["Classify terminal vs retryable"]
Classify --> FailPath["Fail terminal or requeue with backoff"]
Publish --> End(["Done"])
Skip --> End
FailPath --> End
```

**Diagram sources**
- [render-job.ts:107-124](file://src/lib/pdf/render-job.ts#L107-L124)
- [render-job.ts:68-94](file://src/lib/pdf/render-job.ts#L68-L94)
- [render-job.ts:95-106](file://src/lib/pdf/render-job.ts#L95-L106)

**Section sources**
- [render-job.ts:1-125](file://src/lib/pdf/render-job.ts#L1-L125)
- [schema.prisma:252-274](file://prisma/schema.prisma#L252-L274)

### Serverless Drain Endpoints
Each endpoint:
- Requires a matching `CRON_SECRET` bearer token.
- Delegates to `runDrain` with the appropriate claim and process functions.
- Records drain runs for health monitoring and historical analysis.
- Returns a JSON summary including queue name and counts.

```mermaid
sequenceDiagram
participant Client as "GitHub Actions"
participant Route as "Drain route"
participant Auth as "isCronAuthorized"
participant Runner as "runDrain"
participant Record as "recordDrainRun"
participant Claim as "claimXxxJob"
participant Proc as "processXxxJob"
Client->>Route : POST /api/{ai|render}/drain
Route->>Auth : validate Bearer token
Auth-->>Route : authorized?
alt Unauthorized
Route-->>Client : 401 unauthorized
else Authorized
Route->>Runner : runDrain(claim, process, budget)
Runner->>Claim : claim()
Claim-->>Runner : job or null
alt Job present
Runner->>Proc : process(job)
Proc-->>Runner : settled
else No job
Runner-->>Route : summary
end
Route->>Record : recordDrainRun(queue, summary)
Record-->>Route : success
Route-->>Client : {queue, claimed, finished, yielded}
end
```

**Diagram sources**
- [route.ts (AI drain):14-37](file://src/app/api/ai/drain/route.ts#L14-L37)
- [route.ts (Render drain):13-31](file://src/app/api/render/drain/route.ts#L13-L31)
- [queue-drain.ts:41-45](file://src/lib/queue-drain.ts#L41-L45)
- [queue-drain.ts:52-119](file://src/lib/queue-drain.ts#L52-L119)
- [queue-health.ts:334-382](file://src/lib/queue-health.ts#L334-L382)

**Section sources**
- [route.ts (AI drain):1-38](file://src/app/api/ai/drain/route.ts#L1-L38)
- [route.ts (Render drain):1-32](file://src/app/api/render/drain/route.ts#L1-L32)
- [queue-drain.ts:41-45](file://src/lib/queue-drain.ts#L41-L45)

### Workers (Long-Lived Mode)
Workers provide continuous polling for environments that can host long-running processes. They mirror the drain behavior:
- Poll for due jobs.
- Claim and process.
- Log events and reconnect on errors.
- Graceful shutdown with lease expiry reclaim.

```mermaid
flowchart TD
Start(["Worker start"]) --> Loop["Poll claimXxxJob()"]
Loop --> |Null| Sleep["Sleep pollMs"]
Sleep --> Loop
Loop --> |Job| Process["processXxxJob(job)"]
Process --> LogFinish["Log attempt-finished"]
LogFinish --> Loop
Process --> Error["Operation failed"]
Error --> Reconnect["Reconnect and sleep"]
Reconnect --> Loop
```

**Diagram sources**
- [ai-book-worker.ts:17-33](file://src/workers/ai-book-worker.ts#L17-L33)
- [render-worker.ts:17-32](file://src/workers/render-worker.ts#L17-L32)

**Section sources**
- [ai-book-worker.ts:1-34](file://src/workers/ai-book-worker.ts#L1-L34)
- [render-worker.ts:1-33](file://src/workers/render-worker.ts#L1-L33)

### Scheduler
The GitHub Actions workflow:
- Runs every five minutes.
- Calls both drain endpoints with the configured production URL and shared secret.
- Uses concurrency control to avoid overlapping runs.
- **Updated**: Now includes explicit HTTP status code validation and improved error reporting for Vercel SSO protection and secret drift scenarios.

```mermaid
flowchart TD
Schedule["Schedule */5 * * * *"] --> Concurrency["Concurrency group: drain-queues"]
Concurrency --> AIDrain["POST /api/ai/drain with Bearer CRON_SECRET"]
AIDrain --> ValidateHTTP["Validate HTTP 200 response"]
ValidateHTTP --> |Success| RenderDrain["POST /api/render/drain with Bearer CRON_SECRET"]
ValidateHTTP --> |Failure| ReportError["Report error with HTTP status code"]
RenderDrain --> ValidateHTTP2["Validate HTTP 200 response"]
ValidateHTTP2 --> |Success| HealthCheck["GET /api/queue/health with Bearer CRON_SECRET"]
ValidateHTTP2 --> |Failure| ReportError2["Report error with HTTP status code"]
HealthCheck --> ValidateHTTP3["Validate HTTP 200 response"]
ValidateHTTP3 --> |Success| Complete["Workflow completes successfully"]
ValidateHTTP3 --> |Failure| ReportError3["Report error with HTTP status code"]
```

**Diagram sources**
- [drain.yml:12-20](file://.github/workflows/drain.yml#L12-L20)
- [drain.yml:27-79](file://.github/workflows/drain.yml#L27-L79)

**Section sources**
- [drain.yml:1-79](file://.github/workflows/drain.yml#L1-L79)

## Health Monitoring System

### Queue Health Assessment
The health monitoring system provides comprehensive queue operability tracking through:
- **Drain run history**: Persists one record per drain invocation for throughput inspection
- **Queue depth analysis**: Counts due, processing, and failed jobs across both queues
- **Failure tracking**: Monitors recent failures within a 24-hour window
- **Scheduler freshness**: Validates that drains are running within expected timeframes
- **Backlog detection**: Identifies when runnable work exceeds acceptable age thresholds

Key health indicators include:
- `due`: Jobs runnable right now (queued past their delay, or lease expired)
- `processing`: Jobs currently held by workers
- `failed`: Total failed jobs
- `failedRecent`: Failed jobs within the last 24 hours
- `oldestDueAgeMs`: Age of the oldest runnable job
- `lastRunAgeMs`: Age since the last successful drain run
- `healthy`: Overall health status based on configured thresholds
- `reasons`: Specific reasons why a queue may be unhealthy

```mermaid
flowchart TD
Input["Queue Health Input"] --> Assess["assessQueueHealth()"]
Assess --> CheckLastRun{"Has last run?"}
CheckLastRun --> |No| NeverRan["Add 'drain-never-ran' reason"]
CheckLastRun --> |Yes| CheckStale{"Last run too old?"}
CheckStale --> |Yes| Stalled["Add 'drain-stalled' reason"]
CheckStale --> |No| CheckErrored{"Last run errored?"}
CheckErrored --> |Yes| LastError["Add 'last-run-error' reason"]
CheckErrored --> |No| CheckBacklog{"Oldest due too old?"}
NeverRan --> CheckBacklog
Stalled --> CheckBacklog
LastError --> CheckBacklog
CheckBacklog --> |Yes| DueBacklog["Add 'due-backlog' reason"]
CheckBacklog --> |No| Healthy["Queue healthy"]
DueBacklog --> Unhealthy["Queue unhealthy"]
```

**Diagram sources**
- [queue-health.ts:104-155](file://src/lib/queue-health.ts#L104-L155)

### Drain Run Recording
Every drain invocation records its outcome for health monitoring and historical analysis:
- Structured logging with event type, queue, metrics, and error information
- Database persistence of drain run history with automatic retention pruning
- Non-blocking operation that never affects drain performance
- Best-effort error handling to ensure monitoring doesn't impact core functionality

The recording system includes:
- Automatic retention policy (14-day retention with opportunistic cleanup)
- Structured JSON logging for observability
- Error resilience with graceful degradation
- Randomized cleanup to distribute database load

### Queue Health Endpoint
The `/api/queue/health` endpoint provides machine-readable queue health status for external monitors and the drain workflow itself:
- **Updated**: Fail-closed security: Reports unconfigured without CRON_SECRET rather than exposing operational data
- Authorization required via CRON_SECRET bearer token
- Returns comprehensive health report with status codes reflecting overall health
- Configurable thresholds for stale drains and backlog alerts

```mermaid
sequenceDiagram
participant Monitor as "External Monitor"
participant Route as "/api/queue/health"
participant Auth as "isCronAuthorized"
participant Collector as "collectQueueHealth"
participant DB as "PostgreSQL"
Monitor->>Route : GET /api/queue/health
Route->>Auth : validate CRON_SECRET
Auth-->>Route : authorized?
alt Unauthorized or not configured
Route-->>Monitor : 401 or 503
else Authorized
Route->>Collector : collectQueueHealth()
Collector->>DB : Query queue metrics and drain runs
DB-->>Collector : Queue statistics and history
Collector-->>Route : QueueHealthReport
Route-->>Monitor : 200 (healthy) or 503 (unhealthy)
end
```

**Diagram sources**
- [route.ts (Queue health):11-23](file://src/app/api/queue/health/route.ts#L11-L23)
- [queue-health.ts:307-327](file://src/lib/queue-health.ts#L307-L327)

### Admin Dashboard Integration
The QueueMonitor component provides a comprehensive administrative interface for queue operations:
- Real-time health status with automatic refresh every 30 seconds
- Visual indicators for queue health with color-coded badges
- Detailed metrics for due, processing, failed, and recent failed jobs
- Historical view of failed AI book and render jobs with owner information
- Recent drain run history with duration, claimed/finished/yielded counts, and status
- Configurable threshold display showing staleness and backlog alert settings

The dashboard displays:
- Overall health banner with checked timestamp and threshold configuration
- Individual queue cards with detailed metrics and health reasons
- Failed job tables with user attribution and error details
- Drain run history table with operational metrics
- Refresh controls and loading states

**Section sources**
- [queue-health.ts:1-383](file://src/lib/queue-health.ts#L1-L383)
- [route.ts (Queue health):1-24](file://src/app/api/queue/health/route.ts#L1-L24)
- [QueueMonitor.tsx:1-675](file://src/components/admin/QueueMonitor.tsx#L1-L675)

## CI/CD Workflow Enhancements

### Enhanced HTTP Status Code Validation
The CI/CD workflow now includes explicit HTTP status code validation to prevent silent failures:

- **Explicit 200 validation**: Each drain endpoint call validates that the HTTP status code is exactly 200
- **Vercel SSO protection detection**: Detects 302 redirects to vercel.com/sso-api indicating deployment protection issues
- **Secret drift detection**: Identifies 401 responses indicating CRON_SECRET mismatch between GitHub Actions and Vercel environment
- **Comprehensive error reporting**: Provides detailed error messages explaining the specific HTTP status code received and its meaning

### Improved Error Reporting for Secret Drift Scenarios
The workflow now provides enhanced diagnostic information:

- **Structured error messages**: Clear indication of whether the issue is Vercel SSO protection (302) or CRON_SECRET mismatch (401)
- **Response body capture**: Saves and displays the full response body for debugging
- **Step-level failure**: Each drain step fails immediately on non-200 responses, preventing false positives
- **Health endpoint validation**: The queue health check also validates HTTP status codes and reports stale scheduler conditions (503)

### Enhanced Queue Health Monitoring
The health check step provides additional operational insights:

- **Stale scheduler detection**: Reports when the scheduler hasn't run recently (503 status)
- **Workback pressure**: Alerts when runnable work exceeds acceptable age thresholds
- **Fail-fast behavior**: Stops the workflow immediately on any non-200 response
- **Diagnostic output**: Captures and displays the full health report for analysis

```mermaid
flowchart TD
Start["GitHub Actions Workflow Start"] --> AIDrain["Call AI drain endpoint"]
AIDrain --> CheckHTTP1{"HTTP status == 200?"}
CheckHTTP1 --> |No| Error1["Report error:<br/>302 = Vercel SSO protection<br/>401 = CRON_SECRET mismatch"]
CheckHTTP1 --> |Yes| RenderDrain["Call Render drain endpoint"]
RenderDrain --> CheckHTTP2{"HTTP status == 200?"}
CheckHTTP2 --> |No| Error2["Report error:<br/>302 = Vercel SSO protection<br/>401 = CRON_SECRET mismatch"]
CheckHTTP2 --> |Yes| HealthCheck["Call Queue health endpoint"]
HealthCheck --> CheckHTTP3{"HTTP status == 200?"}
CheckHTTP3 --> |No| Error3["Report error:<br/>302 = Vercel SSO protection<br/>401 = CRON_SECRET mismatch<br/>503 = stale scheduler"]
CheckHTTP3 --> |Yes| Success["Workflow completes successfully"]
```

**Diagram sources**
- [drain.yml:27-79](file://.github/workflows/drain.yml#L27-L79)

**Section sources**
- [drain.yml:1-79](file://.github/workflows/drain.yml#L1-L79)

## Dependency Analysis
The following diagram shows module-level dependencies between the drain runtime, endpoints, queue modules, workers, and health monitoring components.

```mermaid
graph LR
DRAIN["queue-drain.ts"] --> AI_ROUTE["/api/ai/drain/route.ts"]
DRAIN --> RENDER_ROUTE["/api/render/drain/route.ts"]
HEALTH["queue-health.ts"] --> AI_ROUTE
HEALTH --> RENDER_ROUTE
HEALTH --> QUEUE_HEALTH_ROUTE["/api/queue/health/route.ts"]
AI_ROUTE --> AI_JOB["ai-book-job.ts"]
AI_ROUTE --> PIPELINE["pipeline.ts"]
RENDER_ROUTE --> RENDER_JOB["render-job.ts"]
AI_WORKER["ai-book-worker.ts"] --> AI_JOB
RENDER_WORKER["render-worker.ts"] --> RENDER_JOB
PIPELINE --> RENDER_JOB
QUEUE_MONITOR["QueueMonitor.tsx"] --> QUEUE_HEALTH_ROUTE
ENV_VALIDATION["env-validation.ts"] --> DRAIN
```

**Diagram sources**
- [queue-drain.ts:1-120](file://src/lib/queue-drain.ts#L1-L120)
- [queue-health.ts:1-383](file://src/lib/queue-health.ts#L1-L383)
- [route.ts (AI drain):1-38](file://src/app/api/ai/drain/route.ts#L1-L38)
- [route.ts (Render drain):1-32](file://src/app/api/render/drain/route.ts#L1-L32)
- [route.ts (Queue health):1-24](file://src/app/api/queue/health/route.ts#L1-L24)
- [QueueMonitor.tsx:1-675](file://src/components/admin/QueueMonitor.tsx#L1-L675)
- [env-validation.ts:1-183](file://src/lib/env-validation.ts#L1-L183)

**Section sources**
- [queue-drain.ts:1-120](file://src/lib/queue-drain.ts#L1-L120)
- [queue-health.ts:1-383](file://src/lib/queue-health.ts#L1-L383)
- [route.ts (AI drain):1-38](file://src/app/api/ai/drain/route.ts#L1-L38)
- [route.ts (Render drain):1-32](file://src/app/api/render/drain/route.ts#L1-L32)
- [route.ts (Queue health):1-24](file://src/app/api/queue/health/route.ts#L1-L24)
- [QueueMonitor.tsx:1-675](file://src/components/admin/QueueMonitor.tsx#L1-L675)
- [env-validation.ts:1-183](file://src/lib/env-validation.ts#L1-L183)

## Performance Considerations
- Wall-clock budget: The drain loop stops when the budget is reached, preventing serverless timeouts. Configure `DRAIN_BUDGET_MS` within allowed bounds.
- Lease durations:
  - Render jobs: shorter lease suitable for I/O-bound rendering.
  - AI book jobs: longer lease for LLM calls.
- Heartbeat intervals:
  - Render: frequent heartbeats to keep short leases alive.
  - AI: less frequent heartbeats aligned with slower stages.
- Retry backoff: Both queues implement exponential-like delays to reduce contention and handle transient failures.
- Concurrency:
  - AI queue enforces a maximum number of active jobs per user.
  - GitHub Actions uses a concurrency group to serialize drain runs.
- Health monitoring overhead:
  - Drain run recording is non-blocking and best-effort
  - Health queries use efficient database aggregations
  - Admin dashboard refreshes at controlled intervals (30 seconds)
  - Retention policies prevent unbounded database growth
- **Updated**: CI/CD workflow performance:
  - Explicit HTTP status validation adds minimal overhead
  - Response body capture is buffered to temporary files
  - Fail-fast behavior prevents unnecessary downstream processing

## Troubleshooting Guide
Common issues and resolutions:
- Unauthorized drain requests: Ensure `CRON_SECRET` is set in the serverless environment and matches the value used by the scheduler.
- No jobs processed: Verify that due jobs exist and are not blocked by retry backoff or lease constraints.
- Frequent yields: Reduce workload or increase `DRAIN_BUDGET_MS` within platform limits.
- Lease lost mid-processing: Expected behavior; ensure processors persist stage outputs so resumed runs continue correctly.
- Terminal failures: Some errors should mark jobs FAILED without retries. Review error classification in queue processors.
- Worker shutdown: Workers exit gracefully; unfinished work is reclaimed when leases expire.
- Health monitoring issues:
  - Check if `CRON_SECRET` is configured for health endpoint access
  - Verify drain runs are being recorded in the database
  - Review health thresholds (`QUEUE_STALE_DRAIN_MS`, `QUEUE_BACKLOG_ALERT_MS`)
  - Monitor structured logs for `queue-drain-finished` and `queue-drain-record-failed` events

**Updated**: CI/CD workflow troubleshooting:
- **HTTP 302 errors**: Indicates Vercel Deployment Protection is redirecting to SSO authentication. Check deployment protection settings and ensure the production URL is accessible without SSO prompts.
- **HTTP 401 errors**: Indicates CRON_SECRET mismatch between GitHub Actions secrets and Vercel environment variables. Verify both values match exactly.
- **HTTP 503 errors**: Indicates stale scheduler or workback pressure. Check if the GitHub Actions workflow is running regularly and review queue health metrics.
- **Silent failures**: The enhanced workflow now fails loudly on any non-200 response, preventing false positives where drains appear to succeed but don't actually process jobs.
- **Environment validation**: Use `validateRuntimeEnv()` to detect configuration issues at process startup, including missing CRON_SECRET which would cause all drain endpoints to return 401.

Operational checks:
- Confirm GitHub Actions secrets `PROD_URL` and `CRON_SECRET` are configured.
- Monitor drain summaries returned by endpoints for claimed, finished, and yielded counts.
- Inspect job logs for events like stage transitions, lease loss, and failures.
- Use `/api/queue/health` endpoint for automated health checking.
- Review admin dashboard for visual queue status and failed job details.
- Check drain run history for throughput patterns and error trends.
- **Updated**: Monitor CI/CD workflow logs for HTTP status codes and error messages to quickly identify Vercel SSO protection or secret drift issues.

**Section sources**
- [queue-drain.ts:41-45](file://src/lib/queue-drain.ts#L41-L45)
- [queue-drain.ts:52-119](file://src/lib/queue-drain.ts#L52-L119)
- [queue-health.ts:80-101](file://src/lib/queue-health.ts#L80-L101)
- [queue-health.ts:334-382](file://src/lib/queue-health.ts#L334-L382)
- [route.ts (Queue health):11-23](file://src/app/api/queue/health/route.ts#L11-L23)
- [drain.yml:27-79](file://.github/workflows/drain.yml#L27-L79)
- [env-validation.ts:89-95](file://src/lib/env-validation.ts#L89-L95)

## Conclusion
The Serverless Queue Drain System enables reliable background processing on serverless platforms by combining short-lived, budgeted HTTP endpoints with robust database-backed leases, heartbeats, and persistent stage outputs. The enhanced system now includes comprehensive health monitoring, queue health validation, real-time visibility into drain status, failed jobs, and backlog conditions through dedicated queue monitoring endpoints, plus significantly improved CI/CD workflows with explicit HTTP status code validation and enhanced error reporting for Vercel SSO protection and secret drift scenarios. It supports both serverless-driven drains and long-lived workers, ensuring consistent behavior across deployment targets. Proper configuration of secrets, budgets, and environment variables is essential for stable operation. The integrated health monitoring system provides operational insights through structured logging, database-backed history, and administrative dashboards, helping maintain healthy throughput and quick recovery from interruptions. The enhanced CI/CD workflows now fail fast and provide detailed diagnostic information, preventing silent failures and enabling rapid resolution of deployment protection and credential drift issues.