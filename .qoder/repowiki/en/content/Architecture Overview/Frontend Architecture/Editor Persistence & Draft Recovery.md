# Editor Persistence & Draft Recovery

<cite>
**Referenced Files in This Document**
- [persistence.ts](file://src/lib/editor/persistence.ts)
- [EditorWorkspace.tsx](file://src/components/editor/EditorWorkspace.tsx)
- [EditorCanvas.tsx](file://src/components/editor/EditorCanvas.tsx)
- [PageFilmstrip.tsx](file://src/components/editor/PageFilmstrip.tsx)
- [BookletPreview.tsx](file://src/components/editor/BookletPreview.tsx)
- [GuidedCanvasText.tsx](file://src/components/editor/GuidedCanvasText.tsx)
- [submission-store.ts](file://src/lib/editor/submission-store.ts)
- [route.ts (submissions)](file://src/app/api/submissions/route.ts)
- [route.ts (submission by id)](file://src/app/api/submissions/[id]/route.ts)
- [route.ts (page save/load)](file://src/app/api/submissions/[id]/pages/[pageLabel]/route.ts)
- [route.ts (duplicate)](file://src/app/api/submissions/[id]/duplicate/route.ts)
- [schema.ts](file://src/lib/editor/schema.ts)
- [validation.ts](file://src/lib/editor/validation.ts)
- [design.ts](file://src/lib/editor/design.ts)
- [references.ts](file://src/lib/assets/references.ts)
- [render-job.ts](file://src/lib/pdf/render-job.ts)
- [render-worker.ts](file://src/workers/render-worker.ts)
- [RenderProgress.tsx](file://src/components/submissions/RenderProgress.tsx)
- [ContinueEditingButton.tsx](file://src/components/dashboard/ContinueEditingButton.tsx)
- [history.ts](file://src/lib/editor/history.ts)
- [persistence.test.ts](file://tests/unit/persistence.test.ts)
- [editor.spec.ts](file://tests/browser/editor.spec.ts)
- [submission-duplicate.test.ts](file://tests/integration/submission-duplicate.test.ts)
</cite>

## Update Summary
**Changes Made**
- Updated editor architecture to reflect substantial rebuild as page-by-page workspace with swipe navigation, filmstrip view, and booklet preview capabilities
- Enhanced text editing documentation with inline canvas text editing allowing users to double-click text boxes for direct editing with proper undo/redo handling and template override support
- Added new components: PageFilmstrip for horizontal page navigation, BookletPreview for whole-book overview, GuidedCanvasText for typography rendering
- Updated persistence layer to support inline draft text editing with separate commit workflow
- Enhanced EditorCanvas with swipe gesture navigation between pages and comprehensive text editing capabilities
- Improved error handling section with enhanced Prisma error logging and diagnostic capabilities
- Updated submission store error response functionality with intelligent error detection
- **Updated**: Duplicate-as-draft functionality received significant improvements to handle stale template overrides, allowing copies to repair stale text without rejection
- **Updated**: Scene assets validated against only template slot IDs rather than merging source template during duplication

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
This document explains how the editor persists drafts and recovers unsaved changes across reloads, tabs, and network failures. The system has undergone a substantial rebuild featuring a page-by-page workspace with swipe navigation, filmstrip view, and booklet preview capabilities. It covers the client-side persistence layer, server-side revision control, background rendering jobs, UI recovery flows that keep user work safe and consistent, and enhanced text editing with inline canvas text editing allowing users to double-click text boxes for direct editing with proper undo/redo handling and template override support.

## Project Structure
The editor persistence system spans three layers with enhanced UI components:
- Client persistence and recovery: local storage-backed draft state with optimistic updates, coalesced saves, and inline text editing support.
- Server-side submission store: validated, versioned writes to Submission and SubmissionPage records with enhanced error handling.
- Background rendering pipeline: durable job queue for export and status polling.
- **New**: Page-by-page workspace with swipe navigation, filmstrip view, and booklet preview capabilities.

```mermaid
graph TB
subgraph "Client"
EW["EditorWorkspace.tsx"]
EC["EditorCanvas.tsx<br/>Inline Text Editing"]
PF["PageFilmstrip.tsx<br/>Swipe Navigation"]
BP["BookletPreview.tsx<br/>Whole Book View"]
DP["DraftPersistence<br/>persistence.ts"]
LS["localStorage"]
HM["History Management<br/>history.ts"]
end
subgraph "Server API"
SPOST["POST /api/submissions"]
SG["GET /api/submissions/:id"]
SPATCH["PATCH /api/submissions/:id"]
SPUT["PUT /api/submissions/:id/pages/:label"]
SDUP["POST /api/submissions/:id/duplicate"]
ERH["Enhanced Error Handling"]
end
subgraph "Database"
DB_SUB["Submission"]
DB_PAGE["SubmissionPage"]
DB_JOB["RenderJob"]
end
subgraph "Background"
WKR["render-worker.ts"]
RJOB["render-job.ts"]
end
EW --> EC
EW --> PF
EW --> BP
EW --> DP
EW --> HM
DP --> LS
DP --> SPUT
DP --> SPATCH
EW --> SG
EW --> SDUP
SPOST --> DB_SUB
SG --> DB_SUB
SG --> DB_PAGE
SPATCH --> DB_SUB
SPUT --> DB_PAGE
SDUP --> DB_SUB
ERH --> DB_SUB
ERH --> DB_PAGE
RJOB --> DB_JOB
WKR --> RJOB
```

**Diagram sources**
- [EditorWorkspace.tsx:316-800](file://src/components/editor/EditorWorkspace.tsx#L316-L800)
- [EditorCanvas.tsx:1031-1484](file://src/components/editor/EditorCanvas.tsx#L1031-L1484)
- [PageFilmstrip.tsx:23-133](file://src/components/editor/PageFilmstrip.tsx#L23-L133)
- [BookletPreview.tsx:31-238](file://src/components/editor/BookletPreview.tsx#L31-L238)
- [persistence.ts:19-139](file://src/lib/editor/persistence.ts#L19-L139)
- [history.ts:1-10](file://src/lib/editor/history.ts#L1-L10)
- [route.ts (submissions):52-148](file://src/app/api/submissions/route.ts#L52-L148)
- [route.ts (submission by id):18-160](file://src/app/api/submissions/[id]/route.ts#L18-L160)
- [route.ts (page save/load):11-42](file://src/app/api/submissions/[id]/pages/[pageLabel]/route.ts#L11-L42)
- [route.ts (duplicate):1-43](file://src/app/api/submissions/[id]/duplicate/route.ts#L1-L43)
- [submission-store.ts:14-30](file://src/lib/editor/submission-store.ts#L14-L30)
- [render-job.ts:21-86](file://src/lib/pdf/render-job.ts#L21-L86)
- [render-worker.ts:1-32](file://src/workers/render-worker.ts#L1-L32)

**Section sources**
- [EditorWorkspace.tsx:316-800](file://src/components/editor/EditorWorkspace.tsx#L316-L800)
- [EditorCanvas.tsx:1031-1484](file://src/components/editor/EditorCanvas.tsx#L1031-L1484)
- [PageFilmstrip.tsx:23-133](file://src/components/editor/PageFilmstrip.tsx#L23-L133)
- [BookletPreview.tsx:31-238](file://src/components/editor/BookletPreview.tsx#L31-L238)
- [persistence.ts:19-139](file://src/lib/editor/persistence.ts#L19-L139)
- [history.ts:1-10](file://src/lib/editor/history.ts#L1-L10)
- [route.ts (submissions):52-148](file://src/app/api/submissions/route.ts#L52-L148)
- [route.ts (submission by id):18-160](file://src/app/api/submissions/[id]/route.ts#L18-L160)
- [route.ts (page save/load):11-42](file://src/app/api/submissions/[id]/pages/[pageLabel]/route.ts#L11-L42)
- [route.ts (duplicate):1-43](file://src/app/api/submissions/[id]/duplicate/route.ts#L1-L43)
- [submission-store.ts:14-30](file://src/lib/editor/submission-store.ts#L14-L30)
- [render-job.ts:21-86](file://src/lib/pdf/render-job.ts#L21-L86)
- [render-worker.ts:1-32](file://src/workers/render-worker.ts#L1-L32)

## Core Components
- DraftPersistence: Tracks per-part edits (title and each page), persists unsaved parts to localStorage, and coalesces concurrent saves with revision tracking. Now supports inline text editing with separate commit workflow.
- EditorWorkspace: Orchestrates loading a submission, merging template elements, wiring autosave, handling beforeunload, and offering recovery prompts. Manages the new page-by-page workspace with swipe navigation.
- EditorCanvas: Provides interactive canvas with inline text editing, swipe gestures for page navigation, image cropping, and element manipulation. Supports both guided typography and standard text editing.
- PageFilmstrip: Horizontal strip of all eight booklet pages with thumbnails, element counts, and swipe-enabled navigation.
- BookletPreview: Whole-book overview dialog showing all eight pages in reading order with click-to-jump functionality.
- History Management: Provides undo/redo functionality with efficient snapshot management.
- Submission Store: Validates scenes, enforces editability and revisions, safely updates Submission and SubmissionPage rows with enhanced error handling. Includes improved duplicate-as-draft functionality that handles stale template overrides gracefully.
- Render Pipeline: Enqueues render jobs, claims them in workers, publishes results, and exposes status endpoints for UI polling.

**Section sources**
- [persistence.ts:19-139](file://src/lib/editor/persistence.ts#L19-L139)
- [EditorWorkspace.tsx:316-800](file://src/components/editor/EditorWorkspace.tsx#L316-L800)
- [EditorCanvas.tsx:1031-1484](file://src/components/editor/EditorCanvas.tsx#L1031-L1484)
- [PageFilmstrip.tsx:23-133](file://src/components/editor/PageFilmstrip.tsx#L23-L133)
- [BookletPreview.tsx:31-238](file://src/components/editor/BookletPreview.tsx#L31-L238)
- [history.ts:1-10](file://src/lib/editor/history.ts#L1-L10)
- [submission-store.ts:25-147](file://src/lib/editor/submission-store.ts#L25-L147)
- [render-job.ts:21-86](file://src/lib/pdf/render-job.ts#L21-L86)

## Architecture Overview
The editor uses optimistic client state with robust recovery and enhanced UI interactions:
- Edits update local state immediately and are debounced into flush calls.
- Each part carries a revision; the server rejects stale writes and returns the current revision so the client can reconcile.
- Unsaved edits survive tab crashes via localStorage recovery entries scoped by user and submission.
- On reload, the editor offers to restore local recovery data if present.
- Rendering is decoupled into durable jobs with retry and lease fencing.
- **New**: Swipe gesture navigation allows users to navigate between pages using touch gestures on the canvas.
- **New**: Inline text editing enables users to double-click text boxes for direct editing with proper undo/redo handling.
- **New**: Template override support allows selective text editing while keeping visual properties locked.
- **Updated**: Duplicate-as-draft functionality now intelligently handles stale template overrides by discarding references to non-existent slots, allowing users to repair broken templates without rejection.

```mermaid
sequenceDiagram
participant U as "User"
participant EW as "EditorWorkspace"
participant EC as "EditorCanvas"
participant PF as "PageFilmstrip"
participant BP as "BookletPreview"
participant HM as "History Manager"
participant DP as "DraftPersistence"
participant API as "Submissions API"
participant WK as "Render Worker"
U->>EC : Double-click text box
EC->>EC : Enter inline editing mode
U->>EC : Type text (draft updates)
EC->>DP : setInlineDraft(pageLabel, draftText)
U->>EC : Ctrl+Enter or blur
EC->>DP : set(pageLabel, committedScene)
DP-->>EW : notify saving/saved/error
U->>EC : Swipe left/right
EC->>EW : onSwipeLeft()/onSwipeRight()
EW->>PF : Update active page
U->>BP : Open booklet preview
BP->>EW : Jump to specific page
EW->>HM : pushHistory()
HM-->>EW : history updated
EW->>DP : set(title, pages) periodically
EW->>DP : flushAll() after debounce
DP->>API : PATCH/PUT with revision
API-->>DP : new revision
DP-->>EW : saved state
U->>EW : Submit for render
EW->>API : enqueue render
API->>WK : create RenderJob
WK->>WK : process render
WK->>API : publish artifacts
U->>EW : Duplicate book
EW->>API : POST /duplicate
API->>API : validateSceneAssets (slot IDs only)
API->>API : filter stale overrides
API-->>EW : new draft created
```

**Diagram sources**
- [EditorWorkspace.tsx:316-800](file://src/components/editor/EditorWorkspace.tsx#L316-L800)
- [EditorCanvas.tsx:1031-1484](file://src/components/editor/EditorCanvas.tsx#L1031-L1484)
- [PageFilmstrip.tsx:23-133](file://src/components/editor/PageFilmstrip.tsx#L23-L133)
- [BookletPreview.tsx:31-238](file://src/components/editor/BookletPreview.tsx#L31-L238)
- [persistence.ts:19-139](file://src/lib/editor/persistence.ts#L19-L139)
- [history.ts:1-10](file://src/lib/editor/history.ts#L1-L10)
- [route.ts (page save/load):31-42](file://src/app/api/submissions/[id]/pages/[pageLabel]/route.ts#L31-L42)
- [route.ts (duplicate):1-43](file://src/app/api/submissions/[id]/duplicate/route.ts#L1-L43)
- [submission-store.ts:14-30](file://src/lib/editor/submission-store.ts#L14-L30)
- [submission-store.ts:101-147](file://src/lib/editor/submission-store.ts#L101-L147)
- [submission-store.ts:407-493](file://src/lib/editor/submission-store.ts#L407-L493)
- [render-job.ts:21-86](file://src/lib/pdf/render-job.ts#L21-L86)
- [render-worker.ts:17-32](file://src/workers/render-worker.ts#L17-L32)

## Detailed Component Analysis

### DraftPersistence: Local Recovery, Save Coalescing, and Inline Text Editing
- Maintains per-part state (title and each page label) with value, saved checkpoint, and revision.
- Persists dirty parts to localStorage under a scoped key; validates recovery payloads on load.
- Coalesces concurrent flushes per part; only the latest value is sent when multiple edits occur during one request flight.
- Emits save states (idle, saving, saved, error, conflict) and warns once if localStorage is unavailable.
- **Enhanced**: Supports inline text editing with `setInlineDraft()` method that tracks uncommitted text separately from persisted values, ensuring inline edits never reach the server until explicitly committed.

```mermaid
flowchart TD
Start(["set(part, value)"]) --> Dirty{"value changed?"}
Dirty --> |No| End(["no-op"])
Dirty --> |Yes| Notify["notify()"]
Notify --> Persist["write recovery to localStorage"]
Persist --> Flush{"flush(part) called?"}
Flush --> |No| End
Flush --> |Yes| Flight{"flight exists?"}
Flight --> |Yes| ReturnFlight["return existing promise"]
Flight --> |No| Send["transport(part, value, revision)"]
Send --> Update["update saved and revision"]
Update --> Notify
Notify --> End
InlineStart(["setInlineDraft(part, value)"]) --> InlineCheck{"inline exists?"}
InlineCheck --> |No| CreateInline["create inline draft"]
InlineCheck --> |Yes| UpdateInline["update inline draft"]
CreateInline --> InlineNotify["notify()"]
UpdateInline --> InlineNotify
InlineNotify --> InlinePersist["write inline to localStorage"]
```

**Diagram sources**
- [persistence.ts:19-139](file://src/lib/editor/persistence.ts#L19-L139)

**Section sources**
- [persistence.ts:19-139](file://src/lib/editor/persistence.ts#L19-L139)
- [persistence.test.ts:108-136](file://tests/unit/persistence.test.ts#L108-L136)

### EditorWorkspace: Autosave, Recovery, Lifecycle, and Page-by-Page Workspace Management
- Creates or loads a submission, seeds DraftPersistence with server-provided revisions, and wires transport functions to PATCH/PUT endpoints.
- Detects and offers to restore local recovery data on load; clears it if discarded.
- Debounces autosave for title and pages; prevents navigation when dirty; reconnects on online events.
- Manages history, template merging, asset loading, and active draft pointer for "Continue editing".
- **New**: Manages the page-by-page workspace with active page tracking, swipe gesture coordination, and integration with PageFilmstrip and BookletPreview components.
- **New**: Coordinates inline text editing workflow through EditorCanvas callbacks for draft and commit operations.

```mermaid
sequenceDiagram
participant EW as "EditorWorkspace"
participant EC as "EditorCanvas"
participant PF as "PageFilmstrip"
participant BP as "BookletPreview"
participant HM as "History Manager"
participant DP as "DraftPersistence"
participant API as "Submissions API"
EW->>API : GET /api/submissions/ : id
API-->>EW : submission + pages
EW->>DP : construct with seed {title, pages}
EW->>EC : render with scene + callbacks
EC->>EW : onTextCommit(elementId, text)
EW->>DP : set(pageLabel, sceneJson)
EW->>DP : flushAll() after debounce
DP->>API : PATCH/PUT with revision
API-->>DP : new revision
DP-->>EW : saved state
EW->>PF : update active page
EW->>BP : generate previews
```

**Diagram sources**
- [EditorWorkspace.tsx:316-800](file://src/components/editor/EditorWorkspace.tsx#L316-L800)
- [EditorCanvas.tsx:1031-1484](file://src/components/editor/EditorCanvas.tsx#L1031-L1484)
- [PageFilmstrip.tsx:23-133](file://src/components/editor/PageFilmstrip.tsx#L23-L133)
- [BookletPreview.tsx:31-238](file://src/components/editor/BookletPreview.tsx#L31-L238)
- [persistence.ts:35-79](file://src/lib/editor/persistence.ts#L35-L79)

**Section sources**
- [EditorWorkspace.tsx:316-800](file://src/components/editor/EditorWorkspace.tsx#L316-L800)
- [EditorCanvas.tsx:1031-1484](file://src/components/editor/EditorCanvas.tsx#L1031-L1484)
- [PageFilmstrip.tsx:23-133](file://src/components/editor/PageFilmstrip.tsx#L23-L133)
- [BookletPreview.tsx:31-238](file://src/components/editor/BookletPreview.tsx#L31-L238)
- [ContinueEditingButton.tsx:1-68](file://src/components/dashboard/ContinueEditingButton.tsx#L1-L68)

### EditorCanvas: Interactive Canvas with Inline Text Editing and Swipe Navigation
- Provides Konva-based canvas rendering for images, text, and shape elements with drag, resize, and transform capabilities.
- **New**: Implements swipe gesture recognition for page navigation with configurable thresholds for distance, drift, and duration.
- **New**: Supports inline text editing through overlay textarea that matches text element positioning, font, and rotation.
- **New**: Handles template element rendering with selective text editing capabilities while keeping visual properties locked.
- **New**: Integrates with guided typography system through GuidedCanvasText component for path-rendered text.
- **New**: Provides image cropping interface with visual feedback and constraint enforcement.

```mermaid
classDiagram
class EditorCanvas {
+scene : EditorScene
+assets : CanvasAsset[]
+selectedElementId : string
+onSelectElement()
+onSceneChange()
+onSwipeLeft()
+onSwipeRight()
+onTextCommit()
+onTextDraft()
}
class CanvasTextEditor {
+element : TextElement
+scale : number
+onCommit()
+onCancel()
+onDraft()
}
class SwipeGesture {
+handleTouchStart()
+handleTouchMove()
+handleTouchEnd()
}
class TemplateLayerElement {
+element : EditorElement
+isTextEditable : boolean
+isSelected : boolean
+isEditing : boolean
}
EditorCanvas --> CanvasTextEditor : manages
EditorCanvas --> SwipeGesture : implements
EditorCanvas --> TemplateLayerElement : renders
```

**Diagram sources**
- [EditorCanvas.tsx:1031-1484](file://src/components/editor/EditorCanvas.tsx#L1031-L1484)
- [EditorCanvas.tsx:944-1029](file://src/components/editor/EditorCanvas.tsx#L944-L1029)
- [EditorCanvas.tsx:740-903](file://src/components/editor/EditorCanvas.tsx#L740-L903)

**Section sources**
- [EditorCanvas.tsx:1031-1484](file://src/components/editor/EditorCanvas.tsx#L1031-L1484)
- [EditorCanvas.tsx:944-1029](file://src/components/editor/EditorCanvas.tsx#L944-L1029)
- [EditorCanvas.tsx:740-903](file://src/components/editor/EditorCanvas.tsx#L740-L903)
- [GuidedCanvasText.tsx:13-162](file://src/components/editor/GuidedCanvasText.tsx#L13-L162)

### PageFilmstrip: Horizontal Page Navigation with Thumbnails
- Displays all eight booklet pages in reading order as a horizontal scrollable strip.
- Shows thumbnail previews, element counts, and page labels for each page.
- Implements smooth scrolling to keep the active page tile centered in view.
- Provides accessible button interface with aria-labels and current page indication.
- Supports disabled state for read-only scenarios.

```mermaid
flowchart TD
PF["PageFilmstrip"] --> Scroll["Horizontal Scroll Container"]
Scroll --> Tiles["Page Tiles (8 total)"]
Tiles --> Thumbnail["Thumbnail Preview"]
Tiles --> Label["Page Label + Number"]
Tiles --> Count["Element Count"]
Tiles --> ActiveState["Active State Styling"]
```

**Diagram sources**
- [PageFilmstrip.tsx:23-133](file://src/components/editor/PageFilmstrip.tsx#L23-L133)

**Section sources**
- [PageFilmstrip.tsx:23-133](file://src/components/editor/PageFilmstrip.tsx#L23-L133)

### BookletPreview: Whole-Book Overview Dialog
- Renders all eight pages in a modal dialog with grid layout for desktop and responsive layout for mobile.
- Uses the same design-resolved scenes as the main editor for consistent preview rendering.
- Provides click-to-jump functionality that closes the preview and navigates to the selected page.
- Implements proper focus management, keyboard navigation, and accessibility features.
- Generates thumbnails using the same rendering pipeline as the editor for accurate previews.

```mermaid
flowchart TD
BP["BookletPreview"] --> Modal["Modal Dialog"]
Modal --> Grid["Grid Layout (2x4 or 4x2)"]
Grid --> Pages["8 Page Previews"]
Pages --> ClickHandler["Click to Navigate"]
Pages --> ErrorDisplay["Error Display"]
Pages --> LoadingState["Loading State"]
```

**Diagram sources**
- [BookletPreview.tsx:31-238](file://src/components/editor/BookletPreview.tsx#L31-L238)

**Section sources**
- [BookletPreview.tsx:31-238](file://src/components/editor/BookletPreview.tsx#L31-L238)

### History Management: Efficient Undo/Redo System
- Provides undo/redo functionality using past/present/future stack pattern.
- Supports keyboard shortcuts (Ctrl+Z/Ctrl+Shift+Z) for undo/redo operations.
- Maintains maximum history depth to prevent memory bloat.

```mermaid
classDiagram
class HistoryState {
+past : HistoryEntry[]
+present : HistoryEntry
+future : HistoryEntry[]
}
class HistoryManager {
+undoHistory(history, current)
+redoHistory(history, current)
+pushHistory()
+createSnapshot()
}
class EditorWorkspace {
+title : string
+pagesByLabel : Record~PageLabel, PageRecord~
+activePageLabel : PageLabel
}
HistoryManager --> HistoryState : manages
EditorWorkspace --> HistoryManager : uses for undo/redo
```

**Diagram sources**
- [history.ts:1-10](file://src/lib/editor/history.ts#L1-L10)
- [EditorWorkspace.tsx:354-360](file://src/components/editor/EditorWorkspace.tsx#L354-L360)

**Section sources**
- [history.ts:1-10](file://src/lib/editor/history.ts#L1-L10)
- [EditorWorkspace.tsx:354-360](file://src/components/editor/EditorWorkspace.tsx#L354-L360)

### Server Submission Store: Validation, Locking, Revisions, and Enhanced Error Handling
- Enforces editability (draft or template mode) and revision checks to prevent lost updates.
- Validates scenes against schema, ensures unique element IDs, and verifies asset access.
- Saves title or page with atomic transactions and increments revisions accordingly.
- **Enhanced**: Provides intelligent Prisma error detection with code extraction and metadata logging for better database issue diagnosis.
- **Updated**: Duplicate-as-draft functionality now intelligently handles stale template overrides by filtering out references to non-existent template slots, allowing users to repair broken templates without rejection.

**Updated** Enhanced error handling now includes sophisticated Prisma error detection that extracts error codes and metadata for improved debugging capabilities. The duplicate-as-draft function now validates scene assets against only template slot IDs rather than merging the source template, preventing rejections due to stale overrides while preserving valid ones.

```mermaid
classDiagram
class SubmissionStore {
+lockSubmission(id, actor)
+requireEditable(submission)
+requireRevision(actual, expected)
+saveTitle(id, actor, title, revision)
+savePage(id, label, actor, scene, revision)
+duplicateAsDraft(id, actor, options)
+errorResponse(error)
}
class Schema {
+editorSceneSchema
+editorElementSchema
}
class EnhancedErrorHandling {
+detectPrismaErrors()
+extractErrorCode()
+logMetadata()
+diagnosticLogging()
}
class StaleOverrideFilter {
+filterStaleOverrides()
+validateTemplateSlots()
+preserveValidOverrides()
}
SubmissionStore --> Schema : "validates scenes"
SubmissionStore --> EnhancedErrorHandling : "enhanced error processing"
SubmissionStore --> StaleOverrideFilter : "handles stale overrides"
```

**Diagram sources**
- [submission-store.ts:25-147](file://src/lib/editor/submission-store.ts#L25-L147)
- [submission-store.ts:14-30](file://src/lib/editor/submission-store.ts#L14-L30)
- [submission-store.ts:407-493](file://src/lib/editor/submission-store.ts#L407-L493)
- [schema.ts:73-94](file://src/lib/editor/schema.ts#L73-L94)

**Section sources**
- [submission-store.ts:25-147](file://src/lib/editor/submission-store.ts#L25-L147)
- [submission-store.ts:14-30](file://src/lib/editor/submission-store.ts#L14-L30)
- [submission-store.ts:407-493](file://src/lib/editor/submission-store.ts#L407-L493)
- [schema.ts:73-94](file://src/lib/editor/schema.ts#L73-L94)

### Duplicate-as-Draft Functionality: Stale Override Handling
- Copies an editor book into a fresh DRAFT owned by the actor while preserving template links and pinned scenes.
- **Updated**: Scene assets are validated against only template slot IDs rather than merging the source template, preventing rejections due to stale overrides.
- **Updated**: Template text overrides whose corresponding slots no longer exist in the pinned/live template are automatically filtered out, allowing copies to repair stale text without rejection.
- **Updated**: Valid overrides are preserved while stale ones are discarded, enabling users to reopen and fix broken templates.
- **Updated**: The function builds a map of valid text slots from either pinned templates or live template elements, then filters overrides to retain only those referencing existing slots.

```mermaid
flowchart TD
Start(["duplicateAsDraft(source)"]) --> LoadSource["Load source submission"]
LoadSource --> ValidateAssets["Validate scene assets (slot IDs only)"]
ValidateAssets --> BuildSlotMap["Build text slot map from pinned/live template"]
BuildSlotMap --> ProcessPages["Process each page"]
ProcessPages --> CheckOverrides{"Has overrides?"}
CheckOverrides --> |No| CopyPage["Copy page as-is"]
CheckOverrides --> |Yes| FilterStale["Filter stale overrides"]
FilterStale --> RetainValid["Retain only valid overrides"]
RetainValid --> CopyModified["Copy modified page"]
CopyPage --> CreateCopy["Create new draft submission"]
CopyModified --> CreateCopy
CreateCopy --> ReturnId["Return copy ID"]
```

**Diagram sources**
- [submission-store.ts:407-493](file://src/lib/editor/submission-store.ts#L407-L493)
- [references.ts:14-20](file://src/lib/assets/references.ts#L14-L20)

**Section sources**
- [submission-store.ts:407-493](file://src/lib/editor/submission-store.ts#L407-L493)
- [references.ts:14-20](file://src/lib/assets/references.ts#L14-L20)
- [submission-duplicate.test.ts:99-136](file://tests/integration/submission-duplicate.test.ts#L99-L136)

### Page Save/Load API: Per-Part Versioned Writes
- GET returns a page with parsed scene and associated template elements.
- PUT validates input, locks the submission, checks revision, validates assets, and updates the page row with an incremented revision.
- **Enhanced**: All operations now benefit from improved error handling with detailed Prisma error diagnostics.

**Section sources**
- [route.ts (page save/load):11-42](file://src/app/api/submissions/[id]/pages/[pageLabel]/route.ts#L11-L42)
- [submission-store.ts:110-147](file://src/lib/editor/submission-store.ts#L110-L147)

### Submission Creation and Loading APIs
- POST creates an EDITOR or TEMPLATE submission with eight empty pages seeded from validation helpers.
- GET returns full submission with pages and optional PDF download URL for approved/admin contexts.
- **Enhanced**: All API endpoints now use the enhanced errorResponse function for consistent error handling.

**Section sources**
- [route.ts (submissions):52-148](file://src/app/api/submissions/route.ts#L52-L148)
- [route.ts (submission by id):18-160](file://src/app/api/submissions/[id]/route.ts#L18-L160)
- [validation.ts:19-29](file://src/lib/editor/validation.ts#L19-L29)

### Duplicate Endpoint API
- POST `/api/submissions/[id]/duplicate` creates a new draft copy of an editor book.
- Applies rate limiting to prevent abuse (20 submissions per hour per user).
- Returns the new submission ID for the copied draft.
- **Updated**: Leverages the improved duplicate-as-draft functionality that handles stale template overrides gracefully.

**Section sources**
- [route.ts (duplicate):1-43](file://src/app/api/submissions/[id]/duplicate/route.ts#L1-L43)
- [submission-store.ts:407-493](file://src/lib/editor/submission-store.ts#L407-L493)

### Render Job Queue and Worker
- Enqueue captures a snapshot and transitions submission to PROCESSING.
- Workers claim jobs with leases, process rendering, and publish artifacts or fail with retries.
- UI polls render-status to show progress and errors.

```mermaid
sequenceDiagram
participant UI as "RenderProgress"
participant API as "render-status"
participant DB as "RenderJob"
participant WK as "render-worker"
UI->>API : poll status
API-->>UI : {status, job, pdfUrl?}
WK->>DB : claimRenderJob()
WK->>WK : processRenderJob(job)
WK->>DB : publishRender(...) or failRender(...)
API-->>UI : updated status
```

**Diagram sources**
- [render-job.ts:21-86](file://src/lib/pdf/render-job.ts#L21-L86)
- [render-worker.ts:17-32](file://src/workers/render-worker.ts#L17-L32)
- [RenderProgress.tsx:1-30](file://src/components/submissions/RenderProgress.tsx#L1-L30)

**Section sources**
- [render-job.ts:21-86](file://src/lib/pdf/render-job.ts#L21-L86)
- [render-worker.ts:1-32](file://src/workers/render-worker.ts#L1-L32)
- [RenderProgress.tsx:1-30](file://src/components/submissions/RenderProgress.tsx#L1-L30)

## Dependency Analysis
- EditorWorkspace depends on DraftPersistence for autosave and recovery, History Management for undo/redo functionality, and on submissions APIs for lifecycle and content.
- EditorCanvas depends on Konva for canvas rendering, GuidedCanvasText for typography, and provides swipe gesture and inline text editing capabilities.
- PageFilmstrip and BookletPreview provide complementary navigation and preview functionality.
- DraftPersistence depends on browser Storage and the transport function that calls PATCH/PUT endpoints.
- History Management provides efficient snapshot management.
- Submission APIs depend on Prisma models and the submission store for locking, validation, and enhanced error handling.
- Render pipeline depends on database queues and worker processes for reliable export.
- **Updated**: Duplicate functionality depends on improved asset validation that works with template slot IDs rather than merged scenes.

```mermaid
graph LR
EW["EditorWorkspace.tsx"] --> DP["DraftPersistence"]
EW --> HM["History Management"]
EW --> EC["EditorCanvas"]
EW --> PF["PageFilmstrip"]
EW --> BP["BookletPreview"]
EC --> GCT["GuidedCanvasText"]
DP --> API_PUT["PUT /:id/pages/:label"]
DP --> API_PATCH["PATCH /:id"]
DP --> API_DUP["POST /:id/duplicate"]
API_PUT --> SS["submission-store.ts"]
API_PATCH --> SS
API_DUP --> SS
SS --> ERH["Enhanced Error Handling"]
SS --> SOF["Stale Override Filter"]
ERH --> DB["Prisma Models"]
SOF --> ASSETS["Asset References"]
HM --> HISTORY["history.ts"]
RQ["render-job.ts"] --> WK["render-worker.ts"]
UI["RenderProgress.tsx"] --> RQ
```

**Diagram sources**
- [EditorWorkspace.tsx:316-800](file://src/components/editor/EditorWorkspace.tsx#L316-L800)
- [EditorCanvas.tsx:1031-1484](file://src/components/editor/EditorCanvas.tsx#L1031-L1484)
- [PageFilmstrip.tsx:23-133](file://src/components/editor/PageFilmstrip.tsx#L23-L133)
- [BookletPreview.tsx:31-238](file://src/components/editor/BookletPreview.tsx#L31-L238)
- [persistence.ts:19-139](file://src/lib/editor/persistence.ts#L19-L139)
- [history.ts:1-10](file://src/lib/editor/history.ts#L1-L10)
- [submission-store.ts:25-147](file://src/lib/editor/submission-store.ts#L25-L147)
- [submission-store.ts:14-30](file://src/lib/editor/submission-store.ts#L14-L30)
- [submission-store.ts:407-493](file://src/lib/editor/submission-store.ts#L407-L493)
- [references.ts:14-20](file://src/lib/assets/references.ts#L14-L20)
- [render-job.ts:21-86](file://src/lib/pdf/render-job.ts#L21-L86)
- [render-worker.ts:1-32](file://src/workers/render-worker.ts#L1-L32)
- [RenderProgress.tsx:1-30](file://src/components/submissions/RenderProgress.tsx#L1-L30)

**Section sources**
- [EditorWorkspace.tsx:316-800](file://src/components/editor/EditorWorkspace.tsx#L316-L800)
- [EditorCanvas.tsx:1031-1484](file://src/components/editor/EditorCanvas.tsx#L1031-L1484)
- [PageFilmstrip.tsx:23-133](file://src/components/editor/PageFilmstrip.tsx#L23-L133)
- [BookletPreview.tsx:31-238](file://src/components/editor/BookletPreview.tsx#L31-L238)
- [persistence.ts:19-139](file://src/lib/editor/persistence.ts#L19-L139)
- [history.ts:1-10](file://src/lib/editor/history.ts#L1-L10)
- [submission-store.ts:25-147](file://src/lib/editor/submission-store.ts#L25-L147)
- [submission-store.ts:14-30](file://src/lib/editor/submission-store.ts#L14-L30)
- [submission-store.ts:407-493](file://src/lib/editor/submission-store.ts#L407-L493)
- [references.ts:14-20](file://src/lib/assets/references.ts#L14-L20)
- [render-job.ts:21-86](file://src/lib/pdf/render-job.ts#L21-L86)
- [render-worker.ts:1-32](file://src/workers/render-worker.ts#L1-L32)
- [RenderProgress.tsx:1-30](file://src/components/submissions/RenderProgress.tsx#L1-L30)

## Performance Considerations
- Coalescing saves per part avoids redundant network requests and reduces contention on the server.
- Debounced autosave balances responsiveness with bandwidth usage.
- Revision-based concurrency control prevents lost updates without heavy locking at the client.
- Durable render jobs with leases ensure long-running exports are resilient to worker restarts.
- **New**: Swipe gesture recognition uses optimized touch event handling with configurable thresholds to prevent accidental navigation.
- **New**: Inline text editing uses overlay textarea approach that minimizes re-renders and maintains performance during typing.
- **New**: Thumbnail generation for filmstrip and booklet preview uses memoization and lazy loading for optimal performance.
- **Enhanced**: Error handling minimizes performance impact while providing comprehensive diagnostic information.
- **Updated**: Duplicate-as-draft validation against template slot IDs only reduces computational overhead compared to merging entire source templates.

[No sources needed since this section provides general guidance]

## Troubleshooting Guide
- Local storage unavailable: The persistence layer warns once and continues server saves; users should keep the tab open until changes are saved.
- Stale revision conflicts: If another tab saved a newer version, the server returns a conflict; the client preserves local edits and prompts reload to reconcile.
- Network offline: Autosave will not complete; reconnection triggers flushAll to push pending changes.
- Render failures: Polling shows job attempts and next attempt time; users can retry safely after failure.
- **New**: Swipe navigation issues: Check that touch events are properly handled and that the stage background is being used for gesture detection rather than element interactions.
- **New**: Inline text editing problems: Verify that text elements are not locked and that the overlay textarea is properly positioned and styled.
- **Updated**: Duplicate-as-draft failures: Stale template overrides are filtered automatically, so they no longer cause the duplication request to fail. If a duplication request still fails, no copy exists: the original is unchanged and the user must resolve the reported error and retry rather than reopen a copy. Only after a successful duplication does the new draft exist, and users can then reopen that copy to repair any remaining issues.
- **Enhanced**: Database errors now provide detailed Prisma error codes and metadata in server logs for faster diagnosis of connection issues, constraint violations, and other database problems.

**Updated** Enhanced troubleshooting capabilities now include detailed Prisma error diagnostics with error code extraction and metadata logging for improved database issue resolution, along with new guidance for the rebuilt editor interface including swipe navigation and inline text editing. The duplicate-as-draft functionality now handles stale template overrides gracefully, reducing common failure scenarios.

**Section sources**
- [persistence.ts:56-105](file://src/lib/editor/persistence.ts#L56-L105)
- [EditorCanvas.tsx:1106-1144](file://src/components/editor/EditorCanvas.tsx#L1106-L1144)
- [EditorCanvas.tsx:944-1029](file://src/components/editor/EditorCanvas.tsx#L944-L1029)
- [RenderProgress.tsx:1-30](file://src/components/submissions/RenderProgress.tsx#L1-L30)
- [submission-store.ts:407-493](file://src/lib/editor/submission-store.ts#L407-L493)

## Conclusion
The editor's persistence and recovery system combines optimistic local state, robust localStorage recovery, strict server-side revision control, and a durable render pipeline with enhanced error handling. The substantial rebuild introduces a modern page-by-page workspace with swipe navigation, filmstrip view, and booklet preview capabilities. Enhanced text editing with inline canvas text editing allows users to double-click text boxes for direct editing with proper undo/redo handling and template override support. The duplicate-as-draft functionality now intelligently handles stale template overrides by filtering out references to non-existent slots, allowing users to repair broken templates without rejection. Together, these mechanisms protect user work across reloads, network issues, and concurrent edits while enabling reliable export workflows, providing comprehensive database error diagnostics for improved operational visibility, and delivering a superior user experience through intuitive navigation and editing interfaces.