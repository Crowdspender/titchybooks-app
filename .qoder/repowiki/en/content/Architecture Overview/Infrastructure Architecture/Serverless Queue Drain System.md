# Serverless Queue Drain System

<cite>
**Referenced Files in This Document**
- [queue-drain.ts](file://src/lib/queue-drain.ts)
- [queue-trigger.ts](file://src/lib/queue-trigger.ts)
- [route.ts (AI drain)](file://src/app/api/ai/drain/route.ts)
- [route.ts (Render drain)](file://src/app/api/render/drain/route.ts)
- [route.ts (Queue health)](file://src/app/api/queue/health/route.ts)
- [route.ts (AI books)](file://src/app/api/ai/books/route.ts)
- [route.ts (Submission submit)](file://src/app/api/submissions/[id]/submit/route.ts)
- [drain.yml](file://.github/workflows/drain.yml)
- [ai-book-worker.ts](file://src/workers/ai-book-worker.ts)
- [render-worker.ts](file://src/workers/render-worker.ts)
- [ai-book-job.ts](file://src/lib/ai/ai-book-job.ts)
- [pipeline.ts](file://src/lib/ai/pipeline.ts)
- [render-job.ts](file://src/lib/pdf/render-job.ts)
- [schema.prisma](file://prisma/schema.prisma)
- [QueueMonitor.tsx](file://src/components/admin/QueueMonitor.tsx)
- [queue-drain.test.ts](file://tests/unit/queue-drain.test.ts)
- [queue-trigger.test.ts](file://tests/unit/queue-trigger.test.ts)
- [env-validation.ts](file://src/lib/env-validation.ts)
</cite>

## Update Summary

**Changes Made**

- Hardened queue dispatch timing logic by capturing a single clock reading at
  the start of the wake function rather than calling Date.now() multiple times.
- Prevented race conditions where time could advance between deadline
  calculation and guard check, ensuring consistent timing behavior across the
  queue dispatch system.
- Added test coverage for explicit deadlines using one clock reading to validate
  the hardened timing logic.
- Enhanced `drainDispatchDeadline()` function with optional `startedAt`
  parameter for consistent deadline calculations.
- Improved budget validation in `wakeQueue()` to use atomic clock readings for
  reliable timing checks.

## Table of Contents

1. [Introduction](#introduction)
2. [Project Structure](#project-structure)
3. [Core Components](#core-components)
4. [Architecture Overview](#architecture-overview)
5. [Detailed Component Analysis](#detailed-component-analysis)
6. [Health Monitoring System](#health-monitoring-system)
7. [Dual-Trigger Architecture](#dual-trigger-architecture)
8. [CI/CD Workflow Enhancements](#cicd-workflow-enhancements)
9. [Dependency Analysis](#dependency-analysis)
10. [Performance Considerations](#performance-considerations)
11. [Troubleshooting Guide](#troubleshooting-guide)
12. [Conclusion](#conclusion)

## Introduction

This document explains the Serverless Queue Drain System used by the application
to process background jobs on serverless platforms such as Vercel. Because
long-lived worker processes cannot be hosted there, the system exposes
short-lived HTTP endpoints that claim and process due jobs within a strict
wall-clock budget. The system now uses a dual-trigger architecture:
application-triggered drains provide immediate response to job enqueues, while
GitHub Actions serves as a resilient backup scheduler running every five
minutes.

The system supports two queues:

- AI book pipeline queue
- Render queue

Both queues use database-backed leases, heartbeat-based renewal, retry backoff,
and terminal failure handling. The enhanced system includes comprehensive health
monitoring, queue health validation, real-time visibility into drain status,
failed jobs, and backlog conditions through dedicated queue monitoring
endpoints, plus robust CI/CD workflows with explicit HTTP status code validation
and improved Vercel SSO protection handling.

## Project Structure

The queue drain system spans API routes, shared draining logic, queue-specific
claim/process implementations, workers for non-serverless environments,
application-triggered queue management, scheduled CI triggers, Prisma models,
comprehensive health monitoring components, and enhanced CI/CD workflows.

```mermaid
graph TB
subgraph "Application Triggers"
AI_BOOKS["/api/ai/books<br/>POST"]
SUBMIT["/api/submissions/[id]/submit<br/>POST"]
WAKE["wakeQueue()"]
CONTINUE["continueQueue()"]
end
subgraph "Scheduler"
GH["GitHub Actions<br/>drain.yml"]
end
subgraph "Serverless API"
AI_DRAIN["/api/ai/drain<br/>route.ts"]
RENDER_DRAIN["/api/render/drain<br/>route.ts"]
QUEUE_HEALTH["/api/queue/health<br/>route.ts"]
LIB_DRAIN["queue-drain.ts"]
LIB_HEALTH["queue-health.ts"]
LIB_TRIGGER["queue-trigger.ts"]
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
AI_BOOKS --> WAKE
SUBMIT --> WAKE
WAKE --> AI_DRAIN
WAKE --> RENDER_DRAIN
AI_DRAIN --> CONTINUE
RENDER_DRAIN --> CONTINUE
CONTINUE --> DB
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
LIB_TRIGGER --> DB
AI_JOB --> PIPELINE
RENDER_JOB --> DB
AI_WORKER --> AI_JOB
RENDER_WORKER --> RENDER_JOB
AI_JOB --> DB
PIPELINE --> DB
QUEUE_MONITOR --> ADMIN_API
```

**Diagram sources**

- [queue-trigger.ts:1-100](file://src/lib/queue-trigger.ts#L1-L100)
- [route.ts (AI drain):1-44](file://src/app/api/ai/drain/route.ts#L1-L44)
- [route.ts (Render drain):1-35](file://src/app/api/render/drain/route.ts#L1-L35)
- [route.ts (AI books):1-174](file://src/app/api/ai/books/route.ts#L1-L174)
- [route.ts (Submission submit):1-19](file://src/app/api/submissions/[id]/submit/route.ts#L1-L19)
- [drain.yml:1-79](file://.github/workflows/drain.yml#L1-L79)

**Section sources**

- [queue-trigger.ts:1-100](file://src/lib/queue-trigger.ts#L1-L100)
- [route.ts (AI drain):1-44](file://src/app/api/ai/drain/route.ts#L1-L44)
- [route.ts (Render drain):1-35](file://src/app/api/render/drain/route.ts#L1-L35)
- [route.ts (AI books):1-174](file://src/app/api/ai/books/route.ts#L1-L174)
- [route.ts (Submission submit):1-19](file://src/app/api/submissions/[id]/submit/route.ts#L1-L19)
- [drain.yml:1-79](file://.github/workflows/drain.yml#L1-L79)

## Core Components

- Shared drain runtime: bounded loop, authorization check, budget enforcement,
  and summary reporting.
- Application-triggered queue management: `wakeQueue()` for immediate background
  dispatch and `continueQueue()` for self-sustaining chains with deadline
  awareness.
- Serverless drain endpoints: one per queue, guarded by a shared secret, now
  chaining continuation calls with propagated deadlines.
- Queue claim and process modules: atomic claim with lease, heartbeat,
  retry/backoff, terminal failures, and completion.
- Workers: long-lived polling loops for environments that support them.
- Scheduler: GitHub Actions workflow invoking drains on schedule with enhanced
  error handling, serving as backup trigger.
- Health monitoring system: comprehensive queue health validation, drain run
  tracking, and real-time status reporting.
- Admin dashboard: visual interface for monitoring queue health, failed jobs,
  and recent drain runs.
- Data model: Prisma models for AI book jobs, render jobs, and drain run history
  with status, attempts, lease, and output snapshots.

Key responsibilities:

- `queue-drain.ts`: Budgeted execution loop, cron authorization helper, and
  deadline-aware budget calculation.
- `queue-trigger.ts`: Application-triggered queue management with safe origin
  validation, deadline propagation, and continuation logic.
- `/api/ai/drain` and `/api/render/drain`: Route handlers that enforce auth,
  delegate to `runDrain`, record drain runs, and chain continuation calls with
  deadline propagation.
- `/api/ai/books` and `/api/submissions/[id]/submit`: Application endpoints that
  trigger immediate queue processing via `wakeQueue()`.
- `queue-health.ts`: Comprehensive health monitoring, drain run recording, and
  queue status assessment.
- `/api/queue/health`: Machine-readable health endpoint for external monitors
  with fail-closed security.
- `ai-book-job.ts` and `pipeline.ts`: AI book lifecycle, stages, retries, and
  state persistence.
- `render-job.ts`: PDF rendering lifecycle, snapshot capture, and artifact
  publishing.
- Workers: Continuous poll-and-process loops mirroring drain behavior.
- `QueueMonitor.tsx`: Admin UI component displaying queue health metrics and
  operational data.
- `drain.yml`: Scheduled invocations using repository secrets with explicit HTTP
  status code validation.

**Section sources**

- [queue-drain.ts:1-125](file://src/lib/queue-drain.ts#L1-L125)
- [queue-trigger.ts:1-100](file://src/lib/queue-trigger.ts#L1-L100)
- [queue-health.ts:1-383](file://src/lib/queue-health.ts#L1-L383)
- [route.ts (AI drain):1-44](file://src/app/api/ai/drain/route.ts#L1-L44)
- [route.ts (Render drain):1-35](file://src/app/api/render/drain/route.ts#L1-L35)
- [route.ts (AI books):1-174](file://src/app/api/ai/books/route.ts#L1-L174)
- [route.ts (Submission submit):1-19](file://src/app/api/submissions/[id]/submit/route.ts#L1-L19)
- [route.ts (Queue health):1-24](file://src/app/api/queue/health/route.ts#L1-L24)
- [QueueMonitor.tsx:1-675](file://src/components/admin/QueueMonitor.tsx#L1-L675)

## Architecture Overview

The system uses a dual-mode processing model with comprehensive health
monitoring and enhanced CI/CD workflows:

- **Application-triggered mode**: Short-lived functions invoked immediately when
  jobs are enqueued, providing instant response without waiting for scheduled
  triggers.
- **Scheduled mode**: GitHub Actions workflow invoking drains every five minutes
  as a resilient backup mechanism.
- Long-lived worker mode: Node processes that continuously poll and process
  jobs.
- Health monitoring mode: Real-time queue health assessment and status reporting
  with fail-closed security.
- CI/CD mode: GitHub Actions workflow with Vercel SSO protection handling and
  detailed error reporting.

Lease-based recovery ensures safe interruption:

- Claiming sets a lease expiration time and a unique token.
- Heartbeats extend the lease while work continues.
- If the lease expires, another runner can reclaim the job.
- Processors persist stage outputs so resumed runs continue from the last
  completed stage.

Enhanced health monitoring provides:

- Drain run history tracking with structured logging
- Queue health validation with configurable thresholds
- Real-time visibility into due, processing, and failed jobs
- Backlog detection and stale drain alerts
- Admin dashboard integration for operational oversight

```mermaid
sequenceDiagram
participant App as "Application"
participant GH as "GitHub Actions"
participant API_BOOKS as "/api/ai/books"
participant API_AI as "/api/ai/drain"
participant API_RENDER as "/api/render/drain"
participant API_HEALTH as "/api/queue/health"
participant DRAIN as "runDrain()"
participant TRIGGER as "queue-trigger.ts"
participant HEALTH as "collectQueueHealth()"
participant RECORD as "recordDrainRun()"
participant CLAIM_AI as "claimAiBookJob()"
participant PROCESS_AI as "processAiBookJob()"
participant CLAIM_RENDER as "claimRenderJob()"
participant PROCESS_RENDER as "processRenderJob()"
participant DB as "PostgreSQL"
participant ADMIN_UI as "QueueMonitor.tsx"
Note over App : Job Enqueue
App->>API_BOOKS : POST /api/ai/books
API_BOOKS->>TRIGGER : wakeQueue("ai", deadline)
TRIGGER->>API_AI : Background POST /api/ai/drain
Note over GH : Scheduled Backup
GH->>API_AI : POST with Bearer CRON_SECRET + HTTP 200 validation
API_AI->>DRAIN : runDrain(claimAiBookJob, processAiBookJob, budget)
DRAIN->>CLAIM_AI : claim()
CLAIM_AI->>DB : SELECT FOR UPDATE + UPDATE with lease
DB-->>CLAIM_AI : Job or null
CLAIM_AI-->>DRAIN : Job or null
alt Job available
DRAIN->>PROCESS_AI : process(job, deadline)
PROCESS_AI->>DB : heartbeat / advanceStage / complete/fail
else No job
DRAIN-->>API_AI : summary {claimed, finished, yielded}
end
API_AI->>RECORD : recordDrainRun("ai", summary)
RECORD->>DB : INSERT queueDrainRun
DB-->>RECORD : success
API_AI->>TRIGGER : continueQueue("ai", dispatchDeadline)
TRIGGER->>DB : Check pending jobs
DB-->>TRIGGER : Pending count
alt Pending > 0
TRIGGER->>API_AI : wakeQueue("ai", delay, deadline)
else Empty
TRIGGER-->>API_AI : Stop chain
end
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
API_RENDER->>TRIGGER : continueQueue("render", dispatchDeadline)
TRIGGER->>DB : Check pending jobs
DB-->>TRIGGER : Pending count
alt Pending > 0
TRIGGER->>API_RENDER : wakeQueue("render", delay, deadline)
else Empty
TRIGGER-->>API_RENDER : Stop chain
end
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

- [queue-trigger.ts:24-100](file://src/lib/queue-trigger.ts#L24-L100)
- [route.ts (AI drain):14-44](file://src/app/api/ai/drain/route.ts#L14-L44)
- [route.ts (Render drain):13-35](file://src/app/api/render/drain/route.ts#L13-L35)
- [route.ts (AI books):157-174](file://src/app/api/ai/books/route.ts#L157-L174)
- [route.ts (Submission submit):11-19](file://src/app/api/submissions/[id]/submit/route.ts#L11-L19)
- [drain.yml:27-79](file://.github/workflows/drain.yml#L27-L79)

## Detailed Component Analysis

### Application-Triggered Queue Management

The new `queue-trigger.ts` module provides application-driven queue processing
with enhanced deadline awareness. It reduces, but does not eliminate, reliance
on scheduled triggers: a budget skip can end a continuation chain while work
remains, so the GitHub Actions schedule stays the documented backup.

**Updated** `drainDispatchDeadline()` function with hardened timing logic:

- Calculates absolute deadline for drain operations based on max duration and
  safety margin
- Uses `INVOCATION_SAFETY_MS` (2 seconds) to reserve time for cleanup and
  continuation
- Provides consistent deadline calculation across all drain operations with
  optional `startedAt` parameter
- Ensures sufficient time for heartbeat, pending count checks, and continuation
  delays
- **Hardened**: Now accepts optional `startedAt` parameter to prevent race
  conditions where time could advance between deadline calculation and guard
  check

**Updated** `wakeQueue()` function with hardened timing logic:

- Uses Next.js `after()` API to dispatch drain requests asynchronously without
  delaying responses
- Validates application origin from `NEXTAUTH_URL` environment variable for
  security
- Requires `CRON_SECRET` for authenticated drain requests
- Supports optional delay parameter and absolute deadline for continuation
  chains
- Implements safe origin validation preventing malicious Host header attacks
- Includes budget validation to skip dispatch when insufficient time remains
- **Hardened**: Captures a single clock reading (`now = Date.now()`) at the
  start of the wake function rather than calling `Date.now()` multiple times
- **Hardened**: Uses atomic timing checks to prevent race conditions where time
  could advance between deadline calculation and guard check
- Logs detailed error information for debugging including
  `insufficient-dispatch-budget` events
- Bounded dispatch acknowledgement with 5-second timeout to prevent hanging
  callbacks

**Updated** `continueQueue()` function with deadline propagation:

- Checks for pending work in specified queue (QUEUED status or expired leases)
- Automatically chains continuation calls when work remains with deadline
  awareness
- Uses 15-second delay between continuation attempts to prevent excessive
  polling
- Stops the chain when queue is empty, preventing unnecessary resource usage
- Propagates dispatch deadlines through continuation chains for consistent
  timing
- Provides self-sustaining queue processing without external scheduling

```mermaid
flowchart TD
Start(["Application Trigger"]) --> Wake["wakeQueue(queue, delay, deadline)"]
Wake --> CaptureClock["Capture single clock reading: now = Date.now()"]
CaptureClock --> ValidateOrigin{"Valid NEXTAUTH_URL?"}
ValidateOrigin --> |No| LogSkip["Log 'invalid-app-url'"]
ValidateOrigin --> |Yes| CheckSecret{"CRON_SECRET exists?"}
CheckSecret --> |No| LogMissing["Log 'missing-cron-secret'"]
CheckSecret --> |Yes| CheckBudget{"Sufficient dispatch budget?<br/>(using atomic now)"}
CheckBudget --> |No| LogInsufficient["Log 'insufficient-dispatch-budget'"]
CheckBudget --> |Yes| Dispatch["Background POST /api/{queue}/drain"]
Dispatch --> Success{"HTTP 200?"}
Success --> |No| LogFailed["Log 'queue-wake-failed'"]
Success --> |Yes| Complete["Request completed"]
LogSkip --> End(["End"])
LogMissing --> End
LogInsufficient --> End
LogFailed --> End
Complete --> End
Continue(["continueQueue(queue, deadline)"]) --> CheckPending{"Pending jobs exist?"}
CheckPending --> |No| StopChain["Stop continuation chain"]
CheckPending --> |Yes| Delay["Wait 15 seconds"]
Delay --> WakeAgain["wakeQueue(queue, 15000, deadline)"]
WakeAgain --> Continue
StopChain --> End
```

**Diagram sources**

- [queue-trigger.ts:24-100](file://src/lib/queue-trigger.ts#L24-L100)

**Section sources**

- [queue-trigger.ts:1-100](file://src/lib/queue-trigger.ts#L1-L100)
- [queue-trigger.test.ts:1-180](file://tests/unit/queue-trigger.test.ts#L1-L180)

### Shared Drain Runtime

The shared runtime provides:

- Cron authorization via a required `CRON_SECRET` bearer token.
- A configurable wall-clock budget per invocation with deadline-aware
  calculation.
- A bounded loop that claims jobs and processes them until either no work
  remains or the budget is exhausted.
- Safe yielding when remaining time is too small to perform meaningful work.
- Summary metrics: claimed, finished, yielded, errored, duration.

**Updated** `drainBudgetMs()` now accepts `maxDurationMs` parameter:

- Reserves `DRAIN_COMPLETION_RESERVE_MS` (25 seconds) for heartbeat, pending
  count, continuation delay, and bounded dispatch acknowledgement
- Configurable via `DRAIN_BUDGET_MS` environment variable with bounds checking
  (5s to 240s)
- Falls back to default 35s budget when configuration is invalid
- Ensures sufficient time for completion tasks even when configured budget
  exceeds maxDuration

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
CheckBudget --> |Enough| Process["Run processor(job, deadline)"]
Process --> Outcome{"Settled before budget?"}
Outcome --> |Yes| Finish["Mark finished"]
Outcome --> |No| Yield
Finish --> Loop
Yield --> Done
Stop --> Done
```

**Diagram sources**

- [queue-drain.ts:37-43](file://src/lib/queue-drain.ts#L37-L43)
- [queue-drain.ts:57-124](file://src/lib/queue-drain.ts#L57-L124)

**Section sources**

- [queue-drain.ts:1-125](file://src/lib/queue-drain.ts#L1-L125)
- [queue-drain.test.ts:1-149](file://tests/unit/queue-drain.test.ts#L1-L149)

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

Each endpoint now includes application-triggered continuation with deadline
propagation:

- Requires a matching `CRON_SECRET` bearer token.
- Delegates to `runDrain` with the appropriate claim and process functions.
- Records drain runs for health monitoring and historical analysis.
- Returns a JSON summary including queue name and counts.
- **Updated**: Chains `continueQueue()` call with propagated dispatch deadline
  for self-sustaining processing.
- **Updated**: AI drain also wakes render queue when jobs are claimed, passing
  the same deadline.
- **Updated**: Both endpoints calculate dispatch deadlines using
  `drainDispatchDeadline()` for consistent timing.

```mermaid
sequenceDiagram
participant Client as "Application/GitHub Actions"
participant Route as "Drain route"
participant Auth as "isCronAuthorized"
participant Runner as "runDrain"
participant Record as "recordDrainRun"
participant Trigger as "queue-trigger"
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
Runner->>Proc : process(job, deadline)
Proc-->>Runner : settled
else No job
Runner-->>Route : summary
end
Route->>Record : recordDrainRun(queue, summary)
Record-->>Route : success
Route->>Trigger : continueQueue(queue, dispatchDeadline)
alt AI queue with claimed jobs
Route->>Trigger : wakeQueue("render", 0, dispatchDeadline)
end
Route-->>Client : {queue, claimed, finished, yielded}
end
```

**Diagram sources**

- [route.ts (AI drain):14-44](file://src/app/api/ai/drain/route.ts#L14-L44)
- [route.ts (Render drain):13-35](file://src/app/api/render/drain/route.ts#L13-L35)
- [queue-drain.ts:37-43](file://src/lib/queue-drain.ts#L37-L43)
- [queue-drain.ts:57-124](file://src/lib/queue-drain.ts#L57-L124)
- [queue-health.ts:334-382](file://src/lib/queue-health.ts#L334-L382)

**Section sources**

- [route.ts (AI drain):1-44](file://src/app/api/ai/drain/route.ts#L1-L44)
- [route.ts (Render drain):1-35](file://src/app/api/render/drain/route.ts#L1-L35)
- [queue-drain.ts:37-43](file://src/lib/queue-drain.ts#L37-L43)

### Application Integration Points

Application endpoints now trigger immediate queue processing with deadline
awareness:

**AI Books Creation**:

- After successful AI book job enqueue, calls `wakeQueue("ai")` to start
  immediate processing
- Provides instant feedback without waiting for scheduled triggers
- Maintains idempotency and rate limiting

**Submission Submission**:

- After successful render job enqueue, calls `wakeQueue("render")` for immediate
  processing
- Ensures rapid turnaround for user submissions
- Integrates seamlessly with existing submission workflow

```mermaid
flowchart TD
AppStart(["Application Request"]) --> Enqueue["Enqueue Job"]
Enqueue --> Success{"Enqueue Success?"}
Success --> |No| ErrorResponse["Return Error Response"]
Success --> |Yes| Wake["wakeQueue(queue) via after()"]
Wake --> Response["Return Success Response"]
Wake -.-> Background["Background, after response"]
Background --> Drain["POST /api/{queue}/drain"]
Drain --> Process["Process Jobs"]
ErrorResponse --> End(["End"])
Response --> End
Process --> End
```

**Diagram sources**

- [route.ts (AI books):157-174](file://src/app/api/ai/books/route.ts#L157-L174)
- [route.ts (Submission submit):11-19](file://src/app/api/submissions/[id]/submit/route.ts#L11-L19)

**Section sources**

- [route.ts (AI books):1-174](file://src/app/api/ai/books/route.ts#L1-L174)
- [route.ts (Submission submit):1-19](file://src/app/api/submissions/[id]/submit/route.ts#L1-L19)

### Workers (Long-Lived Mode)

Workers provide continuous polling for environments that can host long-running
processes. They mirror the drain behavior:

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

The GitHub Actions workflow now serves as a resilient backup trigger:

- Runs every five minutes.
- Calls both drain endpoints with the configured production URL and shared
  secret.
- Uses concurrency control to avoid overlapping runs.
- **Updated**: Now includes explicit HTTP status code validation and improved
  error reporting for Vercel SSO protection and secret drift scenarios.
- **Updated**: Functions as backup trigger while application-triggered drains
  handle immediate processing needs.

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

The health monitoring system provides comprehensive queue operability tracking
through:

- **Drain run history**: Persists one record per drain invocation for throughput
  inspection
- **Queue depth analysis**: Counts due, processing, and failed jobs across both
  queues
- **Failure tracking**: Monitors recent failures within a 24-hour window
- **Scheduler freshness**: Validates that drains are running within expected
  timeframes
- **Backlog detection**: Identifies when runnable work exceeds acceptable age
  thresholds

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
Stalled --> CheckErrored
LastError --> CheckBacklog
CheckBacklog --> |Yes| DueBacklog["Add 'due-backlog' reason"]
CheckBacklog --> |No| Collect["Accumulated reasons"]
DueBacklog --> Collect
Collect --> Decide{"Any reasons?"}
Decide --> |No| Healthy["Queue healthy"]
Decide --> |Yes| Unhealthy["Queue unhealthy"]
```

**Diagram sources**

- [queue-health.ts:104-155](file://src/lib/queue-health.ts#L104-L155)

### Drain Run Recording

Every drain invocation records its outcome for health monitoring and historical
analysis:

- Structured logging with event type, queue, metrics, and error information
- Database persistence of drain run history with automatic retention pruning
- Non-blocking operation that never affects drain performance
- Best-effort error handling to ensure monitoring doesn't impact core
  functionality

The recording system includes:

- Automatic retention policy (14-day retention with opportunistic cleanup)
- Structured JSON logging for observability
- Error resilience with graceful degradation
- Randomized cleanup to distribute database load

### Queue Health Endpoint

The `/api/queue/health` endpoint provides machine-readable queue health status
for external monitors and the drain workflow itself:

- **Updated**: Fail-closed security: Reports unconfigured without CRON_SECRET
  rather than exposing operational data
- Authorization required via CRON_SECRET bearer token
- Returns comprehensive health report with status codes reflecting overall
  health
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

The QueueMonitor component provides a comprehensive administrative interface for
queue operations:

- Real-time health status with automatic refresh every 30 seconds
- Visual indicators for queue health with color-coded badges
- Detailed metrics for due, processing, failed, and recent failed jobs
- Historical view of failed AI book and render jobs with owner information
- Recent drain run history with duration, claimed/finished/yielded counts, and
  status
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

## Dual-Trigger Architecture

### Application-Triggered Drains

The primary trigger mechanism now comes from application events with enhanced
deadline awareness:

- Immediate response to job enqueues without waiting for scheduled triggers
- Secure origin validation prevents malicious Host header attacks
- Asynchronous dispatch using Next.js `after()` API
- Self-sustaining continuation chains with deadline propagation for efficient
  queue processing
- Fallback to scheduled triggers if application triggers fail
- Budget validation prevents dispatch when insufficient time remains
- **Hardened**: Single clock reading capture prevents race conditions in
  timing-sensitive operations

### Scheduled Backup Triggers

GitHub Actions continues to serve as a resilient backup:

- Runs every five minutes regardless of application activity
- Provides disaster recovery if application triggers fail
- Enhanced HTTP status validation ensures reliable operation
- Detailed error reporting for troubleshooting deployment issues

### Continuation Chain Logic

The system implements intelligent continuation logic with deadline propagation:

- `continueQueue()` checks for pending work before triggering additional drains
- 15-second delay between continuation attempts prevents excessive polling
- Chain stops automatically when queue becomes empty
- Prevents resource waste while ensuring timely processing
- Propagates dispatch deadlines through continuation chains for consistent
  timing
- **Hardened**: Consistent timing behavior across continuation chains prevents
  race conditions

```mermaid
flowchart TD
Event["Application Event"] --> Primary["Primary: Application Trigger"]
Event --> Secondary["Secondary: Scheduled Trigger"]
Primary --> Immediate["Immediate Processing"]
Secondary --> Backup["Backup Processing"]
Immediate --> Chain["Continuation Chain"]
Chain --> CheckWork{"Pending Work?"}
CheckWork --> |Yes| CheckBudget{"Sufficient budget?<br/>(atomic timing)"}
CheckBudget --> |No| Skip["Skip dispatch"]
CheckBudget --> |Yes| Delay["15s Delay"]
Delay --> Chain
CheckWork --> |No| Stop["Stop Chain"]
Backup --> Verify["Verify Status"]
Verify --> Healthy{"System Healthy?"}
Healthy --> |Yes| Continue["Continue Operation"]
Healthy --> |No| Alert["Alert & Investigate"]
```

**Diagram sources**

- [queue-trigger.ts:24-100](file://src/lib/queue-trigger.ts#L24-L100)
- [route.ts (AI drain):28-33](file://src/app/api/ai/drain/route.ts#L28-L33)
- [route.ts (Render drain):20-24](file://src/app/api/render/drain/route.ts#L20-L24)

## CI/CD Workflow Enhancements

### Enhanced HTTP Status Code Validation

The CI/CD workflow now includes explicit HTTP status code validation to prevent
silent failures:

- **Explicit 200 validation**: Each drain endpoint call validates that the HTTP
  status code is exactly 200
- **Vercel SSO protection detection**: Detects 302 redirects to
  vercel.com/sso-api indicating deployment protection issues
- **Secret drift detection**: Identifies 401 responses indicating CRON_SECRET
  mismatch between GitHub Actions and Vercel environment
- **Comprehensive error reporting**: Provides detailed error messages explaining
  the specific HTTP status code received and its meaning

### Improved Error Reporting for Secret Drift Scenarios

The workflow now provides enhanced diagnostic information:

- **Structured error messages**: Clear indication of whether the issue is Vercel
  SSO protection (302) or CRON_SECRET mismatch (401)
- **Response body capture**: Saves and displays the full response body for
  debugging
- **Step-level failure**: Each drain step fails immediately on non-200
  responses, preventing false positives
- **Health endpoint validation**: The queue health check also validates HTTP
  status codes and reports stale scheduler conditions (503)

### Enhanced Queue Health Monitoring

The health check step provides additional operational insights:

- **Stale scheduler detection**: Reports when the scheduler hasn't run recently
  (503 status)
- **Workback pressure**: Alerts when runnable work exceeds acceptable age
  thresholds
- **Fail-fast behavior**: Stops the workflow immediately on any non-200 response
- **Diagnostic output**: Captures and displays the full health report for
  analysis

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

The following diagram shows module-level dependencies between the drain runtime,
endpoints, queue modules, workers, health monitoring components, and the new
application-triggered queue management system with deadline awareness.

```mermaid
graph LR
DRAIN["queue-drain.ts"] --> AI_ROUTE["/api/ai/drain/route.ts"]
DRAIN --> RENDER_ROUTE["/api/render/drain/route.ts"]
TRIGGER["queue-trigger.ts"] --> AI_ROUTE
TRIGGER --> RENDER_ROUTE
TRIGGER --> AI_BOOKS_ROUTE["/api/ai/books/route.ts"]
TRIGGER --> SUBMIT_ROUTE["/api/submissions/[id]/submit/route.ts"]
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

- [queue-drain.ts:1-125](file://src/lib/queue-drain.ts#L1-L125)
- [queue-trigger.ts:1-100](file://src/lib/queue-trigger.ts#L1-L100)
- [queue-health.ts:1-383](file://src/lib/queue-health.ts#L1-L383)
- [route.ts (AI drain):1-44](file://src/app/api/ai/drain/route.ts#L1-L44)
- [route.ts (Render drain):1-35](file://src/app/api/render/drain/route.ts#L1-L35)
- [route.ts (AI books):1-174](file://src/app/api/ai/books/route.ts#L1-L174)
- [route.ts (Submission submit):1-19](file://src/app/api/submissions/[id]/submit/route.ts#L1-L19)
- [route.ts (Queue health):1-24](file://src/app/api/queue/health/route.ts#L1-L24)
- [QueueMonitor.tsx:1-675](file://src/components/admin/QueueMonitor.tsx#L1-L675)
- [env-validation.ts:1-183](file://src/lib/env-validation.ts#L1-L183)

**Section sources**

- [queue-drain.ts:1-125](file://src/lib/queue-drain.ts#L1-L125)
- [queue-trigger.ts:1-100](file://src/lib/queue-trigger.ts#L1-L100)
- [queue-health.ts:1-383](file://src/lib/queue-health.ts#L1-L383)
- [route.ts (AI drain):1-44](file://src/app/api/ai/drain/route.ts#L1-L44)
- [route.ts (Render drain):1-35](file://src/app/api/render/drain/route.ts#L1-L35)
- [route.ts (AI books):1-174](file://src/app/api/ai/books/route.ts#L1-L174)
- [route.ts (Submission submit):1-19](file://src/app/api/submissions/[id]/submit/route.ts#L1-L19)
- [route.ts (Queue health):1-24](file://src/app/api/queue/health/route.ts#L1-L24)
- [QueueMonitor.tsx:1-675](file://src/components/admin/QueueMonitor.tsx#L1-L675)
- [env-validation.ts:1-183](file://src/lib/env-validation.ts#L1-L183)

## Performance Considerations

- Wall-clock budget: The drain loop stops when the budget is reached, preventing
  serverless timeouts. Configure `DRAIN_BUDGET_MS` within allowed bounds.
- Lease durations:
  - Render jobs: shorter lease suitable for I/O-bound rendering.
  - AI book jobs: longer lease for LLM calls.
- Heartbeat intervals:
  - Render: frequent heartbeats to keep short leases alive.
  - AI: less frequent heartbeats aligned with slower stages.
- Retry backoff: Both queues implement exponential-like delays to reduce
  contention and handle transient failures.
- Concurrency:
  - AI queue enforces a maximum number of active jobs per user.
  - GitHub Actions uses a concurrency group to serialize drain runs.
- **Updated** Application-triggered performance:
  - Asynchronous dispatch using `after()` API prevents response blocking
  - Origin validation adds minimal overhead
  - Continuation chains use intelligent 15-second delays
  - Empty queue detection stops unnecessary processing
  - Deadline-aware dispatch prevents wasteful operations when insufficient time
    remains
  - Bounded dispatch acknowledgement (5 seconds) prevents hanging callbacks
  - **Hardened**: Single clock reading capture eliminates race conditions in
    timing-sensitive operations
- Health monitoring overhead:
  - Drain run recording is non-blocking and best-effort
  - Health queries use efficient database aggregations
  - Admin dashboard refreshes at controlled intervals (30 seconds)
  - Retention policies prevent unbounded database growth
- **Updated** CI/CD workflow performance:
  - Explicit HTTP status validation adds minimal overhead
  - Response body capture is buffered to temporary files
  - Fail-fast behavior prevents unnecessary downstream processing
- **Updated** Budget calculation improvements:
  - Consistent `DRAIN_COMPLETION_RESERVE_MS` (25 seconds) ensures adequate time
    for completion tasks
  - `drainBudgetMs()` now respects `maxDurationMs` parameter for accurate budget
    calculation
  - Environment variable validation with bounds checking prevents
    misconfiguration

## Troubleshooting Guide

Common issues and resolutions:

- Unauthorized drain requests: Ensure `CRON_SECRET` is set in the serverless
  environment and matches the value used by the scheduler.
- No jobs processed: Verify that due jobs exist and are not blocked by retry
  backoff or lease constraints.
- Frequent yields: Reduce workload or increase `DRAIN_BUDGET_MS` within platform
  limits.
- Lease lost mid-processing: Expected behavior; ensure processors persist stage
  outputs so resumed runs continue correctly.
- Terminal failures: Some errors should mark jobs FAILED without retries. Review
  error classification in queue processors.
- Worker shutdown: Workers exit gracefully; unfinished work is reclaimed when
  leases expire.
- Health monitoring issues:
  - Check if `CRON_SECRET` is configured for health endpoint access
  - Verify drain runs are being recorded in the database
  - Review health thresholds (`QUEUE_STALE_DRAIN_MS`, `QUEUE_BACKLOG_ALERT_MS`)
  - Monitor structured logs for `queue-drain-finished` and
    `queue-drain-record-failed` events

**Updated** Application-triggered troubleshooting:

- **Invalid app URL**: Check `NEXTAUTH_URL` environment variable configuration
- **Missing cron secret**: Ensure `CRON_SECRET` is set in serverless environment
- **Origin validation failures**: Verify `NEXTAUTH_URL` uses HTTPS or localhost
  with HTTP
- **Continuation chain issues**: Monitor for `queue-wake-skipped` and
  `queue-wake-failed` log events
- **Empty queue optimization**: Confirm continuation chains stop when queues
  become empty
- **Insufficient dispatch budget**: Check for `insufficient-dispatch-budget` log
  events indicating deadline violations
- **Bounded dispatch timeout**: Monitor for `queue-wake-failed` events with
  timeout messages indicating 5-second dispatch acknowledgement exceeded
- **Timing-related issues**: The hardened timing logic now captures a single
  clock reading to prevent race conditions. If you experience timing
  inconsistencies, verify that the `startedAt` parameter is properly passed
  through continuation chains.

**Updated** CI/CD workflow troubleshooting:

- **HTTP 302 errors**: Indicates Vercel Deployment Protection is redirecting to
  SSO authentication. Check deployment protection settings and ensure the
  production URL is accessible without SSO prompts.
- **HTTP 401 errors**: Indicates CRON_SECRET mismatch between GitHub Actions
  secrets and Vercel environment variables. Verify both values match exactly.
- **HTTP 503 errors**: Indicates stale scheduler or workback pressure. Check if
  the GitHub Actions workflow is running regularly and review queue health
  metrics.
- **Silent failures**: The enhanced workflow now fails loudly on any non-200
  response, preventing false positives where drains appear to succeed but don't
  actually process jobs.
- **Environment validation**: Use `validateRuntimeEnv()` to detect configuration
  issues at process startup, including missing CRON_SECRET which would cause all
  drain endpoints to return 401.

Operational checks:

- Confirm GitHub Actions secrets `PROD_URL` and `CRON_SECRET` are configured.
- Monitor drain summaries returned by endpoints for claimed, finished, and
  yielded counts.
- Inspect job logs for events like stage transitions, lease loss, and failures.
- Use `/api/queue/health` endpoint for automated health checking.
- Review admin dashboard for visual queue status and failed job details.
- Check drain run history for throughput patterns and error trends.
- **Updated** Monitor application logs for `queue-wake-*` events to verify
  application-triggered processing is working correctly.
- **Updated** Verify both application triggers and scheduled triggers are
  functioning as part of the dual-trigger architecture.
- **Updated** Check for `insufficient-dispatch-budget` events indicating
  deadline-related issues in continuation chains.
- **Updated** Verify timing consistency by checking that single clock readings
  are being used consistently across the queue dispatch system.

**Section sources**

- [queue-drain.ts:37-43](file://src/lib/queue-drain.ts#L37-L43)
- [queue-drain.ts:57-124](file://src/lib/queue-drain.ts#L57-L124)
- [queue-trigger.ts:24-100](file://src/lib/queue-trigger.ts#L24-L100)
- [queue-health.ts:80-101](file://src/lib/queue-health.ts#L80-L101)
- [queue-health.ts:334-382](file://src/lib/queue-health.ts#L334-L382)
- [route.ts (Queue health):11-23](file://src/app/api/queue/health/route.ts#L11-L23)
- [drain.yml:27-79](file://.github/workflows/drain.yml#L27-L79)
- [env-validation.ts:89-95](file://src/lib/env-validation.ts#L89-L95)

## Conclusion

The Serverless Queue Drain System enables reliable background processing on
serverless platforms by combining short-lived, budgeted HTTP endpoints with
robust database-backed leases, heartbeats, and persistent stage outputs. The
system has evolved to use a dual-trigger architecture where
application-triggered drains provide immediate response to job enqueues, while
GitHub Actions serves as a resilient backup scheduler. The enhanced
`queue-trigger.ts` module introduces `drainDispatchDeadline()` for consistent
deadline calculation, `wakeQueue()` with deadline awareness and budget
validation for immediate background dispatch, and `continueQueue()` with
deadline propagation for self-sustaining queue processing chains.

**Updated** The system now features hardened timing logic that captures a single
clock reading at the start of the wake function rather than calling `Date.now()`
multiple times, preventing race conditions where time could advance between
deadline calculation and guard check. This ensures consistent timing behavior
across the queue dispatch system. The refactored `drainBudgetMs()` function now
accepts `maxDurationMs` parameter for accurate budget calculation, and the
`DRAIN_COMPLETION_RESERVE_MS` constant ensures consistent timing calculations
across the system. Both AI and render drain route handlers now propagate
dispatch deadlines through continuation chains, ensuring consistent timing
throughout the processing pipeline.

The enhanced system includes comprehensive health monitoring, queue health
validation, real-time visibility into drain status, failed jobs, and backlog
conditions through dedicated queue monitoring endpoints, plus significantly
improved CI/CD workflows with explicit HTTP status code validation and enhanced
error reporting for Vercel SSO protection and secret drift scenarios. It
supports both serverless-driven drains and long-lived workers, ensuring
consistent behavior across deployment targets. Proper configuration of secrets,
budgets, and environment variables is essential for stable operation. The
integrated health monitoring system provides operational insights through
structured logging, database-backed history, and administrative dashboards,
helping maintain healthy throughput and quick recovery from interruptions. The
enhanced CI/CD workflows now fail fast and provide detailed diagnostic
information, preventing silent failures and enabling rapid resolution of
deployment protection and credential drift issues. The dual-trigger architecture
with deadline awareness and hardened timing logic ensures high availability and
responsiveness while maintaining operational simplicity and reliability.
