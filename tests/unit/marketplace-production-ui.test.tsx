// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode } from "react";
import AdminProductionDesk from "@/components/marketplace/AdminProductionDesk";
import { ReplacementPanel } from "@/components/marketplace/ProductionReviewPanels";
import {
  syntheticProduction,
  syntheticReprint,
} from "../fixtures/marketplace-production";

let fixture: ReturnType<typeof syntheticProduction>;
const fetch = vi.fn();
const mutations: { url: string; body: string }[] = [];
let unknown = false;
let badHistory = false;
let replacement: ReturnType<typeof syntheticReprint>;
let replacementExists = false;
let replacementHeld = false;
beforeEach(() => {
  fixture = syntheticProduction();
  replacement = syntheticReprint();
  replacementExists = false;
  replacementHeld = false;
  mutations.length = 0;
  unknown = false;
  badHistory = false;
  fetch.mockReset();
  fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.includes("/reprints")) {
      if (init?.method === "POST") {
        mutations.push({ url, body: init.body as string });
        replacementExists = true;
        if (unknown) {
          unknown = false;
          throw new Error("Synthetic lost replacement response");
        }
        if (url.endsWith("/authorization") || url.endsWith("/closure")) {
          return Response.json({
            created: true,
            authorization: replacement.detail,
          });
        }
        return Response.json({
          created: true,
          reservation: replacement.preparation.history?.reservation ??
            { claimId: "synthetic-reprint-claim" },
        });
      }
      if (url.includes("/claims/") && url.includes("/history")) {
        return Response.json({
          leaseEvents: [],
          executionEvents: [],
          nextLeaseBefore: null,
          nextExecutionBefore: null,
        });
      }
      if (url.includes("/history")) {
        return Response.json({
          items: replacement.detail.claim ? [replacement.detail.claim] : [],
          nextCursor: null,
        });
      }
      if (url.includes("?itemId")) {
        return Response.json({
          items: replacementExists ? [replacement.detail] : [],
          nextCursor: null,
        });
      }
      if (url.endsWith("/authorization")) {
        return Response.json({
          ...replacement.review,
          latest: replacementExists ? replacement.detail : null,
        });
      }
      if (url.endsWith("/reservation")) {
        return replacementHeld
          ? Response.json({ error: "Replacement terms held" }, { status: 409 })
          : Response.json(replacement.preparation);
      }
      if (badHistory) throw new Error("Replacement history read lost");
      return Response.json(replacement.detail);
    }
    if (init?.method === "POST") {
      mutations.push({ url, body: init.body as string });
      if (unknown) {
        unknown = false;
        throw new Error("Synthetic lost response");
      }
      fixture.preparation.history = fixture.history;
      return Response.json({
        created: true,
        reservation: fixture.history.reservation,
      });
    }
    if (url.includes("/overview")) return Response.json(fixture.overview);
    if (url.endsWith("/reservation")) {
      return fixture.overview.items[0].requirementsAvailable
        ? Response.json(fixture.preparation)
        : Response.json({ error: "Synthetic held terms" }, { status: 409 });
    }
    if (url.includes("/claims/")) {
      if (badHistory) throw new Error("History read lost");
      return Response.json(fixture.history);
    }
    return Response.json(fixture.manifest);
  });
  vi.stubGlobal("fetch", fetch);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
