# AI Book Generation System

<cite>
**Referenced Files in This Document**
- [README.md](file://README.md)
- [package.json](file://package.json)
- [schema.prisma](file://prisma/schema.prisma)
- [ai-book-worker.ts](file://src/workers/ai-book-worker.ts)
- [render-worker.ts](file://src/workers/render-worker.ts)
- [books route.ts](file://src/app/api/ai/books/route.ts)
- [book status route.ts](file://src/app/api/ai/books/[id]/route.ts)
- [cancel route.ts](file://src/app/api/ai/books/[id]/cancel/route.ts)
- [chat route.ts](file://src/app/api/ai/chat/route.ts)
- [ai-book-job.ts](file://src/lib/ai/ai-book-job.ts)
- [job-status.ts](file://src/lib/ai/job-status.ts)
- [pipeline.ts](file://src/lib/ai/pipeline.ts)
- [content-plan.ts](file://src/lib/ai/content-plan.ts)
- [composer.ts](file://src/lib/ai/composer.ts)
- [qa.ts](file://src/lib/ai/qa.ts)
- [book-contract.ts](file://src/lib/ai/book-contract.ts)
- [book-prompts.ts](file://src/lib/ai/book-prompts.ts)
- [template-readiness.ts](file://src/lib/ai/template-readiness.ts)
- [flow.ts](file://src/lib/ai/flow.ts)
- [text-layout.ts](file://src/lib/pdf/text-layout.ts)
- [render-job.ts](file://src/lib/pdf/render-job.ts)
- [covers.ts](file://src/lib/ai/covers.ts)
- [s3.ts](file://src/lib/s3.ts)
- [client.ts](file://src/lib/ai/client.ts)
- [ai-create page.tsx](file://src/app/(protected)/create/ai/page.tsx)
- [AiBookJobs.tsx](file://src/components/dashboard/AiBookJobs.tsx)
- [drain.yml](file://.github/workflows/drain.yml)
- [ai-book-pipeline.test.ts](file://tests/integration/ai-book-pipeline.test.ts)
- [ai-chat-route.test.ts](file://tests/unit/ai-chat-route.test.ts)
- [flow.test.ts](file://tests/unit/flow.test.ts)
- [ai-covers.test.ts](file://tests/unit/ai-covers.test.ts)
</cite>

## Update Summary
**Changes Made**
- Updated AI book creation interface with normalized JSX formatting for premium cover image labels and textareas
- Improved consistency in the AI book creation UI following project formatting standards
- Enhanced proper indentation and line breaks for better readability in premium cover sections
- Maintained existing functionality while improving code structure and visual presentation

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
This document explains the AI book generation system that powers autonomous creation of small printed booklets. The system accepts a user concept, selects or validates a template, generates structured content via an LLM, composes a submission instance, renders it to dual artifacts (print sheets and reading-order PDFs), and runs automated quality checks before approving the result. It is built on Next.js with Prisma for persistence, OpenAI for text generation and moderation, and background workers for long-running jobs.

The repository also includes a visual editor, order management, pricing configuration, asset storage, and admin features, but this document focuses specifically on the AI book pipeline and its supporting components.

**Section sources**
- [README.md:1-37](file://README.md#L1-L37)

## Project Structure
At a high level, the AI book feature spans API routes, worker processes, domain libraries, database models, and an enhanced UI:

- API layer exposes endpoints to start, poll, and cancel AI book jobs.
- Worker processes claim and execute jobs from the database.
- Domain libraries implement job leasing, pipeline orchestration, content planning, composition, and QA.
- Database schema defines users, submissions, templates, orders, render jobs, and AI book jobs.
- Enhanced UI provides real-time status tracking with worker state awareness and cancellation controls.

```mermaid
graph TB
Client["Client App"] --> BooksAPI["POST /api/ai/books"]
Client --> StatusAPI["GET /api/ai/books/:id"]
Client --> CancelAPI["POST /api/ai/books/:id/cancel"]
Client --> ChatAPI["POST /api/ai/chat"]
BooksAPI --> JobLib["ai-book-job.ts"]
JobLib --> DB[("PostgreSQL")]
Worker["ai-book-worker.ts"] --> Pipeline["pipeline.ts"]
Pipeline --> JobLib
Pipeline --> Composer["composer.ts"]
Pipeline --> ContentPlan["content-plan.ts"]
Pipeline --> Flow["flow.ts"]
Pipeline --> QA["qa.ts"]
Pipeline --> Covers["covers.ts"]
Pipeline --> RenderJob["Render queue (external)"]
RenderJob --> DB
UI["AI Create UI"] --> StatusAPI
UI --> CancelAPI
UI --> WorkerStatus["Worker State Detection"]
Dashboard["Dashboard UI"] --> StatusAPI
Dashboard --> CancelAPI
ChatAPI --> ClientLib["OpenAI Client"]
```

**Diagram sources**
- [books route.ts:1-53](file://src/app/api/ai/books/route.ts#L1-L53)
- [book status route.ts:1-36](file://src/app/api/ai/books/[id]/route.ts#L1-L36)
- [cancel route.ts:1-42](file://src/app/api/ai/books/[id]/cancel/route.ts#L1-L42)
- [chat route.ts:1-142](file://src/app/api/ai/chat/route.ts#L1-L142)
- [ai-book-job.ts:1-535](file://src/lib/ai/ai-book-job.ts#L1-L535)
- [pipeline.ts:1-1056](file://src/lib/ai/pipeline.ts#L1-L1056)
- [flow.ts:1-757](file://src/lib/ai/flow.ts#L1-L757)
- [ai-create page.tsx:1-713](file://src/app/(protected)/create/ai/page.tsx#L1-L713)
- [AiBookJobs.tsx:1-243](file://src/components/dashboard/AiBookJobs.tsx#L1-L243)

**Section sources**
- [package.json:1-63](file://package.json#L1-L63)
- [schema.prisma:1-275](file://prisma/schema.prisma#L1-L275)

## Core Components
- Autonomous job lifecycle: enqueueing, claiming with leases, heartbeat, stage advancement, completion, failure, and cancellation with retry backoff.
- Multi-stage pipeline: CONCEPT, CONTENT, COMPOSE, RENDER, QA.
- Template-aware content generation: resolves approved templates, extracts editable text slots, validates LLM output, and builds per-page overrides.
- Automated QA: structural checks, text fit estimation, image DPI validation, and content moderation.
- Background workers: separate processes for AI book processing and PDF rendering.
- **Enhanced UI**: Real-time status tracking with worker state detection and stale worker warnings.
- **New**: Owner-scoped job cancellation with two-step confirmation workflow.
- **New**: Dual-artifact rendering supporting both print sheets (pdfS3Key) and reading-order PDFs (readingPdfS3Key).
- **New**: Contract validation ensuring text-only generation with character support validation.
- **New**: Prompt management system with versioned prompts and repair-focused content generation.
- **New**: Template readiness checking for AI-ready template validation.
- **New**: Separate failure and repair budgets with independent budget tracking.
- **New**: Resumable per-stage output processing with stageOutput persistence.
- **New**: Comprehensive premium cover image generation system with AI-powered cover art creation for both front and back covers.
- **Updated**: Enhanced page-fit convergence logic with deterministic text condensation and improved flow repair targeting.
- **Updated**: New structured section handling with improved list-like content processing and condenseSectionToFrame algorithm using sentence-granularity height-guided processing.
- **Updated**: Comprehensive telemetry logging for repair loop behavior and convergence tracking.
- **Updated**: Performance-optimized text condensing using a kerning-aware measured full-join rejection instead of remeasuring every candidate pair.
- **Updated**: Hardened PNG dimension parsing with complete chunk structure validation.
- **Updated**: AI request compatibility improvements with removal of hardcoded reasoning_effort parameter to ensure OpenAI endpoint compatibility.
- **Updated**: Enhanced AI book creation interface with normalized JSX formatting for premium cover image labels and textareas, improving consistency and readability.

Key responsibilities by file:
- ai-book-job.ts: job model helpers, enhanced lease fencing with Prisma transactions, retries, progress persistence, separate failure/repair budgets, and cancellation logic.
- job-status.ts: phase derivation with cancellation detection using AI_BOOK_CANCELLED_PREFIX.
- pipeline.ts: orchestrates stages, integrates with LLMs, submission store, and render queue with improved error handling and dual-artifact support.
- content-plan.ts: Zod schema and parser for LLM-generated content plans.
- composer.ts: server-side validation and mapping of content plans into page-scoped overrides with defensive programming.
- qa.ts: automated checklist including moderation and layout heuristics with improved false positive filtering.
- book-contract.ts: shared "what counts as a finished book" contract with text-only generation validation.
- book-prompts.ts: prompt builders for autonomous book generation with versioned prompts and repair functionality.
- template-readiness.ts: single definition of AI-ready template validation.
- flow.ts: deterministic page-fill pagination with enhanced convergence logic, text condensation capabilities, and listLike detection using a measured full-join rejection for performance optimization.
- text-layout.ts: shared text measurement engine (measureTextBlock, textFitsBox, wrapTextLines, maxCharsForBox); the former unkerned measureTextAdvanceLowerBound was removed because negative kerning can make it exceed the real rendered advance.
- render-job.ts: dual-artifact rendering with complete artifact set validation.
- covers.ts: premium cover image generation system with AI-powered cover art creation, S3 storage integration, intelligent fallback mechanisms, and hardened PNG dimension parsing.
- client.ts: OpenAI client configuration and model selection.
- ai-book-worker.ts: polling loop for AI book jobs.
- render-worker.ts: polling loop for render jobs.
- books route.ts: authenticated endpoint to start a job with rate limiting.
- book status route.ts: authenticated endpoint to poll job status.
- cancel route.ts: authenticated endpoint to cancel active jobs with owner scoping.
- chat route.ts: authenticated endpoint for streaming chat with AI request compatibility improvements.
- ai-create page.tsx: enhanced UI with worker status tracking, stale worker detection, and normalized JSX formatting for premium cover sections.
- AiBookJobs.tsx: dashboard component with two-step cancellation confirmation.

**Section sources**
- [ai-book-job.ts:1-535](file://src/lib/ai/ai-book-job.ts#L1-L535)
- [job-status.ts:1-170](file://src/lib/ai/job-status.ts#L1-L170)
- [pipeline.ts:1-1056](file://src/lib/ai/pipeline.ts#L1-L1056)
- [content-plan.ts:1-30](file://src/lib/ai/content-plan.ts#L1-L30)
- [composer.ts:1-68](file://src/lib/ai/composer.ts#L1-L68)
- [qa.ts:1-589](file://src/lib/ai/qa.ts#L1-L589)
- [book-contract.ts:1-164](file://src/lib/ai/book-contract.ts#L1-L164)
- [book-prompts.ts:1-188](file://src/lib/ai/book-prompts.ts#L1-L188)
- [template-readiness.ts:1-58](file://src/lib/ai/template-readiness.ts#L1-L58)
- [flow.ts:1-757](file://src/lib/ai/flow.ts#L1-L757)
- [text-layout.ts:1-164](file://src/lib/pdf/text-layout.ts#L1-L164)
- [render-job.ts:1-141](file://src/lib/pdf/render-job.ts#L1-L141)
- [covers.ts:1-238](file://src/lib/ai/covers.ts#L1-L238)
- [client.ts:1-26](file://src/lib/ai/client.ts#L1-L26)
- [ai-book-worker.ts:1-34](file://src/workers/ai-book-worker.ts#L1-L34)
- [render-worker.ts:1-33](file://src/workers/render-worker.ts#L1-L33)
- [books route.ts:1-53](file://src/app/api/ai/books/route.ts#L1-L53)
- [book status route.ts:1-36](file://src/app/api/ai/books/[id]/route.ts#L1-L36)
- [cancel route.ts:1-42](file://src/app/api/ai/books/[id]/cancel/route.ts#L1-L42)
- [chat route.ts:1-142](file://src/app/api/ai/chat/route.ts#L1-L142)
- [ai-create page.tsx:1-713](file://src/app/(protected)/create/ai/page.tsx#L1-L713)
- [AiBookJobs.tsx:1-243](file://src/components/dashboard/AiBookJobs.tsx#L1-L243)

## Architecture Overview
The AI book system follows a durable queue pattern backed by PostgreSQL. Clients submit concepts; the API enqueues a job and returns a job ID. Workers poll for work, claim it with a time-bound lease, and advance through stages. Each stage persists partial results so retries resume safely. Rendering is delegated to a separate render queue that produces dual artifacts (print sheets and reading-order PDFs). The enhanced UI provides real-time feedback about job status and worker availability, plus cancellation capabilities.

```mermaid
sequenceDiagram
participant Client as "Client"
participant UI as "AI Create UI"
participant Dashboard as "Dashboard UI"
participant API as "Books API"
participant CancelAPI as "Cancel API"
participant ChatAPI as "Chat API"
participant DB as "PostgreSQL"
participant Worker as "AI Book Worker"
participant Pipeline as "Pipeline"
participant Covers as "Cover Generator"
participant S3 as "S3 Storage"
participant Flow as "Flow Pagination"
participant Render as "Render Queue"
participant OpenAI as "OpenAI Client"
Client->>UI : Submit concept + optional cover prompts
UI->>API : POST /api/ai/books {concept, templateId?, covers.front?, covers.back?}
API->>DB : Create AiBookJob (QUEUED) with cover prompts
API-->>UI : 202 {jobId}
UI->>API : Poll GET /api/ai/books/ : id
API-->>UI : {status, stage, submissionId}
Note over UI : Detect QUEUED vs PROCESSING states
UI->>UI : Stale worker detection (>45s in QUEUED)
Dashboard->>CancelAPI : POST /api/ai/books/ : id/cancel
CancelAPI->>DB : Atomic cancellation with lease fencing
DB-->>CancelAPI : Cancellation outcome
CancelAPI-->>Dashboard : {cancelled : true, status : "FAILED"}
Client->>ChatAPI : POST /api/ai/chat {messages, context}
ChatAPI->>OpenAI : Create streaming chat completion
OpenAI-->>ChatAPI : Stream tokens without reasoning_effort
ChatAPI-->>Client : SSE stream with tokens
Worker->>DB : Claim next eligible job (lease)
Worker->>Pipeline : processAiBookJob(job)
Pipeline->>Pipeline : CONCEPT -> CONTENT -> COMPOSE
Pipeline->>Covers : prepareCoverAssets(job, state, options)
Covers->>S3 : Upload generated cover images
S3-->>Covers : S3 keys and metadata
Covers-->>Pipeline : CoverArtState with asset IDs
Pipeline->>Flow : paginatePlan with convergence logic
Flow-->>Pipeline : Paginated content with issues
Pipeline->>Render : Enqueue render job (dual artifacts)
Render-->>Pipeline : Poll until COMPLETED or FAILED
Pipeline->>Pipeline : QA with improved moderation
alt QA passed
Pipeline->>DB : Mark AiBookJob COMPLETED, approve Submission
else QA failed
Pipeline->>DB : Retry from CONTENT or mark FAILED
end
```

**Diagram sources**
- [books route.ts:1-53](file://src/app/api/ai/books/route.ts#L1-L53)
- [book status route.ts:1-36](file://src/app/api/ai/books/[id]/route.ts#L1-L36)
- [cancel route.ts:1-42](file://src/app/api/ai/books/[id]/cancel/route.ts#L1-L42)
- [chat route.ts:1-142](file://src/app/api/ai/chat/route.ts#L1-L142)
- [ai-book-job.ts:1-535](file://src/lib/ai/ai-book-job.ts#L1-L535)
- [pipeline.ts:1-1056](file://src/lib/ai/pipeline.ts#L1-L1056)
- [covers.ts:1-238](file://src/lib/ai/covers.ts#L1-L238)
- [flow.ts:1-757](file://src/lib/ai/flow.ts#L1-L757)
- [ai-create page.tsx:61-105](file://src/app/(protected)/create/ai/page.tsx#L61-L105)
- [AiBookJobs.tsx:75-93](file://src/components/dashboard/AiBookJobs.tsx#L75-L93)

## Detailed Component Analysis

### AI Request Compatibility Improvements
**Updated** The AI chat endpoint and pipeline have been updated to ensure OpenAI endpoint compatibility by removing hardcoded reasoning_effort parameters:
- Chat route now uses provider defaults instead of forcing reasoning_effort parameter
- Pipeline's chatJson function removed reasoning_effort to prevent endpoint rejections
- Enhanced error handling for streaming responses with proper JSON formatting
- Comprehensive test coverage ensures compatibility across different OpenAI models (gpt-6-sol, gpt-4o)
- Provider rejection simulation in tests validates that unsupported parameters are properly rejected

```mermaid
flowchart TD
Start(["AI Request"]) --> CheckParams{"Check for reasoning_effort"}
CheckParams --> |Present| RemoveParam["Remove reasoning_effort parameter"]
CheckParams --> |Not Present| UseDefaults["Use provider defaults"]
RemoveParam --> SetMaxTokens["Set max_completion_tokens only"]
UseDefaults --> SetMaxTokens
SetMaxTokens --> CallAPI["Call OpenAI API"]
CallAPI --> StreamResponse["Stream response tokens"]
StreamResponse --> FormatJSON["Format as JSON events"]
FormatJSON --> SendSSE["Send Server-Sent Events"]
```

**Updated** Removed hardcoded reasoning_effort parameter from chat route and pipeline to ensure OpenAI endpoint compatibility

**Diagram sources**
- [chat route.ts:85-97](file://src/app/api/ai/chat/route.ts#L85-L97)
- [pipeline.ts:138-151](file://src/lib/ai/pipeline.ts#L138-L151)

**Section sources**
- [chat route.ts:1-142](file://src/app/api/ai/chat/route.ts#L1-L142)
- [pipeline.ts:138-151](file://src/lib/ai/pipeline.ts#L138-L151)

### Premium Cover Image Generation System
**New** Comprehensive premium cover image generation system with sophisticated AI-powered cover art creation:
- Two cover slots supported: front and back covers with independent generation
- AI-powered cover art generation using OpenAI's image generation API
- Intelligent prompt building that converts user descriptions into optimized cover prompts
- **Updated**: Hardened PNG dimension parsing with complete chunk structure validation (single IHDR, non-empty IDAT, terminating IEND)
- S3 storage integration with idempotent uploads and conflict resolution
- Robust error handling with retryable vs non-retryable error classification
- Intelligent fallback mechanisms when cover generation fails
- Rate limiting integration with 10-second delays between AI book jobs
- Premium user identification through aiCoverPremium boolean field on User model
- Durable state persistence allowing resumption after interruptions

```mermaid
flowchart TD
Start(["Cover Generation Request"]) --> CheckExisting{"Check for existing cover<br/>in S3"}
CheckExisting --> |Found| Reuse["Reuse existing cover<br/>from S3"]
CheckExisting --> |Not Found| Moderate["Moderate cover description"]
Moderate --> ModerationCheck{"Moderation result"}
ModerationCheck --> |Flagged| Skip["Skip cover generation<br/>(generation-unavailable)"]
ModerationCheck --> |Unavailable| RetryableError["Throw retryable error"]
ModerationCheck --> |Clear| Generate["Generate cover via OpenAI API"]
Generate --> ApiError{"API error?"}
ApiError --> |Retryable| ThrowError["Throw CoverImageError<br/>(retryable)"]
ApiError --> |Non-retryable| ThrowError2["Throw CoverImageError<br/>(non-retryable)"]
ApiError --> |Success| Validate["Validate response<br/>and parse dimensions"]
Validate --> ParsePng["Parse PNG dimensions<br/>(hardened validation)"]
ParsePng --> Upload["Upload to S3 with idempotent key"]
Upload --> Success["Return GeneratedCoverImage"]
Reuse --> Success
Skip --> PersistSkip["Persist skip reason"]
```

**Updated** Enhanced PNG dimension parsing with complete chunk structure validation for robust error handling

**Diagram sources**
- [covers.ts:139-175](file://src/lib/ai/covers.ts#L139-L175)
- [covers.ts:186-213](file://src/lib/ai/covers.ts#L186-L213)

**Section sources**
- [covers.ts:1-238](file://src/lib/ai/covers.ts#L1-L238)

### Enhanced Page-Fit Convergence Logic with a Measured Full-Join Rejection
**Updated** The flow pagination system now includes enhanced convergence logic:
- Deterministic last-resort condensation removes shortest sentences that clear excess while preserving reading order.
- **Updated**: Rejects impossible lossless joins with one kerning-aware measured full-join layout instead of remeasuring every candidate pair, reducing processing time from exceeding timeouts to a few full-block measurements.
- Improved repair target calculation measures raw sections independently to guide balanced repairs.
- Text condensation at sentence boundaries ensures the repair loop converges instead of exhausting repair budgets.
- Word-boundary fallback when whole sentences undershoot minimum character requirements.
- Enhanced flow repair targets provide precise min/max character ranges for each section.
- **Updated**: condenseSectionToFrame algorithm now uses sentence-granularity height-guided processing.
- **Updated**: The new approach measures actual rendered height against target frame capacity and intelligently removes shortest sufficient sentences while preserving list formatting through fallback mechanisms.

```mermaid
flowchart TD
Start(["Page Fit Check"]) --> Measure["Measure raw sections independently"]
Measure --> Analyze{"Analyze overflow/underfull"}
Analyze --> |Overflow| Condense["Condense overlong sections<br/>at sentence boundaries"]
Analyze --> |Underfull| Expand["Expand short sections<br/>toward capacity"]
Analyze --> |Balanced| Accept["Accept current layout"]
Condense --> ListDetection{"List-like content?"}
ListDetection --> |Yes| FullJoin["Reject impossible joins with one<br/>measured full-join layout"]
ListDetection --> |No| SentenceCheck{"Whole sentences fit?"}
SentenceCheck --> |Yes| KeepSentences["Keep complete sentences"]
SentenceCheck --> |No| WordFallback["Fall back to word-boundary cut"]
FullJoin --> Validate["Validate within fill window"]
KeepSentences --> Validate
WordFallback --> Validate
Expand --> TargetCalc["Calculate target min/max chars"]
TargetCalc --> Validate
Validate --> Result["Return repair targets"]
```

**Updated** The unkerned glyph-advance lower bound is deliberately not used to reject candidates: the design renderer applies negative kerning, so an unkerned advance sum can exceed the real rendered advance and a bound-only rejection would skip joins that actually fit. One kerning-aware measured full-join layout performs the rejection instead.

**Diagram sources**
- [flow.ts:378-499](file://src/lib/ai/flow.ts#L378-L499)
- [flow.ts:243-295](file://src/lib/ai/flow.ts#L243-L295)
- [flow.ts:326-360](file://src/lib/ai/flow.ts#L326-L360)

**Section sources**
- [flow.ts:1-757](file://src/lib/ai/flow.ts#L1-L757)

### Enhanced condenseSectionToFrame Algorithm with a Measured Full-Join Rejection
**Updated** The `condenseSectionToFrame` algorithm now handles structurally complex content:
- Handles discrete-unit content (one vocabulary item or step per line) where each paragraph costs lineStep + paragraphGap.
- Removes shortest whole paragraphs that clear excess, mirroring sentence-level condenser behavior.
- Restores pre-removal state and shaves paragraph gaps instead of words when removal undershoots.
- Uses binary search for frame-finding and preserves all words while removing paragraph gaps.
- **Updated**: Now includes a sentence-granularity pass over the full text driven by measured height rather than characters, which prevents narrative prose from being improperly condensed.
- **Updated**: Rejects impossible joins with one kerning-aware measured full-join layout instead of remeasuring every candidate pair, reducing processing time from exceeding timeouts to a few full-block measurements.
- Returns closest fitting text when joins cannot reach the window, letting paginator report gaps for expansion.

```mermaid
flowchart TD
Input["Text + slot"] --> Normalize["Normalize and measure"]
Normalize --> Check{"Fits frame?"}
Check --> |Yes| ReturnOriginal["Return original text"]
Check --> |No| RemoveParagraphs["Remove shortest paragraphs<br/>that clear excess"]
RemoveParagraphs --> JoinPass["Join adjacent paragraphs<br/>to shave gaps"]
JoinPass --> WindowCheck{"In fill window?"}
WindowCheck --> |Yes| ReturnMerged["Return merged text"]
WindowCheck --> |No| SentencePass["Sentence-granularity height-guided processing"]
SentencePass --> SentenceWindowCheck{"Within fill window?"}
SentenceWindowCheck --> |Yes| ReturnSentence["Return sentence-condensed text"]
SentenceWindowCheck --> |No| TrimFrame["Trim to frame boundary"]
TrimFrame --> ReturnTrimmed["Return trimmed text"]
```

**Updated** Sentence-granularity height-guided processing resolves pagination issues for narrative prose while preserving list formatting; impossible joins are rejected by one kerning-aware measured full-join layout

**Diagram sources**
- [flow.ts:378-499](file://src/lib/ai/flow.ts#L378-L499)

**Section sources**
- [flow.ts:378-499](file://src/lib/ai/flow.ts#L378-L499)

### Enhanced Flow Measurement with listLike Detection and a Measured Full-Join Rejection
**Updated** Flow measurement now includes sophisticated list-like detection:
- Detects sections with many short one-line paragraphs (vocabulary lists, steps, items).
- Calculates listLike flag when paragraphs.length >= 3 && singleLine * 2 >= paragraphs.length.
- Provides specialized guidance for rewriting list items as flowing prose instead of adding/removing lines.
- Enhanced repair targets include listLike property for targeted repair instructions.
- Improves repair loop convergence by preventing oscillating expand/condense cycles.
- **Updated**: Uses one kerning-aware measured full-join layout for list-like content to avoid cubic candidate remeasurement overhead; the unkerned advance lower bound is not consulted because negative kerning can make it exceed the real rendered advance.

```mermaid
flowchart TD
Input["Raw section text"] --> Split["Split into paragraphs"]
Split --> CountLines["Count single-line paragraphs"]
CountLines --> Check{"paragraphs.length >= 3<br/>&& singleLine * 2 >= paragraphs.length?"}
Check --> |Yes| SetListLike["Set listLike = true<br/>and measure one full-join layout"]
Check --> |No| NormalTargets["Normal repair targets"]
SetListLike --> Targets["Generate repair targets"]
NormalTargets --> Targets
Targets --> Output["FlowRepairTarget with listLike flag"]
```

**Updated** Enhanced flow measurement with listLike detection and a kerning-aware measured full-join rejection for better repair targeting and performance

**Diagram sources**
- [flow.ts:243-295](file://src/lib/ai/flow.ts#L243-L295)

**Section sources**
- [flow.ts:243-295](file://src/lib/ai/flow.ts#L243-L295)

### Text Measurement Engine: Measured Rejection instead of Advance Lower Bounds
**Updated** The former `measureTextAdvanceLowerBound` helper was removed from the shared text measurement engine:
- It summed per-glyph advance widths without kerning, but the design renderer applies kerning pairs, so under negative kerning the unkerned sum can exceed the real rendered advance.
- Using that bound to reject candidate joins could therefore falsely skip lossless joins that actually fit the frame.
- `condenseSectionToFrame` now performs its impossibility rejection with one kerning-aware full-join layout (the whole source joined into a single paragraph and measured), which is deterministic and adds at most one full-block measurement per rejected section.
- The engine still provides `measureTextBlock`, `textFitsBox`, `wrapTextLines`, and `maxCharsForBox` as the shared measurement surface for QA and PDF rendering.

```mermaid
flowchart TD
Input["Overfull list-like section"] --> Join["Join all paragraphs into one candidate"]
Join --> Layout["Kerning-aware full-block layout"]
Layout --> Fits{"Fits the frame?"}
Fits --> |No| Reject["Reject joining; fall back to removal"]
Fits --> |Yes| Search["Search lossless adjacent joins"]
```

**Updated** Removal rejection is measured, so negative kerning cannot cause a false rejection

**Diagram sources**
- [flow.ts:406-444](file://src/lib/ai/flow.ts#L406-L444)

**Section sources**
- [text-layout.ts:1-137](file://src/lib/pdf/text-layout.ts#L1-L137)
- [flow.ts:378-499](file://src/lib/ai/flow.ts#L378-L499)

### Comprehensive Telemetry Logging for Repair Loop Behavior
**New** Comprehensive telemetry logging provides detailed visibility into repair loop behavior:
- Logs ai-book-flow-repair events with job ID, repair count, and maximum repairs allowed.
- Tracks which pages remain over/under full with detailed flow metrics.
- Records what each raw section is asked to do next (expand, condense, keep).
- Includes current and target character counts, measured heights, and capacity information.
- Lists listLike flags for sections requiring prose conversion.
- Enables diagnosis of stalled repair loops without replaying jobs.

```mermaid
flowchart TD
Validation["Content validation fails"] --> CalculateTargets["Calculate repair targets"]
CalculateTargets --> LogEvent["Log ai-book-flow-repair event"]
LogEvent --> IncludeMetrics["Include flow metrics and section details"]
IncludeMetrics --> ContinueRepair["Continue repair loop"]
ContinueRepair --> MonitorConvergence["Monitor convergence"]
MonitorConvergence --> Success{"Converged?"}
Success --> |Yes| Complete["Complete successfully"]
Success --> |No| Exhausted["Exhaust repair budget"]
```

**New** Added comprehensive telemetry logging for repair loop diagnostics

**Diagram sources**
- [pipeline.ts:578-596](file://src/lib/ai/pipeline.ts#L578-L596)

**Section sources**
- [pipeline.ts:578-596](file://src/lib/ai/pipeline.ts#L578-L596)

### Improved Content Moderation Filtering
**Updated** Content moderation filtering has been improved to reduce false positives:
- Non-graphic violence flags (histories of war, news-style accounts) are now excluded from policy rejections.
- Only graphic violence and other policy categories trigger rejection.
- Bounded chunking prevents excessive API calls while maintaining comprehensive coverage.
- Unavailable moderation services no longer block safe content approval.
- Factual, non-graphic violence content is now correctly classified as acceptable.

```mermaid
flowchart TD
Input["Generated texts"] --> Chunk["Split into bounded chunks"]
Chunk --> Moderate["Call moderation API"]
Moderate --> Analyze{"Analyze categories"}
Analyze --> |violence only| Accept["Accept - non-graphic violence"]
Analyze --> |other categories| Reject["Reject - policy violation"]
Analyze --> |error| Unavailable["Mark as unavailable"]
Accept --> Continue["Continue processing"]
Unavailable --> Continue
Reject --> Flag["Flag for review"]
```

**Updated** Enhanced moderation filtering to reduce false positives for factual content

**Diagram sources**
- [qa.ts:164-211](file://src/lib/ai/qa.ts#L164-L211)

**Section sources**
- [qa.ts:1-589](file://src/lib/ai/qa.ts#L1-L589)

### Refined Prompt System for Server Limit Communication
**Updated** The prompt system now provides better server limit communication:
- Measured raw-section targets take precedence over aggregate estimates.
- Precise character ranges guide the AI toward balanced section lengths.
- Clear distinction between soft limits (estimates) and hard limits (server constraints).
- Improved guidance for expanding short sections and condensing overlong ones.
- Better communication of page-fit requirements and natural line wrapping expectations.
- **Updated**: Upgraded to v9-structured-sections prompt version with enhanced guidance.

```mermaid
flowchart TD
Prompt["Initial prompt"] --> Estimate["Provide aggregate estimate"]
Estimate --> Measurement["Measure actual section capacities"]
Measurement --> Targets["Generate precise repair targets"]
Targets --> Guidance["Provide detailed guidance"]
Guidance --> Repair["AI performs targeted repair"]
Repair --> Validation["Validate against server limits"]
Validation --> |Pass| Accept["Accept revised content"]
Validation --> |Fail| Refine["Refine targets and retry"]
```

**Updated** Enhanced prompt system with measured repair targets, clearer server limit communication, and v9-structured-sections upgrade

**Diagram sources**
- [book-prompts.ts:154-182](file://src/lib/ai/book-prompts.ts#L154-L182)
- [flow.ts:243-295](file://src/lib/ai/flow.ts#L243-L295)

**Section sources**
- [book-prompts.ts:1-191](file://src/lib/ai/book-prompts.ts#L1-L191)
- [flow.ts:243-295](file://src/lib/ai/flow.ts#L243-L295)

### Enhanced Lease Management and Error Handling
The job lifecycle ensures safe concurrent execution across multiple workers with enhanced lease fencing:
- Enqueueing validates AI configuration and active job limits with separate failure and repair budgets.
- Claiming uses a database-level lock and sets a lease expiration with improved transaction support.
- Heartbeats extend the lease while work proceeds.
- Stage advancement merges partial outputs to support resumption with transaction-scoped operations.
- Completion clears lease state and can perform side effects atomically within fenced transactions.
- Failure schedules retries with exponential backoff or marks terminal failures.
- **Updated**: `AiBookTerminalError` class for non-retryable failures and `LeaseLostError` for lease conflicts.
- **New**: Separate failure budget (maxAttempts) and repair budget (maxRepairs) with independent tracking.
- **New**: Cancellation support with atomic lease release and status transition to FAILED.

```mermaid
flowchart TD
Start(["Start"]) --> CheckConfig["Check AI configuration<br/>and active job limit"]
CheckConfig --> |OK| Enqueue["Create AiBookJob (QUEUED)<br/>with separate budgets"]
CheckConfig --> |Missing config| Error503["Return 503"]
Enqueue --> Claim["Claim job with lease"]
Claim --> |No job| Wait["Poll sleep"]
Claim --> Process["Process stages"]
Process --> Heartbeat["Heartbeat lease"]
Heartbeat --> Lost{"Lease lost?"}
Lost --> |Yes| Stop["Stop quietly with LeaseLostError"]
Lost --> |No| Advance["Advance stage with transaction fence"]
Advance --> Complete{"Stage complete?"}
Complete --> |No| Process
Complete --> |Yes| Finalize["Complete or Fail with terminal error handling<br/>and separate budget tracking"]
Finalize --> CancelCheck{"Cancellation requested?"}
CancelCheck --> |Yes| Cancel["Atomic cancellation with lease release"]
CancelCheck --> |No| Done["Job completed"]
```

**Updated** Enhanced with Prisma transaction support, improved error classification, separate failure/repair budgets, and atomic cancellation support

**Diagram sources**
- [ai-book-job.ts:33-535](file://src/lib/ai/ai-book-job.ts#L33-L535)
- [pipeline.ts:317-1056](file://src/lib/ai/pipeline.ts#L317-L1056)

**Section sources**
- [ai-book-job.ts:1-535](file://src/lib/ai/ai-book-job.ts#L1-L535)

### Improved Pipeline Orchestration with Defensive Programming
The pipeline executes five stages in order with enhanced error handling and defensive programming:
- CONCEPT: resolve template (user-specified or AI-selected) with template readiness checking.
- CONTENT: generate validated content plan for template text slots with prompt versioning.
- COMPOSE: create or update a submission instance with per-page overrides and lazy slot reloading.
- RENDER: enqueue PDF rendering with dual-artifact support and wait for completion.
- QA: run automated checks; approve if passing, otherwise retry or fail with separate budgets.

```mermaid
flowchart TD
S0["CONCEPT (template readiness check)"] --> S1["CONTENT (prompt versioning)"]
S1 --> S2["COMPOSE (defensive programming)"]
S2 --> S3["RENDER (dual artifacts)"]
S3 --> S4["QA (transaction-scoped approval)"]
S4 --> Pass{"Passed?"}
Pass --> |Yes| Approve["Approve submission in fenced transaction"]
Pass --> |No| BudgetCheck{"Separate failure/repair budgets?"}
BudgetCheck --> |Repair available| S1
BudgetCheck --> |Failure budget exhausted| Fail["Mark FAILED with terminal error"]
Fail --> CancelCheck{"Cancellation pending?"}
CancelCheck --> |Yes| Cancel["Set cancelled status"]
CancelCheck --> |No| Terminal["Terminal failure"]
```

**Updated** Added defensive programming in COMPOSE stage, transaction-scoped QA approval, template readiness checking, dual-artifact rendering support, and cancellation integration

**Diagram sources**
- [pipeline.ts:50-56](file://src/lib/ai/pipeline.ts#L50-L56)
- [pipeline.ts:179-1056](file://src/lib/ai/pipeline.ts#L179-L1056)

**Section sources**
- [pipeline.ts:1-1056](file://src/lib/ai/pipeline.ts#L1-L1056)

### Enhanced UI with Worker Status Tracking
The AI book creation UI now provides enhanced status tracking with worker state awareness:
- Distinguishes between QUEUED (waiting for worker) and PROCESSING (actively working) states.
- Implements stale worker detection when jobs remain in QUEUED state for >45 seconds.
- Provides visual feedback with different messages: "queued..." vs "waiting for worker...".
- Shows warning message when no background worker is detected.
- Maintains real-time polling with 3-second intervals for status updates.
- **Updated**: Enhanced with normalized JSX formatting for premium cover image labels and textareas, improving consistency and readability.

```mermaid
flowchart TD
Submit["User submits concept"] --> Enqueue["Job created (QUEUED)"]
Enqueue --> StartPolling["Start polling every 3s"]
StartPolling --> CheckStatus{"Check job status"}
CheckStatus --> QUEUED{"Status = QUEUED?"}
QUEUED --> |Yes| TimeCheck{"Time in QUEUED > 45s?"}
TimeCheck --> |Yes| Stale["Set workerStale = true<br/>Show 'waiting for worker...'"]
TimeCheck --> |No| Queued["Show 'queued...'"]
QUEUED --> |No| Processing["Status = PROCESSING<br/>Show 'working...'"]
Processing --> Completed{"Status = COMPLETED?"}
Completed --> |Yes| Done["Show success state"]
Completed --> |No| Failed{"Status = FAILED?"}
Failed --> |Yes| Error["Show error state"]
Failed --> |No| CheckStatus
```

**New** Enhanced UI with worker status tracking and stale worker detection

**Diagram sources**
- [ai-create page.tsx:61-105](file://src/app/(protected)/create/ai/page.tsx#L61-L105)
- [ai-create page.tsx:283-304](file://src/app/(protected)/create/ai/page.tsx#L283-L304)

**Section sources**
- [ai-create page.tsx:1-713](file://src/app/(protected)/create/ai/page.tsx#L1-L713)

### Owner-Scoped Job Cancellation System
**New** Comprehensive cancellation system with owner scoping and two-step confirmation:
- REST API endpoint POST /api/ai/books/:id/cancel with authentication and authorization.
- Owner-scoped access control allowing users to cancel their own jobs.
- Administrator override capability for cross-owner cancellation.
- Two-step confirmation workflow in dashboard UI preventing accidental cancellations.
- Atomic database operations ensuring lease release and status transition are consistent.
- Integration with existing lease fencing to abort in-flight worker operations.

```mermaid
flowchart TD
UserAction["User clicks Cancel"] --> ConfirmStep["Two-step confirmation<br/>(arm then confirm)"]
ConfirmStep --> APIRequest["POST /api/ai/books/:id/cancel"]
APIRequest --> AuthCheck{"Authentication & Authorization"}
AuthCheck --> |Owner| OwnerCheck{"Is job owner?"}
AuthCheck --> |Admin| AdminCheck{"Is administrator?"}
OwnerCheck --> |Yes| ActiveCheck{"Job still active?"}
AdminCheck --> |Yes| ActiveCheck
ActiveCheck --> |Yes| AtomicUpdate["Atomic update:<br/>status=FAILED, claimToken=null,<br/>leaseExpiresAt=null"]
ActiveCheck --> |No| NotActive["Return 409 not-active"]
AtomicUpdate --> Success["Return 200 with cancelled=true"]
Success --> WorkerAbort["Worker detects lease loss<br/>and aborts current stage"]
```

**New** Added owner-scoped cancellation with two-step confirmation and atomic database operations

**Diagram sources**
- [cancel route.ts:1-42](file://src/app/api/ai/books/[id]/cancel/route.ts#L1-L42)
- [ai-book-job.ts:478-535](file://src/lib/ai/ai-book-job.ts#L478-L535)
- [AiBookJobs.tsx:75-93](file://src/components/dashboard/AiBookJobs.tsx#L75-L93)

**Section sources**
- [cancel route.ts:1-42](file://src/app/api/ai/books/[id]/cancel/route.ts#L1-L42)
- [ai-book-job.ts:478-535](file://src/lib/ai/ai-book-job.ts#L478-L535)
- [AiBookJobs.tsx:75-93](file://src/components/dashboard/AiBookJobs.tsx#L75-L93)

### Enhanced Dashboard UI with Cancellation Controls
**New** Dashboard component with two-step cancellation workflow:
- Displays active and recent AI generation jobs with status badges.
- Provides two-step cancellation: first click arms the cancellation, second confirms.
- Handles busy states during cancellation requests with loading indicators.
- Integrates with refresh cycle to show updated job status after cancellation.
- Shows appropriate actions based on job phase (terminal vs active).
- Supports both cancellation and continuation workflows.

```mermaid
flowchart TD
LoadJobs["Load jobs from API"] --> DisplayJobs["Display jobs with status badges"]
DisplayJobs --> UserAction{"User action"}
UserAction --> |Click Cancel| ArmCancel["Arm cancellation<br/>set confirmId"]
ArmCancel --> ShowConfirm["Show confirmation buttons"]
ShowConfirm --> |Confirm| CallAPI["Call cancel API"]
ShowConfirm --> |Keep| ClearConfirm["Clear confirmation"]
CallAPI --> HandleResponse{"Response status"}
HandleResponse --> |200 or 409| Refresh["Refresh job list"]
HandleResponse --> |Error| KeepArmed["Keep armed for retry"]
Refresh --> LoadJobs
```

**New** Added two-step cancellation confirmation workflow in dashboard

**Diagram sources**
- [AiBookJobs.tsx:75-93](file://src/components/dashboard/AiBookJobs.tsx#L75-L93)
- [AiBookJobs.tsx:157-187](file://src/components/dashboard/AiBookJobs.tsx#L157-L187)

**Section sources**
- [AiBookJobs.tsx:1-243](file://src/components/dashboard/AiBookJobs.tsx#L1-L243)

### Template Resolution and Text Slot Discovery
Template resolution supports:
- User-provided template ID validated against approved templates with readiness checking.
- Automatic selection when no template is provided, based on available approved templates and their editable text slots.
- Extraction of text-only elements from template elements to inform content generation.
- **New**: Template readiness evaluation ensuring AI-ready templates cannot be rejected at generation time.

```mermaid
flowchart TD
Input["Concept + optional templateId"] --> Provided{"templateId provided?"}
Provided --> |Yes| Validate["Validate template exists and is APPROVED<br/>with readiness check"]
Provided --> |No| List["List approved templates"]
Validate --> Slots["Load text slots"]
List --> Select["Select best template via LLM or default"]
Select --> Slots
Slots --> Output["Slots list for CONTENT stage"]
```

**Updated** Added template readiness checking for AI-ready template validation

**Diagram sources**
- [pipeline.ts:88-134](file://src/lib/ai/pipeline.ts#L88-L134)
- [template-readiness.ts:1-58](file://src/lib/ai/template-readiness.ts#L1-L58)

**Section sources**
- [pipeline.ts:88-134](file://src/lib/ai/pipeline.ts#L88-L134)
- [template-readiness.ts:1-58](file://src/lib/ai/template-readiness.ts#L1-L58)

### Content Plan Schema and Validation
The content plan contract ensures the LLM produces a title and a set of overrides keyed by known template element IDs. Server-side validation rejects unknown or duplicate IDs and groups overrides by page label for composition.

```mermaid
classDiagram
class ContentPlan {
+string title
+Override[] overrides
}
class Override {
+string templateElementId
+string text
}
class Composer {
+validatePlanAgainstTemplate(plan, slots)
+buildOverridesByPage(plan, slots)
}
ContentPlan --> Override : "contains"
Composer --> ContentPlan : "validates and transforms"
```

**Diagram sources**
- [content-plan.ts:1-30](file://src/lib/ai/content-plan.ts#L1-L30)
- [composer.ts:1-68](file://src/lib/ai/composer.ts#L1-L68)

**Section sources**
- [content-plan.ts:1-30](file://src/lib/ai/content-plan.ts#L1-L30)
- [composer.ts:1-68](file://src/lib/ai/composer.ts#L1-L68)

### Enhanced Composition with Defensive Programming
Composition maps validated content plans into per-page overrides and creates or rewrites a submission instance tied to the chosen template. **Updated** with defensive programming including lazy slot reloading and improved error handling. If a submission already exists, it updates the instance's overrides rather than duplicating data.

```mermaid
sequenceDiagram
participant Pipeline as "Pipeline"
participant Composer as "Composer"
participant Store as "Submission Store"
participant DB as "PostgreSQL"
Pipeline->>Composer : buildOverridesByPage(contentPlan, slots)
Composer-->>Pipeline : OverridesByPage
Pipeline->>Store : createInstanceWithOverrides(...) or rewriteInstanceOverrides(...)
Store->>DB : Persist submission instance
Store-->>Pipeline : submissionId
Note over Pipeline : Lazy slot reloading added for resilience
```

**Updated** Added defensive programming with lazy slot reloading

**Diagram sources**
- [pipeline.ts:192-215](file://src/lib/ai/pipeline.ts#L192-L215)
- [composer.ts:48-68](file://src/lib/ai/composer.ts#L48-L68)

**Section sources**
- [pipeline.ts:192-215](file://src/lib/ai/pipeline.ts#L192-L215)
- [composer.ts:48-68](file://src/lib/ai/composer.ts#L48-L68)

### Dual-Artifact Rendering Integration and Retry Strategy
Rendering is delegated to a separate queue that produces dual artifacts. The pipeline enqueues a render job and polls until completion. **Updated** to support both print sheets (pdfS3Key) and reading-order PDFs (readingPdfS3Key) with complete artifact set validation.

```mermaid
flowchart TD
Start(["Render stage"]) --> Enqueue["Enqueue render job (dual artifacts)"]
Enqueue --> ForceCheck{"Low-res assets?"}
ForceCheck --> |Yes| Reenqueue["Re-enqueue with force"]
ForceCheck --> |No| Wait["Poll render job"]
Reenqueue --> Wait
Wait --> Completed{"Render completed?"}
Completed --> |Yes| ArtifactCheck{"Both artifacts present?"}
ArtifactCheck --> |Yes| QA["Proceed to QA"]
ArtifactCheck --> |No| Terminal["Terminal error - incomplete artifacts"]
Completed --> |No| Failed{"Render failed?"}
Failed --> |Yes| Terminal["Terminal error"]
Failed --> |No| Timeout{"Timed out?"}
Timeout --> |Yes| Retryable["Retryable error"]
Timeout --> |No| Wait
```

**Updated** Enhanced with dual-artifact rendering support and complete artifact set validation

**Diagram sources**
- [pipeline.ts:227-270](file://src/lib/ai/pipeline.ts#L227-L270)
- [render-job.ts:66-92](file://src/lib/pdf/render-job.ts#L66-L92)

**Section sources**
- [pipeline.ts:227-270](file://src/lib/ai/pipeline.ts#L227-L270)
- [render-job.ts:1-141](file://src/lib/pdf/render-job.ts#L1-L141)

### Transaction-Scoped QA Approval Workflow
The QA stage performs several checks with **updated** transaction-scoped approval workflow:
- Title length within limits.
- PDF artifact presence in storage (both print sheets and reading-order PDFs).
- Page completeness and schema validity.
- Non-empty text elements.
- Estimated text fit within boxes.
- Image DPI thresholds.
- Content moderation using LLM moderation API with improved false positive filtering.

**Updated** QA approval now runs within a fenced transaction to prevent stale worker approvals and validates dual artifacts

```mermaid
flowchart TD
Start(["QA entry"]) --> Checks["Run all checks<br/>(dual artifact validation)"]
Checks --> Results{"All passed?"}
Results --> |Yes| Approve["Approve submission in fenced transaction"]
Results --> |No| Severity{"Any retryable check?"}
Severity --> |Yes| Regenerate["Regenerate CONTENT"]
Severity --> |No| ManualReview["Leave for manual review"]
```

**Diagram sources**
- [qa.ts:22-25](file://src/lib/ai/qa.ts#L22-L25)
- [qa.ts:86-589](file://src/lib/ai/qa.ts#L86-L589)
- [pipeline.ts:272-301](file://src/lib/ai/pipeline.ts#L272-L301)

**Section sources**
- [qa.ts:1-589](file://src/lib/ai/qa.ts#L1-L589)

### Contract Validation and Prompt Management
**New** Contract validation ensures text-only generation capabilities with character support validation:
- Supported character ranges for Latin basic, Latin-1 supplement, and Latin Extended-A.
- Placeholder text detection and rejection.
- Branding region protection on back cover.
- Box geometry validation within safe margins.
- **New** Prompt management system with versioned prompts and repair-focused content generation:
  - AUTONOMOUS_PROMPT_VERSION for prompt versioning (now v9-structured-sections).
  - bookPlanSystemPrompt and bookPlanUserPrompt for initial content generation.
  - bookRepairSystemPrompt and bookRepairUserPrompt for targeted repairs.
  - PromptSlot interface for structured slot descriptions.

```mermaid
flowchart TD
Contract["Book Contract Validation"] --> CharCheck["Character Support Validation"]
CharCheck --> PlaceholderCheck["Placeholder Text Detection"]
PlaceholderCheck --> BrandingCheck["Branding Region Protection"]
BrandingCheck --> GeometryCheck["Box Geometry Validation"]
GeometryCheck --> PromptMgmt["Prompt Management"]
PromptMgmt --> VersionCheck["Prompt Version Control (v9-structured-sections)"]
VersionCheck --> RepairPrompts["Repair-Focused Prompts"]
```

**New** Added contract validation and prompt management system with v9-structured-sections upgrade

**Diagram sources**
- [book-contract.ts:1-164](file://src/lib/ai/book-contract.ts#L1-L164)
- [book-prompts.ts:1-191](file://src/lib/ai/book-prompts.ts#L1-L191)

**Section sources**
- [book-contract.ts:1-164](file://src/lib/ai/book-contract.ts#L1-L164)
- [book-prompts.ts:1-191](file://src/lib/ai/book-prompts.ts#L1-L191)

### Enhanced Job Status Handling for Cancellations
**New** Dedicated cancellation status handling with AI_BOOK_CANCELLED_PREFIX:
- Cancellations are represented as terminal FAILED rows with specific error message prefix.
- Phase derivation recognizes cancellations as deliberate stops, not infrastructure faults.
- Cancellations are marked as retryable, allowing users to start new generations.
- Distinct user-facing messages differentiate between user-initiated and administrator-initiated cancellations.
- Integration with existing status API and dashboard display systems.

```mermaid
flowchart TD
StatusCheck{"Status = FAILED?"} --> |Yes| PrefixCheck{"errorMessage starts with<br/>AI_BOOK_CANCELLED_PREFIX?"}
PrefixCheck --> |Yes| CancelledPhase["Phase: 'failed'<br/>Label: 'Cancelled'<br/>Message: cancellation reason<br/>retryable: true"]
PrefixCheck --> |No| OtherFailures["Other failure handling"]
StatusCheck --> |No| NormalFlow["Normal status flow"]
```

**New** Added cancellation-specific status handling with dedicated phase and messaging

**Diagram sources**
- [job-status.ts:46-74](file://src/lib/ai/job-status.ts#L46-L74)

**Section sources**
- [job-status.ts:1-170](file://src/lib/ai/job-status.ts#L1-L170)

### API Endpoints
- POST /api/ai/books: authenticates the user, applies per-user rate limiting, validates input, and enqueues an AI book job with separate failure and repair budgets. Returns 202 with jobId.
- GET /api/ai/books/:id: authenticates the user, verifies ownership or admin role, and returns current job status, stage, submissionId, error message, and QA report.
- **New**: POST /api/ai/books/:id/cancel: authenticates the user, verifies ownership or admin role, and cancels active jobs with atomic database operations. Returns appropriate status codes for different outcomes.
- **New**: POST /api/ai/chat: provides streaming chat functionality with AI request compatibility improvements, removing unsupported reasoning parameters for OpenAI endpoint compatibility.

```mermaid
sequenceDiagram
participant Client as "Client"
participant UI as "AI Create UI"
participant Dashboard as "Dashboard UI"
participant API as "Books API"
participant CancelAPI as "Cancel API"
participant ChatAPI as "Chat API"
participant Auth as "Auth"
participant JobLib as "ai-book-job.ts"
Client->>UI : Submit concept + optional cover prompts
UI->>API : POST /api/ai/books
API->>Auth : Verify session
Auth-->>API : Session
API->>API : Rate limit check
API->>JobLib : enqueueAiBookJob(userId, concept, templateId?, {coverFrontPrompt?, coverBackPrompt?})
JobLib-->>API : jobId (with separate budgets)
API-->>UI : 202 {jobId}
Dashboard->>CancelAPI : POST /api/ai/books/ : id/cancel
CancelAPI->>Auth : Verify session
Auth-->>CancelAPI : Session
CancelAPI->>JobLib : cancelAiBookJob(id, {userId, isAdmin})
JobLib-->>CancelAPI : cancellation outcome
CancelAPI-->>Dashboard : {id, cancelled : true, status : "FAILED"}
Client->>ChatAPI : POST /api/ai/chat {messages, context}
ChatAPI->>Auth : Verify session
Auth-->>ChatAPI : Session
ChatAPI->>ChatAPI : Remove reasoning_effort parameter
ChatAPI->>ChatAPI : Use provider defaults
ChatAPI-->>Client : Streaming tokens (SSE)
UI->>API : GET /api/ai/books/ : id (polling)
API->>Auth : Verify session
Auth-->>API : Session
API-->>UI : {status, stage, submissionId, errorMessage, qaReport}
Note over UI : Track QUEUED vs PROCESSING states
```

**Updated** Enhanced UI integration with worker status tracking, separate budget tracking, new cancellation endpoint, and AI request compatibility improvements

**Diagram sources**
- [books route.ts:1-53](file://src/app/api/ai/books/route.ts#L1-L53)
- [book status route.ts:1-36](file://src/app/api/ai/books/[id]/route.ts#L1-L36)
- [cancel route.ts:1-42](file://src/app/api/ai/books/[id]/cancel/route.ts#L1-L42)
- [chat route.ts:1-142](file://src/app/api/ai/chat/route.ts#L1-L142)
- [ai-book-job.ts:42-60](file://src/lib/ai/ai-book-job.ts#L42-L60)
- [ai-create page.tsx:61-105](file://src/app/(protected)/create/ai/page.tsx#L61-L105)

**Section sources**
- [books route.ts:1-53](file://src/app/api/ai/books/route.ts#L1-L53)
- [book status route.ts:1-36](file://src/app/api/ai/books/[id]/route.ts#L1-L36)
- [cancel route.ts:1-42](file://src/app/api/ai/books/[id]/cancel/route.ts#L1-L42)
- [chat route.ts:1-142](file://src/app/api/ai/chat/route.ts#L1-L142)

### Background Workers
- ai-book-worker.ts: polls for AI book jobs, claims them, logs events, and invokes the pipeline. Handles graceful shutdown and reconnects on errors.
- render-worker.ts: polls for render jobs, claims them, processes them, and handles graceful shutdown with dual-artifact support.

```mermaid
flowchart TD
WStart(["Worker start"]) --> Poll["Poll for job"]
Poll --> Found{"Job found?"}
Found --> |No| Sleep["Sleep poll interval"]
Sleep --> Poll
Found --> Claim["Claim job"]
Claim --> Execute["Execute job"]
Execute --> Log["Log event"]
Log --> Poll
```

**Diagram sources**
- [ai-book-worker.ts:1-34](file://src/workers/ai-book-worker.ts#L1-L34)
- [render-worker.ts:1-33](file://src/workers/render-worker.ts#L1-L33)

**Section sources**
- [ai-book-worker.ts:1-34](file://src/workers/ai-book-worker.ts#L1-L34)
- [render-worker.ts:1-33](file://src/workers/render-worker.ts#L1-L33)

### Hardened CI/CD Drain Workflows
**New** Enhanced CI/CD drain workflows with improved error handling and monitoring:
- Strict HTTP status code validation requiring exact 200 responses.
- Enhanced error reporting for Vercel SSO protection (302) and credential mismatches (401).
- Bounded execution times with 5-minute timeouts for drain operations.
- Concurrent job isolation with non-cancelable concurrency groups.
- Health check integration with queue status monitoring.
- Scheduled execution every 5 minutes with manual dispatch capability.

```mermaid
flowchart TD
Schedule["GitHub Actions Schedule<br/>(every 5 minutes)"] --> Concurrency["Concurrency Group<br/>(non-cancelable)"]
Concurrency --> AIDrain["Drain AI Book Queue<br/>(POST /api/ai/drain)"]
AIDrain --> AICheck{"HTTP 200?"}
AICheck --> |Yes| RenderDrain["Drain Render Queue<br/>(POST /api/render/drain)"]
AICheck --> |No| AIFail["Fail with detailed error<br/>(302 = SSO, 401 = credentials)"]
RenderDrain --> RenderCheck{"HTTP 200?"}
RenderCheck --> |Yes| HealthCheck["Queue Health Check<br/>(GET /api/queue/health)"]
RenderCheck --> |No| RenderFail["Fail with detailed error"]
HealthCheck --> HealthStatus{"HTTP 200?"}
HealthStatus --> |Yes| Success["Workflow Success"]
HealthStatus --> |No| HealthFail["Fail with health status<br/>(503 = stale scheduler)"]
```

**New** Added hardened CI/CD drain workflows with enhanced error handling and monitoring

**Diagram sources**
- [drain.yml:1-79](file://.github/workflows/drain.yml#L1-L79)

**Section sources**
- [drain.yml:1-79](file://.github/workflows/drain.yml#L1-L79)

## Dependency Analysis
The AI book system has clear boundaries between API, workers, and domain logic with enhanced error handling, UI integration, cancellation support, and AI request compatibility improvements:

```mermaid
graph LR
BooksAPI["books route.ts"] --> JobLib["ai-book-job.ts"]
StatusAPI["book status route.ts"] --> DBModel["Prisma models"]
CancelAPI["cancel route.ts"] --> JobLib
ChatAPI["chat route.ts"] --> ClientLib["client.ts"]
Worker["ai-book-worker.ts"] --> Pipeline["pipeline.ts"]
Pipeline --> JobLib
Pipeline --> Composer["composer.ts"]
Pipeline --> ContentPlan["content-plan.ts"]
Pipeline --> Flow["flow.ts"]
Pipeline --> QA["qa.ts"]
Pipeline --> Contract["book-contract.ts"]
Pipeline --> Prompts["book-prompts.ts"]
Pipeline --> Readiness["template-readiness.ts"]
Pipeline --> RenderJob["render-job.ts"]
Pipeline --> Covers["covers.ts"]
Flow --> TextLayout["text-layout.ts"]
UI["ai-create page.tsx"] --> StatusAPI
UI --> WorkerDetection["Worker State Detection"]
Dashboard["AiBookJobs.tsx"] --> StatusAPI
Dashboard --> CancelAPI
JobStatus["job-status.ts"] --> UI
JobStatus --> Dashboard
DBModel["schema.prisma"] --> All["All components"]
```

**Updated** Added dependencies for cancellation system, job status handling, dashboard UI, CI/CD workflows, enhanced flow pagination with a measured full-join rejection, premium cover image generation system, new text layout functions, and AI request compatibility improvements

**Diagram sources**
- [books route.ts:1-53](file://src/app/api/ai/books/route.ts#L1-L53)
- [book status route.ts:1-36](file://src/app/api/ai/books/[id]/route.ts#L1-L36)
- [cancel route.ts:1-42](file://src/app/api/ai/books/[id]/cancel/route.ts#L1-L42)
- [chat route.ts:1-142](file://src/app/api/ai/chat/route.ts#L1-L142)
- [ai-book-worker.ts:1-34](file://src/workers/ai-book-worker.ts#L1-L34)
- [pipeline.ts:1-1056](file://src/lib/ai/pipeline.ts#L1-L1056)
- [flow.ts:1-757](file://src/lib/ai/flow.ts#L1-L757)
- [text-layout.ts:1-164](file://src/lib/pdf/text-layout.ts#L1-L164)
- [composer.ts:1-68](file://src/lib/ai/composer.ts#L1-L68)
- [content-plan.ts:1-30](file://src/lib/ai/content-plan.ts#L1-L30)
- [qa.ts:1-589](file://src/lib/ai/qa.ts#L1-L589)
- [book-contract.ts:1-164](file://src/lib/ai/book-contract.ts#L1-L164)
- [book-prompts.ts:1-191](file://src/lib/ai/book-prompts.ts#L1-L191)
- [template-readiness.ts:1-58](file://src/lib/ai/template-readiness.ts#L1-L58)
- [render-job.ts:1-141](file://src/lib/pdf/render-job.ts#L1-L141)
- [covers.ts:1-238](file://src/lib/ai/covers.ts#L1-L238)
- [client.ts:1-26](file://src/lib/ai/client.ts#L1-L26)
- [ai-create page.tsx:1-713](file://src/app/(protected)/create/ai/page.tsx#L1-L713)
- [AiBookJobs.tsx:1-243](file://src/components/dashboard/AiBookJobs.tsx#L1-L243)
- [job-status.ts:1-170](file://src/lib/ai/job-status.ts#L1-L170)
- [schema.prisma:1-275](file://prisma/schema.prisma#L1-L275)

**Section sources**
- [schema.prisma:223-275](file://prisma/schema.prisma#L223-L275)

## Performance Considerations
- Lease-based concurrency: Jobs are claimed with a database-level lock and lease expiration to avoid duplicate processing.
- Heartbeats: Periodic lease extensions prevent premature reclamation during long-running stages.
- Retry backoff: Failures schedule retries with increasing delays to reduce load spikes.
- Active job limits: Per-user limits prevent resource exhaustion.
- Render polling: Rendering waits with bounded polling intervals and caps total wait time.
- Rate limiting: Simple in-memory per-user throttling reduces bursty requests to the API.
- **Enhanced**: Transaction-scoped operations improve consistency and reduce race conditions.
- **New**: UI polling optimization with 3-second intervals and stale worker detection prevents excessive API calls.
- **New**: Separate failure and repair budgets optimize resource allocation for different types of failures.
- **New**: Dual-artifact rendering with complete artifact set validation ensures consistent output quality.
- **New**: Resumable per-stage output processing minimizes redundant work during retries.
- **New**: Atomic cancellation operations prevent race conditions between cancellation and job completion.
- **New**: Two-step confirmation workflow reduces accidental cancellations and improves user experience.
- **New**: Hardened CI/CD workflows with bounded execution times and comprehensive error handling.
- **New**: Premium cover image generation with idempotent S3 uploads and intelligent fallback mechanisms.
- **New**: Cover generation rate limiting with 10-second delays between AI book jobs.
- **Updated**: Enhanced page-fit convergence logic reduces unnecessary repairs through deterministic condensation with a kerning-aware measured full-join rejection.
- **Updated**: Improved content moderation filtering reduces false positives and unnecessary rejections.
- **Updated**: Refined prompt system with measured repair targets improves AI accuracy and reduces iteration cycles.
- **Updated**: New condenseSectionToFrame algorithm with a measured full-join rejection improves convergence for both narrative prose and discrete-unit content by avoiding remeasurement of every candidate pair.
- **Updated**: Comprehensive telemetry logging enables better diagnosis of repair loop behavior without job replay.
- **Updated**: Enhanced flow measurement with listLike detection prevents oscillating expand/condense cycles.
- **Removed**: measureTextAdvanceLowerBound was deleted; its unkerned advance sum could exceed the real kerned rendered advance, so impossibility checks now use one kerning-aware measured full-join layout instead.
- **Updated**: Hardened PNG dimension parsing with complete chunk structure validation prevents processing of invalid images.
- **Updated**: AI request compatibility improvements remove unsupported reasoning parameters to prevent endpoint rejections and improve OpenAI compatibility across different models.
- **Updated**: Enhanced AI book creation interface with normalized JSX formatting improves code maintainability and readability without affecting runtime performance.

## Troubleshooting Guide
Common issues and diagnostics:
- AI not configured: Enqueueing fails with a service unavailable error when the required AI configuration is missing.
- Too many active jobs: Enqueueing returns a rate-limited response when the user exceeds the active job limit.
- Lease lost: Pipeline stops without modifying state when another worker takes over; check logs for lease-lost events.
- Rendering timeouts: Pipeline treats render timeouts as retryable; verify render worker health and queue backlog.
- QA failures: Review the QA report attached to the job; retryable failures regenerate content, while terminal failures require manual review.
- **Updated**: P2025 errors during completion indicate missing submissions and should be treated as terminal failures.
- **New**: Stale worker detection shows "waiting for worker..." when jobs remain in QUEUED state for >45 seconds, indicating background worker may not be running.
- **New**: Incomplete dual artifacts (missing pdfS3Key or readingPdfS3Key) result in terminal failures during render publication.
- **New**: Contract validation failures indicate unsupported characters or placeholder text in generated content.
- **New**: Template readiness failures indicate templates that are not AI-ready despite being published.
- **New**: Cancellation failures return 409 status when jobs have already completed; check job status before attempting cancellation.
- **New**: Permission denied errors (403) occur when users attempt to cancel other users' jobs without administrator privileges.
- **New**: CI/CD drain failures with HTTP 302 indicate Vercel SSO protection; ensure PROD_URL is correctly configured.
- **New**: CI/CD drain failures with HTTP 401 indicate CRON_SECRET mismatch; verify environment variables are properly set.
- **New**: Cover generation failures may indicate OpenAI API issues, moderation problems, or S3 storage conflicts.
- **New**: Cover image size limit exceeded errors indicate generated images exceed the 15MB maximum.
- **New**: PNG dimension parsing failures indicate invalid image format from the AI provider or truncated payloads.
- **Updated**: Page-fit convergence issues may require adjusting repair targets or checking flow measurement accuracy.
- **Updated**: Content moderation false positives should be reviewed in moderation logs and may indicate need for policy adjustments.
- **Updated**: Prompt system issues may require checking measured repair targets and server limit communication.
- **New**: Repair loop stalls can be diagnosed using ai-book-flow-repair telemetry logs showing which pages remain over/under full.
- **New**: List-like content issues may require checking listLike flags in repair targets and ensuring prose conversion guidance.
- **New**: condenseSectionToFrame failures indicate discrete-unit content that cannot be resolved through simple paragraph removal.
- **Updated**: Narrative prose condensation issues are now resolved with height-guided measured passes that prevent half-empty pages from exhausting repair budgets.
- **Updated**: Performance issues in text condensing are resolved by using one kerning-aware measured full-join rejection instead of remeasuring every candidate pair.
- **Updated**: AI request compatibility issues are resolved by removing unsupported reasoning parameters that cause endpoint rejections.
- **Updated**: Streaming response issues are handled with proper JSON formatting and error propagation.
- **Updated**: UI formatting issues in premium cover sections are resolved with normalized JSX formatting for improved consistency and readability.

Operational tips:
- Monitor worker logs for claimed and finished events.
- Inspect job status via the polling endpoint to track stage transitions and errors.
- Ensure environment variables for polling intervals and lease durations are valid.
- **Updated**: Watch for `LeaseLostError` exceptions which indicate concurrent access conflicts.
- **New**: Check UI for stale worker warnings - if jobs stay in QUEUED state, ensure the AI worker process is running.
- **New**: Monitor separate failure and repair budgets to understand retry patterns and resource usage.
- **New**: Verify both artifacts (print sheets and reading-order PDFs) are present in completed renders.
- **New**: Use the two-step cancellation workflow to prevent accidental job terminations.
- **New**: Monitor CI/CD drain workflow logs for detailed error information when troubleshooting queue processing issues.
- **New**: Monitor cover generation logs for ai-book-cover-generated and ai-book-cover-skipped events.
- **New**: Check S3 storage permissions and bucket configuration for cover image uploads.
- **Updated**: Monitor flow convergence metrics to identify pages that consistently require condensation or expansion.
- **Updated**: Review moderation flagging patterns to distinguish between genuine policy violations and false positives.
- **Updated**: Check prompt version effectiveness and measured repair target accuracy for optimal AI performance.
- **New**: Analyze ai-book-flow-repair telemetry logs to diagnose stalled repair loops and convergence issues.
- **New**: Check listLike flags in repair targets to identify sections requiring prose conversion instead of line manipulation.
- **New**: Monitor condenseSectionToFrame usage for discrete-unit content that requires special handling.
- **Updated**: The measured full-join rejection in condenseSectionToFrame now provides better performance by avoiding remeasurement of every candidate pair, preventing the improper condensation that previously caused half-empty pages.
- **Updated**: Hardened PNG dimension parsing now validates complete chunk structure (single IHDR, non-empty IDAT, terminating IEND) to prevent processing of invalid images.
- **Updated**: Test AI request compatibility across different OpenAI models to ensure reasoning parameters are properly removed.
- **Updated**: Monitor streaming response errors and verify proper JSON formatting in chat endpoints.
- **Updated**: Verify premium cover UI formatting follows project standards for consistent appearance and maintainability.

**Section sources**
- [ai-book-job.ts:27-535](file://src/lib/ai/ai-book-job.ts#L27-L535)
- [pipeline.ts:357-1056](file://src/lib/ai/pipeline.ts#L357-L1056)
- [qa.ts:22-25](file://src/lib/ai/qa.ts#L22-L25)
- [ai-book-worker.ts:18-33](file://src/workers/ai-book-worker.ts#L18-L33)
- [render-worker.ts:17-32](file://src/workers/render-worker.ts#L17-L32)
- [ai-create page.tsx:68-76](file://src/app/(protected)/create/ai/page.tsx#L68-L76)
- [cancel route.ts:29-41](file://src/app/api/ai/books/[id]/cancel/route.ts#L29-L41)
- [chat route.ts:85-97](file://src/app/api/ai/chat/route.ts#L85-L97)
- [drain.yml:32-78](file://.github/workflows/drain.yml#L32-L78)
- [flow.ts:378-499](file://src/lib/ai/flow.ts#L378-L499)
- [flow.ts:243-295](file://src/lib/ai/flow.ts#L243-L295)
- [text-layout.ts:107-126](file://src/lib/pdf/text-layout.ts#L107-L126)
- [qa.ts:164-211](file://src/lib/ai/qa.ts#L164-L211)
- [book-prompts.ts:154-182](file://src/lib/ai/book-prompts.ts#L154-L182)
- [pipeline.ts:578-596](file://src/lib/ai/pipeline.ts#L578-L596)
- [covers.ts:139-175](file://src/lib/ai/covers.ts#L139-L175)

## Conclusion
The AI book generation system combines robust job leasing with enhanced transaction support, staged orchestration, template-aware content generation, and automated QA to deliver reliable, scalable booklet creation. Its separation of concerns—API, workers, and domain libraries—supports maintainability and observability. With careful tuning of lease durations, polling intervals, and retry policies, the system can handle variable workloads while preserving correctness and safety.

**Updated** Recent enhancements include improved lease fencing with Prisma transactions, better error classification with dedicated error classes, transaction-scoped QA approval, defensive programming patterns, comprehensive integration test coverage for edge cases like lease loss and missing submissions, and an enhanced UI with worker status tracking that distinguishes between QUEUED and PROCESSING states with stale worker detection capabilities. Additionally, the system now supports dual-artifact rendering (print sheets and reading-order PDFs), comprehensive contract validation for text-only generation, prompt management with versioned prompts, template readiness checking, separate failure and repair budgets, resumable per-stage output processing for improved reliability and performance, and a comprehensive owner-scoped job cancellation system with two-step confirmation workflow, atomic database operations, and hardened CI/CD drain workflows with enhanced error handling and monitoring.

**Updated** The latest improvements include enhanced page-fit convergence logic with deterministic text condensation via the `condenseSectionToFrame` fallback used by the repair pipeline, improved content moderation filtering that reduces false positives for factual content by excluding non-graphic violence flags, and a refined prompt system that provides better server limit communication through measured repair targets. These enhancements significantly improve the reliability and efficiency of the AI book generation pipeline while maintaining backward compatibility and preserving the system's core architectural principles.

**Updated** The most recent additions include structured section handling with improved list-like content processing, the new `condenseSectionToFrame` algorithm with a measured full-join rejection that resolves pagination issues where narrative prose was being improperly condensed, upgraded prompts to v9-structured-sections version, enhanced flow measurement with listLike detection, and comprehensive telemetry logging for repair loop behavior. These features provide better convergence guarantees, improved handling of vocabulary lists and step-by-step content, enhanced diagnostic capabilities, more precise repair targeting for complex content structures, and prevent half-empty pages from exhausting repair budgets through intelligent sentence-level condensation that uses one kerning-aware measured full-join layout instead of remeasuring every candidate pair.

**Updated** The most significant addition is the comprehensive premium cover image generation system that integrates seamlessly with the existing autonomous book pipeline. This system provides sophisticated AI-powered cover art creation for both front and back covers, featuring intelligent prompt building, hardened PNG dimension parsing with complete chunk structure validation, S3 storage integration, robust error handling, and intelligent fallback mechanisms. The cover generation system operates within the COMPOSE stage, persisting cover assets durably and integrating with the existing job lifecycle, rate limiting, and retry mechanisms. Premium users are identified through the aiCoverPremium boolean field, and the system supports optional cover descriptions through the covers.front and covers.back API fields, providing a complete end-to-end solution for AI-generated book covers.

**Updated** The most recent performance optimizations include the complete rewrite of AI text condensing logic in flow.ts using one kerning-aware measured full-join rejection instead of remeasuring every candidate pair, reducing processing time from exceeding timeouts to a few full-block measurements. The former measureTextAdvanceLowerBound function was removed from text-layout.ts: its unkerned glyph-advance sum can exceed the real rendered advance under the design renderer's negative kerning, so impossible joins are rejected by measuring the full joined block once instead. The hardened PNG dimension parsing in covers.ts validates complete chunk structure (single IHDR, non-empty IDAT, terminating IEND) to prevent processing of invalid images. These changes significantly improve the reliability and efficiency of the AI book generation pipeline while maintaining backward compatibility.

**Updated** The most recent AI request compatibility improvements ensure OpenAI endpoint compatibility by removing hardcoded reasoning_effort parameters from both the chat route and pipeline. These changes prevent endpoint rejections across different OpenAI models (gpt-6-sol, gpt-4o) and include comprehensive test coverage with provider rejection simulation. The enhanced error handling for streaming responses and JSON format outputs ensures robust operation while maintaining backward compatibility with existing clients.

**Updated** The most recent UI enhancements include normalized JSX formatting for premium cover image labels and textareas in the AI book creation interface, improving consistency and readability throughout the application. These formatting improvements follow project standards and enhance maintainability without affecting functionality or performance.