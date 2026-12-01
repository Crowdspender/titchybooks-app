import { describe, expect, it } from "vitest";
import { AiBookJobStatus, AiBookStage } from "@prisma/client";
import { deriveAiBookPhase } from "@/lib/ai/job-status";

const base = {
  status: AiBookJobStatus.QUEUED,
  stage: AiBookStage.CONCEPT,
  hasQaReport: false,
  repairCount: 0,
  errorMessage: null as string | null,
};

describe("deriveAiBookPhase", () => {
  it("reports a completed job as terminal and downloadable", () => {
    const view = deriveAiBookPhase({ ...base, status: AiBookJobStatus.COMPLETED, stage: AiBookStage.QA });
    expect(view).toMatchObject({ phase: "completed", terminal: true, retryable: false });
  });

  it("distinguishes a first queued attempt from a queued repair", () => {
    expect(deriveAiBookPhase(base)).toMatchObject({ phase: "queued", terminal: false });
    expect(deriveAiBookPhase({ ...base, stage: AiBookStage.CONTENT, hasQaReport: true, repairCount: 1 })).toMatchObject({
      phase: "repairing",
      terminal: false,
    });
  });

  it("maps each processing stage to the wording the customer sees", () => {
    const processing = AiBookJobStatus.PROCESSING;
    expect(deriveAiBookPhase({ ...base, status: processing, stage: AiBookStage.CONCEPT })).toMatchObject({
      phase: "generating",
      label: "Planning",
    });
    expect(deriveAiBookPhase({ ...base, status: processing, stage: AiBookStage.CONTENT })).toMatchObject({
      phase: "generating",
      label: "Writing",
    });
    expect(deriveAiBookPhase({ ...base, status: processing, stage: AiBookStage.COMPOSE })).toMatchObject({
      phase: "generating",
      label: "Laying out",
    });
    expect(deriveAiBookPhase({ ...base, status: processing, stage: AiBookStage.RENDER })).toMatchObject({
      phase: "waiting-for-render",
    });
    expect(deriveAiBookPhase({ ...base, status: processing, stage: AiBookStage.QA })).toMatchObject({
      phase: "reviewing",
    });
  });

  it("labels a content rewrite that follows QA as repairing, not writing", () => {
    const view = deriveAiBookPhase({
      ...base,
      status: AiBookJobStatus.PROCESSING,
      stage: AiBookStage.CONTENT,
      hasQaReport: true,
      repairCount: 1,
    });
    expect(view).toMatchObject({ phase: "repairing", label: "Revising", terminal: false });
  });

  it("reports queued and active page-fit repairs without requiring a QA report", () => {
    const repair = { ...base, stage: AiBookStage.CONTENT, repairCount: 1 };
    const queued = deriveAiBookPhase(repair);
    expect(queued).toMatchObject({ phase: "repairing", terminal: false });
    expect(queued.message).toContain("queued for revision");
    const active = deriveAiBookPhase({ ...repair, status: AiBookJobStatus.PROCESSING });
    expect(active).toMatchObject({ phase: "repairing", terminal: false });
    expect(active.message).toContain("still needs validation");
    expect(active.message).toContain("may reflow across pages");
  });

  it("does not label a queued render dependency as an active text repair", () => {
    expect(deriveAiBookPhase({ ...base, stage: AiBookStage.RENDER, hasQaReport: true, repairCount: 1 }).phase).toBe("queued");
  });

  it("does not describe failed or completed repair cycles as still revising", () => {
    const repair = { ...base, stage: AiBookStage.CONTENT, repairCount: 1 };
    expect(deriveAiBookPhase({ ...repair, status: AiBookJobStatus.FAILED })).toMatchObject({ phase: "failed", terminal: true });
    expect(deriveAiBookPhase({ ...repair, status: AiBookJobStatus.COMPLETED })).toMatchObject({ phase: "completed", terminal: true });
  });

  it("treats a QA rejection as needs-review rather than a retryable failure", () => {
    const view = deriveAiBookPhase({
      ...base,
      status: AiBookJobStatus.FAILED,
      stage: AiBookStage.QA,
      errorMessage: "Text still overflows page 3.",
    });
    expect(view).toMatchObject({
      phase: "needs-review",
      message: "Text still overflows page 3.",
      terminal: true,
      retryable: false,
    });
  });

  it("keeps an infrastructure failure retryable and never leaks an empty message", () => {
    const view = deriveAiBookPhase({
      ...base,
      status: AiBookJobStatus.FAILED,
      stage: AiBookStage.CONTENT,
      errorMessage: null,
    });
    expect(view.phase).toBe("failed");
    expect(view.terminal).toBe(true);
    expect(view.retryable).toBe(true);
    expect(view.message.length).toBeGreaterThan(0);
  });

  it("labels a cancellation as Cancelled even when it stopped at the QA stage", () => {
    const view = deriveAiBookPhase({
      ...base,
      status: AiBookJobStatus.FAILED,
      stage: AiBookStage.QA,
      errorMessage: "Cancelled: you stopped this generation.",
    });
    expect(view).toMatchObject({
      phase: "failed",
      label: "Cancelled",
      message: "Cancelled: you stopped this generation.",
      terminal: true,
      retryable: true,
    });
  });
});
