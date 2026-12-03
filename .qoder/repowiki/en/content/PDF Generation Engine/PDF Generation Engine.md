# PDF Generation Engine

<cite>
**Referenced Files in This Document**
- [render-job.ts](file://src/lib/pdf/render-job.ts)
- [snapshot.ts](file://src/lib/pdf/snapshot.ts)
- [generate.ts](file://src/lib/pdf/generate.ts)
- [image-processor.ts](file://src/lib/pdf/image-processor.ts)
- [editor-render.ts](file://src/lib/pdf/editor-render.ts)
- [layout.ts](file://src/lib/pdf/layout.ts)
- [artifacts.ts](file://src/lib/pdf/artifacts.ts)
- [print-profile.ts](file://src/lib/pdf/print-profile.ts)
- [reading-pdf.ts](file://src/lib/pdf/reading-pdf.ts)
- [transport.ts](file://src/lib/pdf/transport.ts)
- [download.ts](file://src/lib/pdf/download.ts)
- [render-output.ts](file://src/lib/pdf/render-output.ts)
- [render-worker.ts](file://src/workers/render-worker.ts)
- [route.ts](file://src/app/api/submissions/[id]/submit/route.ts)
- [route.ts](file://src/app/api/submissions/route.ts)
- [route.ts](file://src/app/api/submissions/from-template/route.ts)
- [route.ts](file://src/app/api/upload/presign/route.ts)
- [submission-store.ts](file://src/lib/editor/submission-store.ts)
- [constants.ts](file://src/lib/constants.ts)
- [prisma.ts](file://src/lib/prisma.ts)
- [s3.ts](file://src/lib/s3.ts)
- [template-types.ts](file://src/lib/editor/template-types.ts)
- [schema.ts](file://src/lib/editor/schema.ts)
- [constants.ts](file://src/lib/editor/constants.ts)
- [validation.ts](file://src/lib/editor/validation.ts)
- [ImageUploader.tsx](file://src/components/create/ImageUploader.tsx)
- [UploadGrid.tsx](file://src/components/create/UploadGrid.tsx)
- [package.json](file://package.json)
- [schema.prisma](file://prisma/schema.prisma)
</cite>

## Update Summary
**Changes Made**
- Added comprehensive documentation for the new dual-artifact rendering system supporting both print sheets and reading-order PDFs
- Documented the artifacts management system with manifest validation, checksum verification, and geometry inspection
- Enhanced print profile configuration with versioned profiles and output specifications
- Added detailed explanation of reading PDF generation with explicit page ordering
- Updated transport layer improvements with secure streaming, integrity verification, and audit hooks
- Expanded artifact availability checking and download management for dual outputs
- Enhanced quality settings and compression strategies for both artifact types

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
This document describes the enhanced PDF generation engine that produces dual artifacts from a single render: an A4 landscape print sheet and an eight-page reading-order PDF. The engine now supports sophisticated template-based workflows with automatic template merging and text override capabilities, backed by a robust artifacts management system with manifest validation, checksum verification, and geometry inspection. The system ensures reliable dual-artifact generation even in multi-worker environments with automatic recovery from failures and process crashes. The dual-artifact approach provides both print-ready imposition sheets and reader-friendly sequential PDFs from a single canonical render pipeline.

## Project Structure
The PDF generation engine now spans multiple specialized layers with enhanced dual-artifact rendering and artifacts management:
- API routes orchestrate submissions with background job queuing for dual artifact generation.
- The render job manager provides transaction-safe queuing, lease-based locking, heartbeat monitoring, and retry logic with exponential backoff.
- The dual-artifact generator coordinates database retrieval, S3 image retrieval, image processing, SVG rendering, and creates both print sheets and reading PDFs within isolated job contexts.
- Artifacts management handles manifest creation, validation, checksum verification, and geometry inspection for both artifact types.
- Print profile configuration defines versioned profiles with output specifications and DPI requirements.
- Reading PDF generation creates eight upright pages in explicit reading order from canonical renders.
- Transport layer provides secure streaming with integrity verification and audit hooks for PDF downloads.
- Download management serves both artifact types with proper authorization and manifest validation.
- Template management system enables template creation, merging, text overrides, and instance generation with database-backed persistence.
- Durable worker processes claim and process jobs with automatic recovery from failures and lease expiration.
- Constants define page labels, accepted image types, sizes, and editor-specific dimensions.
- S3 utilities manage presigned URLs, uploads, downloads, and key construction with attempt-scoped prefixes.
- Frontend components collect images and manage editor scenes for template-based creation.

```mermaid
graph TB
subgraph "API Layer"
A1["/api/submissions<br/>POST/GET"]
A2["/api/submissions/[id]/submit<br/>POST"]
A3["/api/upload/presign<br/>GET"]
A4["/api/submissions/from-template<br/>POST"]
A5["/api/submissions/[id]/downloads<br/>GET"]
end
subgraph "Render Job Management"
J1["enqueueInTransaction()<br/>render-job.ts"]
J2["claimRenderJob()<br/>lease-based locking"]
J3["heartbeat()<br/>lease renewal"]
J4["processRenderJob()<br/>retry + snapshot"]
end
subgraph "Dual-Artifact Generator"
E1["generateTitchybookPdf()<br/>generate.ts"]
E2["buildReadingPdf()<br/>reading-pdf.ts"]
E3["uploadPdfArtifact()<br/>render-output.ts"]
end
subgraph "Artifacts Management"
M1["describeArtifact()<br/>artifacts.ts"]
M2["verifyArtifact()<br/>checksum + geometry"]
M3["artifactAvailability()<br/>manifest validation"]
end
subgraph "Transport & Download"
T1["preparePdfTransfer()<br/>transport.ts"]
T2["submissionPdfResponse()<br/>download.ts"]
end
subgraph "Durable Worker"
W1["render-worker.ts<br/>poll + claim + process"]
end
subgraph "Template System"
TT1["Template Types<br/>template-types.ts"]
TT2["Editor Schema<br/>schema.ts"]
T3["Template Elements<br/>Database Schema"]
end
subgraph "Storage"
S3["AWS S3"]
DB["PostgreSQL<br/>RenderJob Table"]
end
A1 --> J1
A2 --> J1
A3 --> S3
A4 --> T1
A5 --> T2
W1 --> J2
J2 --> J4
J4 --> E1
E1 --> M1
E1 --> E2
E1 --> E3
E1 --> DB
E1 --> S3
M2 --> T1
M3 --> T2
T1 --> E1
T2 --> E3
T3 --> DB
DB --> J1
DB --> J2
```

**Diagram sources**
- [render-job.ts:17-33](file://src/lib/pdf/render-job.ts#L17-L33)
- [render-job.ts:36-52](file://src/lib/pdf/render-job.ts#L36-L52)
- [render-worker.ts:17-32](file://src/workers/render-worker.ts#L17-L32)
- [route.ts:7-16](file://src/app/api/submissions/[id]/submit/route.ts#L7-L16)
- [route.ts:1-147](file://src/app/api/submissions/route.ts#L1-L147)
- [route.ts:1-100](file://src/app/api/submissions/from-template/route.ts#L1-L100)
- [route.ts:1-38](file://src/app/api/upload/presign/route.ts#L1-L38)
- [generate.ts:10-42](file://src/lib/pdf/generate.ts#L10-L42)
- [artifacts.ts:1-266](file://src/lib/pdf/artifacts.ts#L1-L266)
- [print-profile.ts:1-119](file://src/lib/pdf/print-profile.ts#L1-L119)
- [reading-pdf.ts:1-45](file://src/lib/pdf/reading-pdf.ts#L1-L45)
- [transport.ts:1-152](file://src/lib/pdf/transport.ts#L1-L152)
- [download.ts:1-101](file://src/lib/pdf/download.ts#L1-L101)

**Section sources**
- [render-job.ts:17-33](file://src/lib/pdf/render-job.ts#L17-L33)
- [render-job.ts:36-52](file://src/lib/pdf/render-job.ts#L36-L52)
- [render-worker.ts:17-32](file://src/workers/render-worker.ts#L17-L32)
- [route.ts:7-16](file://src/app/api/submissions/[id]/submit/route.ts#L7-L16)
- [route.ts:1-147](file://src/app/api/submissions/route.ts#L1-L147)
- [route.ts:1-100](file://src/app/api/submissions/from-template/route.ts#L1-L100)
- [route.ts:1-38](file://src/app/api/upload/presign/route.ts#L1-L38)
- [generate.ts:10-42](file://src/lib/pdf/generate.ts#L10-L42)
- [artifacts.ts:1-266](file://src/lib/pdf/artifacts.ts#L1-L266)
- [print-profile.ts:1-119](file://src/lib/pdf/print-profile.ts#L1-L119)
- [reading-pdf.ts:1-45](file://src/lib/pdf/reading-pdf.ts#L1-L45)
- [transport.ts:1-152](file://src/lib/pdf/transport.ts#L1-L152)
- [download.ts:1-101](file://src/lib/pdf/download.ts#L1-L101)

## Core Components
- **Submission API**: Validates and persists both traditional 8-panel image entries and editor-based submissions, triggers background PDF generation through the render job queue, and lists user submissions.
- **Render Job Manager**: Provides transaction-safe queuing with submission locking, lease-based job claiming with atomic updates, heartbeat monitoring for long-running jobs, and retry logic with exponential backoff.
- **Input Snapshotting**: Captures immutable render inputs at enqueue time, ensuring consistent rendering even if source data changes during processing.
- **Durable Worker**: Polls for available jobs, claims them with lease-based locking, processes them with automatic recovery, and handles graceful shutdown.
- **Dual-Artifact Generator**: Creates both print sheets and reading PDFs from a single canonical render pipeline, handling both traditional images and editor scenes with input snapshotting for reliability.
- **Artifacts Management**: Manages artifact manifests, checksum verification, geometry inspection, and availability checking for both print and reading artifacts.
- **Print Profile Configuration**: Defines versioned print profiles with output specifications, DPI requirements, and supported font families.
- **Reading PDF Generator**: Assembles eight upright pages in explicit reading order from canonical renders with proper metadata.
- **Transport Layer**: Provides secure PDF streaming with integrity verification, audit hooks, and error handling for both artifact types.
- **Download Management**: Serves both artifact types with proper authorization, manifest validation, and filename generation.
- **Image Processor**: Uses sharp to resize, crop, and rotate images to fit panels precisely for traditional image-based generation.
- **Editor Renderer**: Converts editor scenes to SVG, performs text wrapping, applies transformations, and renders to PNG buffers for PDF embedding.
- **Template System**: Manages template creation, element merging, text overrides, and instance generation from templates with database-backed persistence.
- **S3 Utilities**: Provides presigned upload/download URLs and manages uploads/downloads with attempt-scoped prefixes for isolation.
- **Frontend Upload Grid**: Collects 8 images with drag-and-drop for traditional mode, or manages editor scenes for template-based creation.

**Section sources**
- [render-job.ts:17-33](file://src/lib/pdf/render-job.ts#L17-L33)
- [render-job.ts:36-52](file://src/lib/pdf/render-job.ts#L36-L52)
- [render-job.ts:107-124](file://src/lib/pdf/render-job.ts#L107-L124)
- [render-worker.ts:17-32](file://src/workers/render-worker.ts#L17-L32)
- [snapshot.ts:39-60](file://src/lib/pdf/snapshot.ts#L39-L60)
- [generate.ts:10-42](file://src/lib/pdf/generate.ts#L10-L42)
- [artifacts.ts:1-266](file://src/lib/pdf/artifacts.ts#L1-L266)
- [print-profile.ts:1-119](file://src/lib/pdf/print-profile.ts#L1-L119)
- [reading-pdf.ts:1-45](file://src/lib/pdf/reading-pdf.ts#L1-L45)
- [transport.ts:1-152](file://src/lib/pdf/transport.ts#L1-L152)
- [download.ts:1-101](file://src/lib/pdf/download.ts#L1-L101)
- [image-processor.ts:1-30](file://src/lib/pdf/image-processor.ts#L1-L30)
- [editor-render.ts:1-329](file://src/lib/pdf/editor-render.ts#L1-L329)
- [template-types.ts:1-103](file://src/lib/editor/template-types.ts#L1-L103)
- [s3.ts:1-81](file://src/lib/s3.ts#L1-L81)
- [ImageUploader.tsx:1-148](file://src/components/create/ImageUploader.tsx#L1-L148)
- [UploadGrid.tsx:1-115](file://src/components/create/UploadGrid.tsx#L1-L115)

## Architecture Overview
The engine now supports dual-artifact rendering with advanced template capabilities and robust job management:
1. **Traditional Workflow**: User uploads 8 images through the frontend, backend validates and persists entries, enqueues a render job in the queue, background worker processes images, generates both print sheet and reading PDF, and updates submission status.
2. **Template-Based Workflow**: User creates submissions in EDITOR mode, optionally from templates, the system merges template elements with user content, applies text overrides, enqueues a render job, background worker renders SVG scenes, generates dual artifacts with fault tolerance.

```mermaid
sequenceDiagram
participant FE as "Frontend"
participant API as "Submissions API"
participant QM as "Queue Manager"
participant W as "Worker"
participant GEN as "Dual-Artifact Generator"
participant ART as "Artifacts Management"
participant DB as "PostgreSQL"
participant S3 as "S3"
FE->>API : "POST /api/submissions {mode : EDITOR}"
API->>QM : "enqueueInTransaction(submissionId)"
QM->>DB : "Lock submission + create RenderJob"
QM-->>FE : "201 Created {jobId,status}"
par Background Processing
W->>Q : "claimRenderJob()"
Q->>DB : "Atomic UPDATE with FOR UPDATE SKIP LOCKED"
DB-->>W : "Claimed job with lease"
loop Heartbeat (every 20s)
W->>Q : "heartbeat(job)"
Q->>DB : "Extend leaseExpiresAt"
end
W->>GEN : "processRenderJob(job)"
GEN->>DB : "Read frozen inputSnapshot"
alt Template-Based Mode
GEN->>DB : "Fetch template elements by pageLabel"
GEN->>GEN : "Merge template + user scenes<br/>Apply text overrides"
GEN->>GEN : "renderEditorSceneForPanel()"
GEN->>GEN : "SVG rendering + text wrapping"
else Traditional Image Mode
GEN->>S3 : "Download 8 image buffers"
GEN->>GEN : "processImageForPanel() per panel"
GEN->>GEN : "PNG encoding"
end
GEN->>GEN : "Build reading PDF (8 upright pages)"
GEN->>GEN : "Create print sheet (A4 imposition)"
GEN->>ART : "describeArtifact() for both artifacts"
GEN->>S3 : "Upload both artifacts with attempt prefix"
GEN->>ART : "Create artifact manifest"
GEN->>Q : "publishRender(job, artifacts)"
Q->>DB : "Update submission + job status"
end
```

**Diagram sources**
- [render-job.ts:17-33](file://src/lib/pdf/render-job.ts#L17-L33)
- [render-job.ts:36-52](file://src/lib/pdf/render-job.ts#L36-L52)
- [render-job.ts:107-124](file://src/lib/pdf/render-job.ts#L107-L124)
- [render-worker.ts:17-32](file://src/workers/render-worker.ts#L17-L32)
- [route.ts:7-16](file://src/app/api/submissions/[id]/submit/route.ts#L7-L16)
- [generate.ts:10-42](file://src/lib/pdf/generate.ts#L10-L42)
- [artifacts.ts:1-266](file://src/lib/pdf/artifacts.ts#L1-L266)
- [print-profile.ts:1-119](file://src/lib/pdf/print-profile.ts#L1-L119)
- [reading-pdf.ts:1-45](file://src/lib/pdf/reading-pdf.ts#L1-L45)
- [schema.prisma:217-239](file://prisma/schema.prisma#L217-L239)

## Detailed Component Analysis

### Enhanced Dual-Artifact Rendering System
The engine now produces two complementary artifacts from a single render:
- **Print Sheet**: A4 landscape imposition sheet with precise panel coordinates for folding into an 8-page booklet.
- **Reading PDF**: Eight upright 74 × 105 mm pages in explicit reading order for digital consumption.
- **Canonical Renders**: Both artifacts are derived from the same upright page renders, ensuring consistency.
- **Explicit Reading Order**: READING_ORDER constant defines the exact sequence: FRONT_COVER, PAGE_2-7, BACK_COVER.
- **Versioned Profiles**: DEFAULT_PRINT_PROFILE defines output specifications, DPI requirements, and supported features.
- **Manifest Validation**: Each artifact set includes a manifest with checksums, geometry, and metadata for verification.
- **Quality Assurance**: Geometry inspection verifies page counts, dimensions, and embedded content integrity.

```mermaid
flowchart TD
Start(["Submit for Rendering"]) --> Queue["enqueueInTransaction()<br/>Lock submission + capture snapshot"]
Queue --> JobCreated["RenderJob created<br/>status = PROCESSING"]
JobCreated --> Worker{"Worker Available?"}
Worker --> |Yes| Claim["claimRenderJob()<br/>Atomic lock with SKIP LOCKED"]
Worker --> |No| Wait["Poll nextAttemptAt"]
Claim --> Process["processRenderJob()<br/>Load frozen inputSnapshot"]
Process --> Mode{"Mode Check"}
Mode --> |EDITOR| Merge["Merge template + user scenes<br/>Apply text overrides"]
Mode --> |LEGACY| Images["Download 8 image buffers"]
Merge --> Canonical["Render canonical upright pages<br/>in READING_ORDER"]
Images --> Canonical
Canonical --> ReadingPDF["buildReadingPdf()<br/>8 upright pages"]
Canonical --> PrintSheet["Create A4 imposition sheet"]
ReadingPDF --> Describe["describeArtifact()<br/>checksum + geometry"]
PrintSheet --> Describe
Describe --> Upload["Upload both artifacts<br/>with attempt prefix"]
Upload --> Manifest["Create artifact manifest<br/>with descriptors"]
Manifest --> Publish["publishRender()<br/>Update submission + job"]
Publish --> End(["Ready for admin review"])
```

**Diagram sources**
- [render-job.ts:17-33](file://src/lib/pdf/render-job.ts#L17-L33)
- [render-job.ts:36-52](file://src/lib/pdf/render-job.ts#L36-L52)
- [render-job.ts:107-124](file://src/lib/pdf/render-job.ts#L107-L124)
- [generate.ts:10-42](file://src/lib/pdf/generate.ts#L10-L42)
- [artifacts.ts:1-266](file://src/lib/pdf/artifacts.ts#L1-L266)
- [print-profile.ts:1-119](file://src/lib/pdf/print-profile.ts#L1-L119)
- [reading-pdf.ts:1-45](file://src/lib/pdf/reading-pdf.ts#L1-L45)

**Section sources**
- [render-job.ts:17-33](file://src/lib/pdf/render-job.ts#L17-L33)
- [render-job.ts:36-52](file://src/lib/pdf/render-job.ts#L36-L52)
- [render-job.ts:107-124](file://src/lib/pdf/render-job.ts#L107-L124)
- [generate.ts:10-42](file://src/lib/pdf/generate.ts#L10-L42)
- [artifacts.ts:1-266](file://src/lib/pdf/artifacts.ts#L1-L266)
- [print-profile.ts:1-119](file://src/lib/pdf/print-profile.ts#L1-L119)
- [reading-pdf.ts:1-45](file://src/lib/pdf/reading-pdf.ts#L1-L45)
- [layout.ts:1-105](file://src/lib/pdf/layout.ts#L1-L105)
- [constants.ts:1-59](file://src/lib/constants.ts#L1-L59)

### Artifacts Management System
Comprehensive artifacts management with validation and verification:
- **Artifact Descriptors**: Each artifact includes s3Key, bytes, sha256 checksum, contentType, pageCount, and page dimensions.
- **Manifest Schema**: Versioned schema with submission tracking, template information, and dual artifact descriptors.
- **Checksum Verification**: SHA256 hashing ensures artifact integrity during storage and transfer.
- **Geometry Inspection**: PDF parsing validates page count, dimensions, and embedded content.
- **Availability Checking**: Determines which artifacts are available based on manifest validation.
- **Filename Generation**: Deterministic filenames based on title and artifact type.
- **Difference Detection**: Human-readable reports of any discrepancies between expected and actual artifacts.

```mermaid
flowchart TD
A["Generated Artifacts"] --> B["describeArtifact()<br/>inspectPdf()"]
B --> C["sha256(bytes)<br/>checksum calculation"]
C --> D["PDFDocument.load()<br/>geometry inspection"]
D --> E["pageCount + dimensions<br/>+ imageXObjects"]
E --> F["ArtifactDescriptor<br/>with all metadata"]
F --> G["ArtifactManifest<br/>with both descriptors"]
G --> H["verifyArtifact()<br/>integrity check"]
H --> I["Expected vs Actual<br/>difference report"]
I --> J["manifestCoversSubmission()<br/>consistency validation"]
```

**Diagram sources**
- [artifacts.ts:1-266](file://src/lib/pdf/artifacts.ts#L1-L266)

**Section sources**
- [artifacts.ts:1-266](file://src/lib/pdf/artifacts.ts#L1-L266)

### Print Profile Configuration
Versioned print profiles with output specifications:
- **Profile Identity**: Unique ID and version for reproducibility across render snapshots.
- **Output Specifications**: Defines both print-sheet and reading-pdf outputs with dimensions and DPI.
- **Quality Requirements**: Minimum body point size, effective DPI thresholds, and color space specifications.
- **Font Support**: Whitelist of supported font families for AI-generated content.
- **Reading Order**: Explicit constant defining the exact sequence of pages in the reading PDF.
- **Profile Validation**: Runtime checks ensure every page label appears exactly once in reading order.
- **Unit Conversion**: Helper functions for converting between points and scene pixels.

```mermaid
flowchart TD
A["DEFAULT_PRINT_PROFILE"] --> B["id: titchybook-single-sheet-rgb-v2"]
A --> C["version: 2"]
A --> D["description: A4-landscape foldable sheet plus 74 x 105 mm reading pages"]
A --> E["sheet: 297x210mm (A4 landscape)"]
A --> F["readingPage: 74x105mm"]
A --> G["dpi: 300"]
A --> H["minBodyPointSize: 8"]
A --> I["colorSpace: RGB"]
A --> J["renderer: raster"]
A --> K["outputs: print-sheet + reading-pdf"]
K --> L["READING_ORDER constant"]
L --> M["FRONT_COVER, PAGE_2-7, BACK_COVER"]
```

**Diagram sources**
- [print-profile.ts:1-119](file://src/lib/pdf/print-profile.ts#L1-L119)

**Section sources**
- [print-profile.ts:1-119](file://src/lib/pdf/print-profile.ts#L1-L119)

### Reading PDF Generation
Eight upright pages in explicit reading order:
- **Canonical Renders**: Uses the same upright page renders as the print sheet for consistency.
- **Explicit Ordering**: READING_ORDER constant ensures deterministic page sequence regardless of input order.
- **Page Dimensions**: Fixed 74 × 105 mm pages matching the print profile specification.
- **Metadata Application**: Title, author, creator, and producer metadata applied consistently.
- **Image Embedding**: Each page embeds its corresponding PNG render at full page dimensions.
- **Vector Compatibility**: Maintains compatibility with existing vector rendering workflows.

```mermaid
flowchart TD
A["Canonical Upright Pages"] --> B["READING_ORDER iteration"]
B --> C["buildReadingPdf()<br/>create PDFDocument"]
C --> D["addPage(74x105mm)<br/>for each page"]
D --> E["embedPng(page.png)"]
E --> F["drawImage(x:0, y:0,<br/>width:pageWidth, height:pageHeight)"]
F --> G["applyPdfMetadata()<br/>title + author + producer"]
G --> H["Buffer.from(await doc.save())"]
```

**Diagram sources**
- [reading-pdf.ts:1-45](file://src/lib/pdf/reading-pdf.ts#L1-L45)
- [print-profile.ts:1-119](file://src/lib/pdf/print-profile.ts#L1-L119)

**Section sources**
- [reading-pdf.ts:1-45](file://src/lib/pdf/reading-pdf.ts#L1-L45)
- [print-profile.ts:1-119](file://src/lib/pdf/print-profile.ts#L1-L119)

### Enhanced Transport Layer
Secure PDF streaming with integrity verification:
- **HEAD Verification**: Optional HEAD requests to verify file existence and size before streaming.
- **Stream Integrity**: Real-time checksum verification during streaming to ensure data integrity.
- **Audit Hooks**: Callback functions for tracking transfer outcomes and failures.
- **Cancellation Support**: Proper cleanup when client cancels the request.
- **Error Handling**: Specific error codes for missing files, invalid identities, and transfer failures.
- **Chunked Transfer**: Efficient streaming with bounded memory usage and progress reporting.
- **Version Pinning**: Support for pinned S3 versions or ETags for immutable references.

```mermaid
flowchart TD
A["preparePdfTransfer()"] --> B{"method == 'HEAD'?"}
B --> |Yes| C["headS3Object()<br/>verify existence"]
B --> |No| D["openS3Object()<br/>start stream"]
C --> E["return size only"]
D --> F["ReadableStream with async iterator"]
F --> G["hash.update(bytes)<br/>real-time checksum"]
G --> H{"received == size<br/>&& checksum match?"}
H --> |Yes| I["SOURCE_VERIFIED<br/>close stream"]
H --> |No| J["FAILED<br/>cleanup"]
F --> K["request.signal.aborted?"]
K --> |Yes| L["CANCELED<br/>destroy storage"]
K --> |No| M["controller.enqueue(chunk)"]
```

**Diagram sources**
- [transport.ts:1-152](file://src/lib/pdf/transport.ts#L1-L152)

**Section sources**
- [transport.ts:1-152](file://src/lib/pdf/transport.ts#L1-L152)

### Enhanced Download Management
Dual artifact serving with proper authorization:
- **Query Validation**: Strict validation of kind parameter (print/reading) and disposition options.
- **Authorization Checks**: User ownership verification and approval status validation.
- **Manifest Validation**: Ensures downloaded artifacts match their published records.
- **Artifact Selection**: Chooses correct S3 key based on requested artifact type.
- **Filename Generation**: Deterministic filenames based on title and artifact type.
- **Error Responses**: HTML error pages for browser compatibility with JSON for API calls.
- **Header Management**: Proper cache control, security headers, and content-type settings.

```mermaid
flowchart TD
A["submissionPdfResponse()"] --> B["options(request)<br/>validate kind + disposition"]
B --> C["prisma.submission.findUnique()<br/>select required fields"]
C --> D{"submission exists?"}
D --> |No| E["404 - book not found"]
D --> |Yes| F{"user authorized?"}
F --> |No| G["403 - access denied"]
F --> |Yes| H{"status == APPROVED?"}
H --> |No| I["403 - not approved"]
H --> |Yes| J["key = kind === 'print' ? pdfS3Key : readingPdfS3Key"]
J --> K{"key exists?"}
K --> |No| L["409 - artifact unavailable"]
K --> |Yes| M["parseArtifactManifest()<br/>validate consistency"]
M --> N["preparePdfTransfer()<br/>secure streaming"]
N --> O["NextResponse with headers"]
```

**Diagram sources**
- [download.ts:1-101](file://src/lib/pdf/download.ts#L1-L101)
- [artifacts.ts:1-266](file://src/lib/pdf/artifacts.ts#L1-L266)

**Section sources**
- [download.ts:1-101](file://src/lib/pdf/download.ts#L1-L101)
- [artifacts.ts:1-266](file://src/lib/pdf/artifacts.ts#L1-L266)

### Database Retrieval and Enhanced Submission Lifecycle
Enhanced lifecycle supporting dual artifacts with robust job management:
- **Dual Artifact Storage**: Submissions now store both pdfS3Key and readingPdfS3Key fields.
- **Manifest Persistence**: Complete artifact manifests stored in database for validation and auditing.
- **Preview Generation**: Automatic preview thumbnails generated for each page in reading order.
- **Status Management**: Enhanced status tracking with dual artifact completion requirements.
- **Template Integration**: Template instances track both print and reading artifact keys.
- **Regeneration Support**: Users can regenerate either or both artifacts via dedicated endpoints.
- **Job Deduplication**: Concurrent enqueue requests return the same jobId, preventing duplicate processing.

```mermaid
flowchart TD
Start(["Create Submission"]) --> Mode{"Submission Mode"}
Mode --> |IMAGE| ValidateImages["Validate 8 unique page labels<br/>and orders 0..7"]
Mode --> |EDITOR| CreatePages["Create empty editor pages<br/>with scene metadata"]
ValidateImages --> PersistImages["Persist images in DB"]
CreatePages --> PersistEditor["Persist pages with empty scenes"]
PersistImages --> Enqueue["enqueueInTransaction()<br/>capture snapshot"]
PersistEditor --> Enqueue
Enqueue --> JobCreated["RenderJob created<br/>status = PROCESSING"]
JobCreated --> Worker{"Worker Claims Job"}
Worker --> |Yes| Process["processRenderJob()<br/>load frozen input"]
Worker --> |No| Wait["Wait for due time"]
Process --> Gen["Generate dual artifacts:<br/>reading PDF + print sheet"]
Gen --> Success{"Both artifacts valid?"}
Success --> |Yes| Complete["publishRender()<br/>status = PENDING<br/>store both keys + manifest"]
Success --> |No| Retry{"Attempts < max?"}
Retry --> |Yes| Delay["Set nextAttemptAt<br/>status = QUEUED"]
Retry --> |No| Fail["status = FAILED"]
Complete --> End(["Ready for admin review"])
Fail --> End
Delay --> Wait
```

**Diagram sources**
- [render-job.ts:17-33](file://src/lib/pdf/render-job.ts#L17-L33)
- [render-job.ts:81-94](file://src/lib/pdf/render-job.ts#L81-L94)
- [render-job.ts:107-124](file://src/lib/pdf/render-job.ts#L107-L124)
- [route.ts:7-16](file://src/app/api/submissions/[id]/submit/route.ts#L7-L16)

**Section sources**
- [render-job.ts:17-33](file://src/lib/pdf/render-job.ts#L17-L33)
- [render-job.ts:81-94](file://src/lib/pdf/render-job.ts#L81-L94)
- [render-job.ts:107-124](file://src/lib/pdf/render-job.ts#L107-L124)
- [route.ts:7-16](file://src/app/api/submissions/[id]/submit/route.ts#L7-L16)
- [route.ts:57-92](file://src/app/api/submissions/route.ts#L57-L92)
- [route.ts:46-80](file://src/app/api/submissions/from-template/route.ts#L46-L80)
- [generate.ts:36-305](file://src/lib/pdf/generate.ts#L36-L305)

### Quality Settings, Compression, and Print-Ready Specifications
Enhanced quality management for dual artifacts with job isolation:
- **Print Sheet Quality**:
  - A4 landscape page size with precise panel coordinates in millimeters.
  - Target DPI maintained at 300 for professional printing.
  - Back cover branding uses solid color fills for consistent appearance.
  - Panel positioning accounts for pdf-lib's bottom-left origin coordinate system.
- **Reading PDF Quality**:
  - Fixed 74 × 105 mm page dimensions for optimal reading experience.
  - Upright orientation ensures natural reading flow without rotation.
  - Consistent metadata application across all pages.
  - Reading pages are embedded as raster PNGs, so text and other elements are rasterized (not scalable vectors) at the fixed DPI.
- **Dual Artifact Consistency**:
  - Both artifacts derived from identical canonical page renders.
  - Shared asset buffers prevent inconsistencies between outputs.
  - Unified preview generation from reading order renders.
  - Coordinated upload and manifest creation for atomic publication.
- **Template Quality**:
  - Template elements stored as JSON for consistent rendering.
  - Text overrides preserve template styling while allowing content customization.
  - Frozen snapshots ensure consistent quality across retries.
- **Job Isolation**:
  - Each job operates on frozen input snapshots, ensuring consistent quality.
  - Attempt-scoped S3 keys prevent output conflicts between retry attempts.
  - Separate artifact descriptors enable independent verification.

**Section sources**
- [render-job.ts:114-118](file://src/lib/pdf/render-job.ts#L114-L118)
- [image-processor.ts:9-29](file://src/lib/pdf/image-processor.ts#L9-L29)
- [editor-render.ts:126-170](file://src/lib/pdf/editor-render.ts#L126-170)
- [generate.ts:223-277](file://src/lib/pdf/generate.ts#L223-L277)
- [layout.ts:16](file://src/lib/pdf/layout.ts#L16)
- [print-profile.ts:1-119](file://src/lib/pdf/print-profile.ts#L1-L119)
- [reading-pdf.ts:1-45](file://src/lib/pdf/reading-pdf.ts#L1-L45)

### Metadata, Security, and Download Management
Enhanced metadata and security features with job isolation:
- **Dual Artifact Metadata**:
  - Print sheets include foldable print sheet designation in title.
  - Reading PDFs include reading copy designation in title.
  - Producer metadata includes print profile ID and DPI information.
  - Author and creator fields consistently set to Titchybooks.
- **Artifact Manifest Security**:
  - SHA256 checksums ensure artifact integrity during storage and transfer.
  - Manifest validation prevents tampering with artifact records.
  - Submission revision tracking ensures manifest consistency.
  - Template versioning maintains audit trail for generated artifacts.
- **Download Security**:
  - Authorization enforced on all protected endpoints.
  - Approval status validation before artifact access.
  - Presigned URLs with short expiration windows for uploads.
  - Secure streaming with integrity verification for downloads.
- **Download Management**:
  - Dual artifact support with separate download endpoints.
  - Manifest validation ensures artifact consistency.
  - Error handling provides user-friendly messages for failed transfers.
  - Filename generation creates readable, deterministic names.

**Section sources**
- [render-job.ts:117-118](file://src/lib/pdf/render-job.ts#L117-L118)
- [route.ts:1-38](file://src/app/api/upload/presign/route.ts#L1-L38)
- [route.ts:14-17](file://src/app/api/submissions/from-template/route.ts#L14-L17)
- [s3.ts:18-36](file://src/lib/s3.ts#L18-L36)
- [s3.ts:75-80](file://src/lib/s3.ts#L75-L80)
- [snapshot.ts:43-47](file://src/lib/pdf/snapshot.ts#L43-L47)
- [artifacts.ts:1-266](file://src/lib/pdf/artifacts.ts#L1-L266)
- [download.ts:1-101](file://src/lib/pdf/download.ts#L1-L101)

### Examples: Template Customization and Layout Modifications
Enhanced customization options for dual artifacts with job isolation:
- **Template Creation**:
  - Create reusable templates with predefined layouts and elements.
  - Support for text placeholders and customizable content areas.
  - Template approval workflow for quality control.
  - Dual artifact generation from single template definition.
- **Template Merging**:
  - Automatic merging of template elements with user content.
  - Text override system for dynamic content personalization.
  - Layer separation between template and user elements.
  - Frozen snapshots ensure consistent merging results.
- **Layout Modifications**:
  - Update panel widths, heights, and positions in the layout module.
  - Ensure mm-to-points conversion remains consistent across both workflows.
  - Template elements adapt to different panel configurations.
  - Reading order constant controls page sequencing in reading PDF.
- **Multi-page Booklets**:
  - Extend the generator to create multiple pages and arrange panels accordingly.
  - Support for complex page arrangements beyond the standard 8-panel layout.
  - Template elements can be reused across different booklet formats.
  - Dual artifact generation maintains consistency across formats.
- **Job Management**:
  - Configure retry delays and maximum attempts for different workloads.
  - Monitor job progress through status endpoints with attempt tracking.
  - Handle graceful worker shutdown with lease expiration recovery.
  - Dual artifact validation ensures both outputs meet quality standards.

**Section sources**
- [render-job.ts:14](file://src/lib/pdf/render-job.ts#L14)
- [render-job.ts:81-94](file://src/lib/pdf/render-job.ts#L81-L94)
- [generate.ts:66-103](file://src/lib/pdf/generate.ts#L66-L103)
- [template-types.ts:95-102](file://src/lib/editor/template-types.ts#L95-L102)
- [layout.ts:29-104](file://src/lib/pdf/layout.ts#L29-L104)
- [print-profile.ts:1-119](file://src/lib/pdf/print-profile.ts#L1-L119)
- [artifacts.ts:1-266](file://src/lib/pdf/artifacts.ts#L1-L266)

## Dependency Analysis
Enhanced external libraries and their roles with dual-artifact management:
- **pdf-lib**: PDF creation, embedding images, drawing, and saving for both artifact types.
- **sharp**: Image resizing, cropping, rotation, and SVG rendering for dual outputs.
- **AWS SDK**: S3 operations for uploads, downloads, and presigned URLs with version pinning.
- **Prisma**: Database access for submissions, images, pages, template elements, template instances, and render jobs with dual artifact fields.
- **Zod**: Validation of submission payloads, editor schemas, render snapshots, and artifact manifests.
- **next-auth**: Authentication enforcement on protected endpoints.
- **Template System**: Editor schema validation, template management utilities, and database integration.
- **Node.js Timers**: Sleep functions for worker polling and heartbeat intervals.
- **Crypto**: UUID generation for job claim tokens and SHA256 hashing for artifact verification.

```mermaid
graph LR
WORKER["render-worker.ts"] --> QUEUE["render-job.ts"]
QUEUE --> SNAPSHOT["snapshot.ts"]
QUEUE --> PRISMA["prisma.ts"]
QUEUE --> SUBSTORE["submission-store.ts"]
QUEUE --> GENERATE["generate.ts"]
GENERATE --> PDFLIB["pdf-lib"]
GENERATE --> SHARP["sharp"]
GENERATE --> S3UTIL["s3.ts"]
GENERATE --> LAYOUT["layout.ts"]
GENERATE --> IMGPROC["image-processor.ts"]
GENERATE --> EDITREND["editor-render.ts"]
GENERATE --> ARTIFACTS["artifacts.ts"]
GENERATE --> PRINTPROFILE["print-profile.ts"]
GENERATE --> READINGPDF["reading-pdf.ts"]
IMGPROC --> SHARP
EDITREND --> SHARP
TEMPLATES["template-types.ts"] --> GENERATE
SCHEMA["schema.ts"] --> EDITREND
SUBAPI["submissions/route.ts"] --> QUEUE
FROMTEMPLATE["from-template/route.ts"] --> TEMPLATES
PRESIGN["upload/presign/route.ts"] --> S3UTIL
DOWNLOAD["download.ts"] --> TRANSPORT["transport.ts"]
DOWNLOAD --> ARTIFACTS
FE["UploadGrid.tsx / ImageUploader.tsx"] --> SUBAPI
```

**Diagram sources**
- [render-worker.ts:1-33](file://src/workers/render-worker.ts#L1-L33)
- [render-job.ts:1-141](file://src/lib/pdf/render-job.ts#L1-L141)
- [snapshot.ts:1-61](file://src/lib/pdf/snapshot.ts#L1-L61)
- [generate.ts:1-159](file://src/lib/pdf/generate.ts#L1-L159)
- [image-processor.ts:1-30](file://src/lib/pdf/image-processor.ts#L1-L30)
- [editor-render.ts:1-329](file://src/lib/pdf/editor-render.ts#L1-L329)
- [layout.ts:1-105](file://src/lib/pdf/layout.ts#L1-L105)
- [route.ts:1-147](file://src/app/api/submissions/route.ts#L1-L147)
- [route.ts:1-100](file://src/app/api/submissions/from-template/route.ts#L1-L100)
- [route.ts:1-38](file://src/app/api/upload/presign/route.ts#L1-L38)
- [s3.ts:1-81](file://src/lib/s3.ts#L1-L81)
- [prisma.ts:1-10](file://src/lib/prisma.ts#L1-L10)
- [template-types.ts:1-103](file://src/lib/editor/template-types.ts#L1-L103)
- [schema.ts:1-116](file://src/lib/editor/schema.ts#L1-L116)
- [package.json:11-24](file://package.json#L11-L24)
- [artifacts.ts:1-266](file://src/lib/pdf/artifacts.ts#L1-L266)
- [print-profile.ts:1-119](file://src/lib/pdf/print-profile.ts#L1-L119)
- [reading-pdf.ts:1-45](file://src/lib/pdf/reading-pdf.ts#L1-L45)
- [transport.ts:1-152](file://src/lib/pdf/transport.ts#L1-L152)
- [download.ts:1-101](file://src/lib/pdf/download.ts#L1-L101)

**Section sources**
- [render-worker.ts:1-33](file://src/workers/render-worker.ts#L1-L33)
- [render-job.ts:1-141](file://src/lib/pdf/render-job.ts#L1-L141)
- [snapshot.ts:1-61](file://src/lib/pdf/snapshot.ts#L1-L61)
- [generate.ts:1-159](file://src/lib/pdf/generate.ts#L1-L159)
- [image-processor.ts:1-30](file://src/lib/pdf/image-processor.ts#L1-L30)
- [editor-render.ts:1-329](file://src/lib/pdf/editor-render.ts#L1-L329)
- [layout.ts:1-105](file://src/lib/pdf/layout.ts#L1-L105)
- [route.ts:1-147](file://src/app/api/submissions/route.ts#L1-L147)
- [route.ts:1-100](file://src/app/api/submissions/from-template/route.ts#L1-L100)
- [route.ts:1-38](file://src/app/api/upload/presign/route.ts#L1-L38)
- [s3.ts:1-81](file://src/lib/s3.ts#L1-L81)
- [prisma.ts:1-10](file://src/lib/prisma.ts#L1-L10)
- [template-types.ts:1-103](file://src/lib/editor/template-types.ts#L1-L103)
- [schema.ts:1-116](file://src/lib/editor/schema.ts#L1-L116)
- [package.json:11-24](file://package.json#L11-L24)
- [artifacts.ts:1-266](file://src/lib/pdf/artifacts.ts#L1-L266)
- [print-profile.ts:1-119](file://src/lib/pdf/print-profile.ts#L1-L119)
- [reading-pdf.ts:1-45](file://src/lib/pdf/reading-pdf.ts#L1-L45)
- [transport.ts:1-152](file://src/lib/pdf/transport.ts#L1-L152)
- [download.ts:1-101](file://src/lib/pdf/download.ts#L1-L101)

## Performance Considerations
Enhanced performance optimizations for dual-artifact generation with job management:
- **Concurrency**:
  - Parallel downloads and processing of images/assets reduce total generation time.
  - Concurrent template element fetching and scene merging improve scalability.
  - Template elements are cached per submission to avoid repeated database queries.
  - Multiple workers can claim jobs concurrently without duplication using SKIP LOCKED.
  - Dual artifact generation processes both outputs concurrently where possible.
- **Memory Management**:
  - Stream S3 downloads and avoid holding multiple large buffers in memory longer than necessary.
  - Dispose of intermediate image buffers promptly after embedding.
  - SVG rendering optimized with efficient string building and minimal DOM operations.
  - Template element parsing and caching reduces memory footprint.
  - Sequential panel processing bounds peak raster memory usage.
  - Dual artifact generation shares asset buffers to minimize memory duplication.
- **Scaling**:
  - Offload PDF generation to background workers or serverless functions to avoid blocking API responses.
  - Consider pagination for very large batches and incremental processing.
  - Template caching for frequently used template elements.
  - Database indexing on templateId and pageLabel for fast template element retrieval.
  - Horizontal scaling supported through lease-based job distribution.
  - Dual artifact generation scales independently for each output type.
- **Caching**:
  - Cache processed images if regeneration frequency is high and inputs are stable.
  - Cache SVG render results for identical scenes to reduce computation.
  - Cache template elements per submission to avoid repeated parsing.
  - Input snapshots eliminate redundant data capture across retries.
  - Canonical page renders cached for reuse in both print and reading outputs.
- **I/O Optimization**:
  - Use presigned URLs to shift upload/download off the application server.
  - Batch template element queries to minimize database round trips.
  - Efficient asset loading and caching for template images.
  - Attempt-scoped S3 keys prevent output conflicts.
  - Streaming transfers reduce memory pressure for large PDFs.
- **Template Efficiency**:
  - Pre-parse template elements once per submission rather than on-demand.
  - Use efficient data structures (Maps) for scene lookups and asset management.
  - Template element ordering preserved for consistent rendering.
  - Frozen snapshots ensure consistent template merging across retries.
  - Shared canonical renders optimize dual artifact generation.
- **Job Management**:
  - Exponential backoff reduces database load during retry storms.
  - Lease-based locking prevents duplicate processing across workers.
  - Heartbeat mechanism extends leases for long-running jobs.
  - Graceful worker shutdown allows job recovery through lease expiration.
  - Dual artifact validation ensures both outputs complete successfully.

## Troubleshooting Guide
Enhanced troubleshooting for dual-mode operation with job management:
- **Unauthorized Access**:
  - Ensure authentication is present on all protected endpoints.
  - Verify user permissions for template access and editing.
  - Check template approval status for template-based submissions.
  - Validate artifact manifest consistency for download requests.
- **Missing Content**:
  - Traditional mode: Generator throws if any panel lacks an associated image.
  - Editor mode: Generator throws if merged scene is missing for any panel.
  - Template mode: Verify template elements exist and are properly ordered.
  - Template instances: Ensure templateId references valid approved templates.
  - Job failures: Check RenderJob errorMessage field for detailed failure reasons.
  - Dual artifacts: Verify both print sheet and reading PDF were generated successfully.
- **Large Files**:
  - Enforce client-side size limits and server-side validation.
  - Images exceeding the limit are rejected in traditional mode.
  - Monitor SVG complexity in editor mode to prevent excessive memory usage.
  - Template elements should be validated to prevent oversized JSON payloads.
  - Input snapshots capture resource constraints at enqueue time.
  - Dual artifact generation may exceed memory limits for very large books.
- **PDF Generation Failures**:
  - Inspect logs for errors during S3 operations, image processing, or PDF save.
  - Confirm AWS credentials and bucket permissions.
  - Check template parsing errors and scene validation failures.
  - Verify template element JSON integrity and editor schema compliance.
  - Monitor job attempts and retry delays for persistent issues.
  - Validate artifact manifests for consistency and completeness.
- **Template Issues**:
  - Verify template status is APPROVED and accessible.
  - Ensure template elements are properly ordered and formatted.
  - Check text override compatibility with template element types.
  - Validate template element JSON structure and element schemas.
  - Input snapshots freeze template state at enqueue time.
  - Reading order constant must include all page labels exactly once.
- **Editor Scene Problems**:
  - Validate scene JSON structure and element schemas.
  - Check asset availability and accessibility for image elements.
  - Monitor font rendering and text wrapping calculations.
  - Ensure templateTextOverrides keys match template element IDs.
  - Frozen snapshots prevent race conditions during scene edits.
  - Canonical renders must be consistent for both artifact types.
- **Job Management Issues**:
  - Check RenderJob status transitions: QUEUED → PROCESSING → COMPLETED/FAILED.
  - Verify lease expiration and heartbeat functionality for long-running jobs.
  - Monitor worker health and connection stability.
  - Investigate stuck jobs with expired leases or failed heartbeats.
  - Review retry logic and exponential backoff configuration.
  - Validate dual artifact completion requirements.
- **Artifact Verification Failures**:
  - Check SHA256 checksums match between manifest and stored artifacts.
  - Verify page counts and dimensions match expected geometry.
  - Ensure image XObjects are properly embedded in both artifacts.
  - Validate artifact availability based on manifest consistency.
  - Monitor transfer integrity during download streaming.

**Section sources**
- [render-job.ts:81-94](file://src/lib/pdf/render-job.ts#L81-L94)
- [render-job.ts:107-124](file://src/lib/pdf/render-job.ts#L107-L124)
- [render-worker.ts:17-32](file://src/workers/render-worker.ts#L17-L32)
- [route.ts:7-16](file://src/app/api/submissions/[id]/submit/route.ts#L7-L16)
- [snapshot.ts:33-36](file://src/lib/pdf/snapshot.ts#L33-L36)
- [schema.prisma:217-239](file://prisma/schema.prisma#L217-L239)
- [artifacts.ts:1-266](file://src/lib/pdf/artifacts.ts#L1-L266)
- [print-profile.ts:1-119](file://src/lib/pdf/print-profile.ts#L1-L119)
- [download.ts:1-101](file://src/lib/pdf/download.ts#L1-L101)

## Conclusion
The enhanced PDF generation engine now provides a comprehensive solution supporting both traditional image-based and advanced template-based workflows with robust, distributed job management and dual-artifact rendering. The addition of sophisticated template merging, text override capabilities, SVG rendering, and a durable render job queue significantly expands the system's flexibility and reliability. By leveraging transaction-safe queuing, lease-based locking, heartbeat monitoring, exponential backoff retry logic, and input snapshotting, it scales effectively across multiple workers while maintaining high-quality output suitable for professional printing. The dual-artifact architecture provides both print-ready imposition sheets and reader-friendly sequential PDFs from a single canonical render pipeline, making the system adaptable to various use cases and skill levels. The artifacts management system ensures integrity verification, geometry validation, and consistent metadata across both output types, while the enhanced transport layer provides secure streaming with audit hooks for reliable delivery.

## Appendices

### Appendix A: End-to-End Workflow Summary
Enhanced workflow covering both traditional and template-based modes with dual-artifact generation and job management:
- **Traditional Mode**: Frontend uploads 8 images with drag-and-drop, backend validates and persists entries, enqueues render job in queue, background worker processes images, composes both print sheet and reading PDF, uploads to S3, and updates submission status.
- **Template Mode**: Frontend creates submissions in EDITOR mode, backend validates and persists empty pages, enqueues render job with frozen input snapshot, background worker merges template elements, applies text overrides, renders SVG scenes, completes dual artifact generation, and updates submission status.
- **Template Instance Creation**: Users can create instances from approved templates, with automatic merging of template elements and user content, supporting text overrides and customizations with job isolation.
- **Template Management**: Templates are stored with pageLabel grouping, approval workflow, and versioning for auditability with frozen snapshots ensuring consistency.
- **Dual Artifact Generation**: Single canonical render pipeline produces both print sheet (A4 imposition) and reading PDF (8 upright pages) with shared assets and coordinated manifest creation.
- **Artifacts Management**: Comprehensive manifest system with checksum verification, geometry inspection, and availability checking for both artifact types.
- **Job Lifecycle**: Submit → Enqueue → Claim → Process → Publish/Fail → Complete, with automatic retry and recovery mechanisms.
- **Worker Coordination**: Multiple workers can safely claim and process jobs concurrently using lease-based locking and heartbeat monitoring.
- **Download Management**: Secure streaming with integrity verification, authorization checks, and manifest validation for both artifact types.

**Section sources**
- [UploadGrid.tsx:42-76](file://src/components/create/UploadGrid.tsx#L42-L76)
- [render-job.ts:17-33](file://src/lib/pdf/render-job.ts#L17-L33)
- [render-job.ts:36-52](file://src/lib/pdf/render-job.ts#L36-L52)
- [render-job.ts:107-124](file://src/lib/pdf/render-job.ts#L107-L124)
- [render-worker.ts:17-32](file://src/workers/render-worker.ts#L17-L32)
- [route.ts:7-16](file://src/app/api/submissions/[id]/submit/route.ts#L7-L16)
- [route.ts:57-92](file://src/app/api/submissions/route.ts#L57-L92)
- [route.ts:46-80](file://src/app/api/submissions/from-template/route.ts#L46-L80)
- [generate.ts:10-42](file://src/lib/pdf/generate.ts#L10-L42)
- [artifacts.ts:1-266](file://src/lib/pdf/artifacts.ts#L1-L266)
- [print-profile.ts:1-119](file://src/lib/pdf/print-profile.ts#L1-L119)
- [reading-pdf.ts:1-45](file://src/lib/pdf/reading-pdf.ts#L1-L45)
- [transport.ts:1-152](file://src/lib/pdf/transport.ts#L1-L152)
- [download.ts:1-101](file://src/lib/pdf/download.ts#L1-L101)
- [snapshot.ts:39-60](file://src/lib/pdf/snapshot.ts#L39-L60)