async function open() {
  render(<AdminProductionDesk />);
  fireEvent.click(
    await screen.findByRole("button", { name: "Review job synthetic-jo" }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Inspect reservation and history" }),
  );
  await waitFor(() =>
    expect(
      (screen.getByRole("button", {
        name: "Read current reservation history",
      }) as HTMLButtonElement).disabled,
    ).toBe(false)
  );
}
function confirm(key = "original-reservation-key") {
  fireEvent.change(screen.getByLabelText("Original request key"), {
    target: { value: key },
  });
  fireEvent.click(screen.getByRole("checkbox"));
}
it("disabled commerce/unavailable register offers no operations and allows a read-only retry", async () => {
  fetch.mockResolvedValue(
    Response.json({ error: "Marketplace production is unavailable." }, {
      status: 503,
    }),
  );
  render(<AdminProductionDesk />);
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Review job/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Refresh register" }));
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  expect(mutations).toHaveLength(0);
});
it("reserves exact fresh terms, serializes double-clicks, and sends no caller quantity or authority", async () => {
  await open();
  expect(
    (screen.getByRole("button", {
      name: "Reserve original remaining units",
    }) as HTMLButtonElement).disabled,
  ).toBe(true);
  confirm();
  const button = screen.getByRole("button", {
    name: "Reserve original remaining units",
  });
  fireEvent.click(button);
  fireEvent.click(button);
  await screen.findByText(/Evidence confirmed/);
  expect(mutations).toHaveLength(1);
  expect(JSON.parse(mutations[0].body)).toEqual({
    requestKey: "original-reservation-key",
    requirementsDigest: "a".repeat(64),
    leaseSeconds: 300,
  });
  expect(mutations[0].url).toContain(
    "/jobs/synthetic-job/items/synthetic-item/reservation",
  );
});
it("lost responses freeze the exact request through history refresh and replay byte-identically", async () => {
  unknown = true;
  await open();
  confirm();
  fireEvent.click(
    screen.getByRole("button", { name: "Reserve original remaining units" }),
  );
  await screen.findByText(/Synthetic lost response/);
  expect(
    (screen.getByLabelText("Original request key") as HTMLInputElement).matches(
      ":disabled",
    ),
  ).toBe(true);
  expect(
    (screen.getByRole("button", { name: "Close item" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  fixture.preparation.quantity = 2;
  fixture.preparation.requirementsDigest = "c".repeat(64);
  fireEvent.click(
    screen.getByRole("button", { name: "Read current reservation history" }),
  );
  await waitFor(() =>
    expect(
      (screen.getByRole("button", {
        name: "Recover exact retained request",
      }) as HTMLButtonElement).disabled,
    ).toBe(false)
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Recover exact retained request" }),
  );
  await screen.findByText(/Evidence confirmed/);
  expect(mutations).toHaveLength(2);
  expect(mutations[1]).toEqual(mutations[0]);
});
it("confirmed mutation is not mislabeled unknown if its subsequent history read fails", async () => {
  await open();
  confirm();
  badHistory = true;
  fireEvent.click(
    screen.getByRole("button", { name: "Reserve original remaining units" }),
  );
  await screen.findByText(/Evidence confirmed/);
  await screen.findByText(/History read lost/);
  expect(
    screen.queryByRole("button", { name: "Recover exact retained request" }),
  ).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Reserve original remaining units" }),
  ).toBeNull();
});
it("execution requests use the original three fences and cumulative rather than incremental quantity", async () => {
  fixture = syntheticProduction("started");
  await open();
  fireEvent.change(screen.getByLabelText("Operation"), {
    target: { value: "SHIPPED" },
  });
  fireEvent.change(screen.getByLabelText(/Observed cumulative total/), {
    target: { value: "2" },
  });
  fireEvent.change(screen.getByLabelText(/Evidence reference/), {
    target: { value: "observed-shipping-reference" },
  });
  confirm("original-shipping-key");
  fireEvent.click(screen.getByRole("button", { name: "Record shipped total" }));
  await screen.findByText(/Evidence confirmed/);
  expect(JSON.parse(mutations[0].body)).toEqual({
    requestKey: "original-shipping-key",
    kind: "SHIPPED",
    claimSequence: 1,
    leaseEventSequence: 0,
    executionSequence: 2,
    evidenceReference: "observed-shipping-reference",
    quantity: 2,
  });
});
it.each(["held", "expired-started", "foreign", "delivered"])(
  "inspects %s history without offering execution or reassignment",
  async (mode) => {
    fixture = syntheticProduction(mode);
    await open();
    expect(await screen.findByText(/Claim fence/)).toBeTruthy();
    expect(screen.queryByRole("form", { name: "Record original-run evidence" }))
      .toBeNull();
    expect(mutations).toHaveLength(0);
    if (mode === "held") {
      expect(screen.getByText(/3 produced · 2 shipped · 1 delivered/))
        .toBeTruthy();
    }
  },
);
it("expired unstarted clearance requires explicit no-production confirmation and evidence", async () => {
  fixture = syntheticProduction("expired");
  await open();
  await screen.findByLabelText("Unstarted review reason");
  fireEvent.change(screen.getByLabelText("Unstarted review reason"), {
    target: { value: "Checked original run never started" },
  });
  fireEvent.change(screen.getByLabelText(/Evidence reference/), {
    target: { value: "original-operator-observation" },
  });
  confirm("original-clearance-key");
  fireEvent.click(
    screen.getByRole("button", {
      name: "Clear reviewed expired unstarted reservation",
    }),
  );
  await screen.findByText(/Evidence confirmed/);
  expect(JSON.parse(mutations[0].body)).toMatchObject({
    kind: "CLEAR_EXPIRED_UNSTARTED",
    noProductionConfirmed: true,
    eventSequence: 0,
  });
});
it("recovery is a distinct administrator review with unchanged digest and all original fences", async () => {
  fixture = syntheticProduction("expired-started");
  fixture.history.originalPrincipal = false;
  await open();
  const form = within(
    screen.getByRole("form", { name: "Review original started-run recovery" }),
  );
  expect(screen.queryByRole("form", { name: "Record original-run evidence" }))
    .toBeNull();
  fireEvent.change(form.getByLabelText("Original request key"), {
    target: { value: "reviewed-recovery" },
  });
  fireEvent.change(form.getByLabelText("Reviewed reason"), {
    target: { value: "Original operator confirmed unchanged started run" },
  });
  fireEvent.change(form.getByLabelText("Evidence reference"), {
    target: { value: "original-review-proof" },
  });
  fireEvent.click(form.getByRole("checkbox"));
  fireEvent.click(
    form.getByRole("button", { name: "Restore original-principal lease" }),
  );
  await form.findByText(/Evidence confirmed/);
  expect(mutations[0].url.endsWith("/claims/synthetic-claim/recovery")).toBe(
    true,
  );
  expect(JSON.parse(mutations[0].body)).toEqual({
    requestKey: "reviewed-recovery",
    kind: "RECOVER_STARTED",
    claimSequence: 1,
    eventSequence: 0,
    executionSequence: 2,
    reviewedRequirementsDigest: "a".repeat(64),
    leaseSeconds: 300,
    originalRunContinuationConfirmed: true,
    reason: "Original operator confirmed unchanged started run",
    evidenceReference: "original-review-proof",
  });
});
it("unknown original recovery survives a changed or held history refresh without authorizing a new run", async () => {
  fixture = syntheticProduction("expired-started");
  unknown = true;
  await open();
  const form = within(
    screen.getByRole("form", { name: "Review original started-run recovery" }),
  );
  fireEvent.change(form.getByLabelText("Original request key"), {
    target: { value: "unknown-recovery" },
  });
  fireEvent.change(form.getByLabelText("Reviewed reason"), {
    target: { value: "Reviewed original started run continuation" },
  });
  fireEvent.change(form.getByLabelText("Evidence reference"), {
    target: { value: "original-review" },
  });
  fireEvent.click(form.getByRole("checkbox"));
  fireEvent.click(
    form.getByRole("button", { name: "Restore original-principal lease" }),
  );
  await form.findByText(/Outcome unconfirmed/);
  expect(
    (screen.getByRole("button", { name: "Close item" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  fixture.preparation.requirementsDigest = "d".repeat(64);
  badHistory = true;
  fireEvent.click(
    screen.getByRole("button", { name: "Read current reservation history" }),
  );
  await screen.findByText(/History read lost/);
  fireEvent.click(form.getByRole("checkbox"));
  fireEvent.click(
    form.getByRole("button", { name: "Recover exact retained review" }),
  );
  await form.findByText(/Evidence confirmed/);
  expect(mutations[1]).toEqual(mutations[0]);
});
async function openReplacement(mode = "unreserved") {
  fixture = syntheticProduction("delivered");
  replacement = syntheticReprint(mode);
  replacementExists = true;
  await open();
  fireEvent.click(
    screen.getByRole("button", { name: "Read replacement cases" }),
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Inspect replacement 1" }),
  );
  await waitFor(() =>
    expect(
      (screen.getByRole("button", {
        name: "Refresh replacement run",
      }) as HTMLButtonElement).disabled,
    ).toBe(false)
  );
}
it("replacement initial loading survives StrictMode cleanup and aborts on unmount without offering premature operations", async () => {
  replacementExists = true;
  const originalFetch = fetch.getMockImplementation()!;
  const reads: {
    signal: AbortSignal;
    resolve: (response: Response) => void;
  }[] = [];
  fetch.mockImplementation((url: string, init?: RequestInit) => {
    if (
      url !== "/api/admin/marketplace/production/reprints/synthetic-reprint"
    ) return originalFetch(url, init);
    return new Promise<Response>((resolve, reject) => {
      const signal = init!.signal as AbortSignal;
      reads.push({ signal, resolve });
      signal.addEventListener(
        "abort",
        () => reject(new DOMException("Read canceled", "AbortError")),
        { once: true },
      );
    });
  });
  const view = render(
    <StrictMode>
      <ReplacementPanel
        jobId="synthetic-job"
        itemId="synthetic-item"
        onRetention={() => {}}
      />
    </StrictMode>,
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Read replacement cases" }),
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Inspect replacement 1" }),
  );
  await waitFor(() => expect(reads).toHaveLength(2));
  expect(reads[0].signal.aborted).toBe(true);
  expect(reads[1].signal.aborted).toBe(false);
  expect(
    (screen.getByRole("button", {
      name: "Refresh replacement run",
    }) as HTMLButtonElement).disabled,
  ).toBe(true);
  expect(
    screen.queryByRole("form", {
      name: "Record separate replacement-run evidence",
    }),
  ).toBeNull();
  reads[1].resolve(Response.json(replacement.detail));
  await screen.findByRole("button", {
    name: "Reserve approved replacement copies",
  });
  await waitFor(() =>
    expect(
      (screen.getByRole("button", {
        name: "Refresh replacement run",
      }) as HTMLButtonElement).disabled,
    ).toBe(false)
  );
  expect(screen.queryByRole("alert")).toBeNull();
  view.unmount();
  expect(reads[1].signal.aborted).toBe(true);
  expect(mutations).toHaveLength(0);
});
function completeReview(name: string, key: string) {
  const form = within(screen.getByRole("form", { name }));
  fireEvent.change(form.getByLabelText("Original request key"), {
    target: { value: key },
  });
  fireEvent.change(form.getByLabelText("Reviewed reason"), {
    target: { value: "Reviewed separate replacement case evidence" },
  });
  fireEvent.change(form.getByLabelText("Evidence reference"), {
    target: { value: "replacement-review-proof" },
  });
  fireEvent.click(form.getByRole("checkbox"));
  return form;
}
it("replacement approval binds complete original proof and accepts only explicitly selected delivered-copy defects", async () => {
  fixture = syntheticProduction("delivered");
  await open();
  fireEvent.click(
    screen.getByRole("button", { name: "Prepare replacement approval" }),
  );
  await screen.findByRole("form", { name: "Review replacement authorization" });
  const form = completeReview(
    "Review replacement authorization",
    "replacement-approval",
  );
  fireEvent.change(form.getByLabelText("Delivered-copy defect"), {
    target: { value: "DEFECTIVE" },
  });
  fireEvent.change(form.getByLabelText("Distinct incident reference"), {
    target: { value: "distinct-incident" },
  });
  fireEvent.change(form.getByLabelText("Replacement copies only"), {
    target: { value: "2" },
  });
  fireEvent.click(form.getByRole("checkbox"));
  fireEvent.click(
    form.getByRole("button", { name: "Approve delivered-copy replacement" }),
  );
  await form.findByText(/Evidence confirmed/);
  expect(JSON.parse(mutations[0].body)).toMatchObject({
    expectedAuthorizationSequence: 0,
    originalDeliveryEventId: "synthetic-original-delivery",
    reviewedRequirementsDigest: "a".repeat(64),
    incidentReference: "distinct-incident",
    incidentKind: "DEFECTIVE",
    quantity: 2,
    deliveredCopyReplacementConfirmed: true,
  });
  expect(mutations[0].body).not.toMatch(
    /shippingAddress|actorId|pricePence|printArtifactId/,
  );
});
it("replacement reservation freezes the approved digest and survives later holds through exact replay", async () => {
  await openReplacement();
  unknown = true;
  const form = within(
    screen.getByRole("form", {
      name: "Record separate replacement-run evidence",
    }),
  );
  fireEvent.change(form.getByLabelText("Original request key"), {
    target: { value: "replacement-reserve" },
  });
  fireEvent.click(form.getByRole("checkbox"));
  fireEvent.click(
    form.getByRole("button", { name: "Reserve approved replacement copies" }),
  );
  await form.findByText(/Outcome unconfirmed/);
  expect(
    (screen.getByRole("button", {
      name: "Close replacement review",
    }) as HTMLButtonElement).disabled,
  ).toBe(true);
  replacementHeld = true;
  fireEvent.click(
    screen.getByRole("button", { name: "Refresh replacement run" }),
  );
  await screen.findByText("Replacement terms held");
  fireEvent.click(form.getByRole("checkbox"));
  fireEvent.click(
    form.getByRole("button", { name: "Recover exact retained review" }),
  );
  await form.findByText(/Evidence confirmed/);
  expect(mutations[1]).toEqual(mutations[0]);
  expect(JSON.parse(mutations[0].body)).toEqual({
    requestKey: "replacement-reserve",
    requirementsDigest: "c".repeat(64),
    leaseSeconds: 300,
  });
});
it.each(["started", "expired-started", "foreign", "delivered"])(
  "replacement %s cannot be closed as unstarted or reassigned",
  async (mode) => {
    await openReplacement(mode);
    expect(
      screen.queryByRole("form", {
        name: "Review unstarted replacement closure",
      }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", {
        name: "Reserve approved replacement copies",
      }),
    ).toBeNull();
    if (mode === "foreign") {
      expect(
        screen.queryByRole("form", {
          name: "Record separate replacement-run evidence",
        }),
      ).toBeNull();
    }
    expect(screen.getByText(/replacement units only/)).toBeTruthy();
    expect(mutations).toHaveLength(0);
  },
);
it("replacement cumulative execution uses separate fences and authenticated exact-artifact link", async () => {
  await openReplacement("started");
  const form = within(
    screen.getByRole("form", {
      name: "Record separate replacement-run evidence",
    }),
  );
  fireEvent.change(form.getByLabelText("Operation"), {
    target: { value: "SHIPPED" },
  });
  fireEvent.change(form.getByLabelText("Original request key"), {
    target: { value: "replacement-shipped" },
  });
  fireEvent.change(
    form.getByLabelText("Observed cumulative replacement total"),
    { target: { value: "2" } },
  );
  fireEvent.change(form.getByLabelText("Evidence reference"), {
    target: { value: "replacement-shipping-proof" },
  });
  fireEvent.click(form.getByRole("checkbox"));
  fireEvent.click(
    form.getByRole("button", { name: "Record replacement shipped total" }),
  );
  await form.findByText(/Evidence confirmed/);
  expect(mutations[0].url).toContain(
    "/reprints/synthetic-reprint/claims/synthetic-reprint-claim/execution",
  );
  expect(JSON.parse(mutations[0].body)).toEqual({
    requestKey: "replacement-shipped",
    kind: "SHIPPED",
    claimSequence: 1,
    leaseEventSequence: 0,
    executionSequence: 2,
    quantity: 2,
    evidenceReference: "replacement-shipping-proof",
  });
  expect(
    screen.getByRole("link", { name: "Request exact replacement PDF" })
      .getAttribute("href"),
  ).toBe(
    "/api/admin/marketplace/production/reprints/synthetic-reprint/artifact",
  );
});
it("confirmed replacement delivery refreshes the case summary without changing original counts", async () => {
  await openReplacement("started");
  replacement.detail.claim!.progress.shippedQuantity = 2;
  fireEvent.click(
    screen.getByRole("button", { name: "Refresh replacement run" }),
  );
  const form = within(
    await screen.findByRole("form", {
      name: "Record separate replacement-run evidence",
    }),
  );
  await waitFor(() =>
    expect(
      form.getByRole("option", { name: "Record replacement delivered total" }),
    ).toBeTruthy()
  );
  fireEvent.change(form.getByLabelText("Operation"), {
    target: { value: "DELIVERED" },
  });
  fireEvent.change(form.getByLabelText("Original request key"), {
    target: { value: "replacement-delivered" },
  });
  fireEvent.change(
    form.getByLabelText("Observed cumulative replacement total"),
    { target: { value: "2" } },
  );
  fireEvent.change(form.getByLabelText("Evidence reference"), {
    target: { value: "replacement-delivery-proof" },
  });
  fetch.mockImplementationOnce(async (url: string, init?: RequestInit) => {
    mutations.push({ url, body: init!.body as string });
    replacement.detail.state = "DELIVERED";
    replacement.detail.claim!.progress.deliveredQuantity = 2;
    return Response.json({
      created: true,
      reservation: replacement.detail.claim!.reservation,
    });
  });
  fireEvent.click(form.getByRole("checkbox"));
  fireEvent.click(
    form.getByRole("button", { name: "Record replacement delivered total" }),
  );
  await form.findByText(/Evidence confirmed/);
  await waitFor(() =>
    expect(screen.getAllByText("2 replacement copies · DELIVERED"))
      .toHaveLength(2)
  );
  expect(screen.queryByText("2 replacement copies · UNRESOLVED")).toBeNull();
  expect(
    screen.getByText(
      "3 produced · 3 shipped · 3 delivered / 3 original reserved units",
    ),
  ).toBeTruthy();
});
it("finance deep links load exact jobs outside the overview page and open only the requested original item", async () => {
  fixture = syntheticProduction("expired-started");
  render(
    <AdminProductionDesk
      initialJobId="synthetic-job"
      initialItemId="synthetic-item"
    />,
  );
  await screen.findByRole("form", {
    name: "Review original started-run recovery",
  });
  expect(fetch.mock.calls[0][0]).toBe(
    "/api/admin/marketplace/production/overview?jobId=synthetic-job",
  );
  expect(mutations).toHaveLength(0);
});
it("exact sold descriptor links to authenticated retained artifact, never latest submission/storage URLs", async () => {
  await open();
  fireEvent.click(screen.getByRole("button", { name: "Close item" }));
  fireEvent.click(
    screen.getByRole("button", { name: "Inspect exact manifest" }),
  );
  const link = await screen.findByRole("link", {
    name: "Request retained print PDF",
  });
  expect(link.getAttribute("href")).toBe(
    "/api/admin/marketplace/production/jobs/synthetic-job/items/synthetic-item/artifact",
  );
  expect(document.body.textContent).not.toMatch(
    /storageKey|principalHash|payloadDigest/,
  );
});
