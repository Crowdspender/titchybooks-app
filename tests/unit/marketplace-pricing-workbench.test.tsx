// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MarketplacePricingWorkbench } from "@/components/marketplace/MarketplacePricingWorkbench";
import {
  pricingInput,
  syntheticMarketplacePricing,
} from "../fixtures/marketplace-pricing";
import { calculateMarketplace } from "@/lib/marketplace/pricing/engine";

const router = vi.hoisted(() => ({ replace: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
const request = vi.fn<typeof fetch>();
class FakeWorker {
  static instances: FakeWorker[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  postMessage = vi.fn();
  terminate = vi.fn();
  constructor() {
    FakeWorker.instances.push(this);
  }
}
const draft = {
  kind: "STANDARD",
  code: null,
  startsAt: null,
  endsAt: null,
  configuration: syntheticMarketplacePricing(),
};
const props = {
  profile: {
    id: "profile",
    revision: 5,
    name: "Synthetic draft",
    draft,
  },
  versions: [{
    id: "version",
    number: 1,
    name: "Retained version",
    kind: "STANDARD",
    configuration: syntheticMarketplacePricing(),
    code: null,
    startsAt: null,
    endsAt: null,
  }],
  scenarios: [],
  evaluatedAt: "2030-01-01T00:00:00.000Z",
  scopedStates: [],
  scopedAvailable: true,
};
const scopedProps = {
  ...props,
  scopedStates: [
    {
      format: "DIGITAL" as const,
      generation: 3,
      action: "ACTIVATE" as const,
      versionId: "version",
    },
    {
      format: "PHYSICAL" as const,
      generation: 1,
      action: "DEACTIVATE" as const,
      versionId: "other-version",
    },
  ],
};
const button = (name: string) => screen.getByRole("button", { name });
const confirmation = () =>
  screen.getByRole("checkbox", { name: /I have reviewed these exact inputs/ });
const disabled = (element: HTMLElement) => element.matches(":disabled");
const payload = () => JSON.parse(String(request.mock.calls[0][1]?.body));
beforeEach(() => {
  vi.clearAllMocks();
  FakeWorker.instances = [];
  request.mockReset();
  request.mockResolvedValue(Response.json({ profile: props.profile }));
  vi.stubGlobal("fetch", request);
  vi.stubGlobal("Worker", FakeWorker);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
function confirm() {
  fireEvent.change(
    screen.getByLabelText("Audit explanation / commercial approval reference"),
    { target: { value: "Synthetic reviewed inputs" } },
  );
  fireEvent.click(confirmation());
}

it("starts with an incomplete unpublished scaffold and only the two permitted suggestions", () => {
  render(
    <MarketplacePricingWorkbench {...props} profile={null} versions={[]} />,
  );
  const scaffold = JSON.parse(
    (screen.getByLabelText(
      "Advanced profile configuration (JSON)",
    ) as HTMLTextAreaElement).value,
  );
  expect(scaffold.configuration.digital.basePence).toBe(199);
  expect(scaffold.configuration.physical.productionPence).toBe(25);
  expect(scaffold.configuration.physical.basePence).toBeNull();
  expect(scaffold.configuration.physical.tax.treatment).toBeNull();
  expect(disabled(button("Publish immutable version"))).toBe(true);
  expect(request).not.toHaveBeenCalled();
});
it("clears approval and disallows publishing after any unsaved commercial edit", () => {
  render(<MarketplacePricingWorkbench {...props} />);
  confirm();
  expect(disabled(button("Publish immutable version"))).toBe(false);
  fireEvent.change(
    screen.getByLabelText("Advanced profile configuration (JSON)"),
    { target: { value: JSON.stringify({ ...draft, code: "CHANGED" }) } },
  );
  expect((confirmation() as HTMLInputElement).checked).toBe(false);
  fireEvent.click(confirmation());
  expect(disabled(button("Publish immutable version"))).toBe(true);
});
it("binds publish approval to the saved revision and holds its lock after success", async () => {
  render(<MarketplacePricingWorkbench {...props} />);
  confirm();
  fireEvent.click(button("Publish immutable version"));
  await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1));
  expect(payload()).toEqual({
    action: "PUBLISH",
    profileId: "profile",
    data: {
      expectedRevision: 5,
      approved: true,
      evidenceReference: "Synthetic reviewed inputs",
    },
  });
  fireEvent.click(button("Publish immutable version"));
  expect(request).toHaveBeenCalledTimes(1);
  expect(disabled(button("Save draft"))).toBe(true);
  expect(disabled(button("Reload current state"))).toBe(false);
});
it("sends exact-version activation choices without accepting client calculation evidence", async () => {
  render(<MarketplacePricingWorkbench {...props} />);
  fireEvent.click(
    screen.getByRole("checkbox", { name: "Digital pricing reviewed" }),
  );
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: "Physical pricing and shipping reviewed",
    }),
  );
  fireEvent.change(
    screen.getByLabelText("Activation test postcodes (one per line)"),
    { target: { value: "SW1A 1AA\n SW2 1AA " } },
  );
  fireEvent.click(
    screen.getByRole("checkbox", { name: /I acknowledge calculated/ }),
  );
  fireEvent.change(
    screen.getByLabelText("Hard-limit exception explanation (optional)"),
    { target: { value: "Synthetic reviewed exception" } },
  );
  confirm();
  fireEvent.click(button("Activate selected scopes"));
  await waitFor(() => expect(router.refresh).toHaveBeenCalled());
  expect(payload()).toMatchObject({
    action: "ACTIVATE",
    data: {
      versionId: "version",
      expectedRevision: 5,
      formats: ["DIGITAL", "PHYSICAL"],
      expectedGenerations: { DIGITAL: 0, PHYSICAL: 0 },
      hardLimitOverrideReason: "Synthetic reviewed exception",
      acknowledgeWarnings: true,
      acknowledgeManualQuotes: false,
    },
  });
  expect(payload().data.destinations).toHaveLength(2);
  expect(payload().data).not.toHaveProperty("activationEvidence");
});
it("sends the exact reviewed-format generations and never a legacy whole-profile decision", async () => {
  render(<MarketplacePricingWorkbench {...scopedProps} />);
  fireEvent.click(
    screen.getByRole("checkbox", { name: "Digital pricing reviewed" }),
  );
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: "Physical pricing and shipping reviewed",
    }),
  );
  confirm();
  fireEvent.click(button("Activate selected scopes"));
  await waitFor(() => expect(router.refresh).toHaveBeenCalled());
  expect(payload().data).toMatchObject({
    formats: ["DIGITAL", "PHYSICAL"],
    expectedGenerations: { DIGITAL: 3, PHYSICAL: 1 },
  });
});
it("refuses to re-activate a scope that already runs the selected version", () => {
  render(<MarketplacePricingWorkbench {...scopedProps} />);
  fireEvent.click(
    screen.getByRole("checkbox", { name: "Digital pricing reviewed" }),
  );
  confirm();
  expect(disabled(button("Activate selected scopes"))).toBe(true);
  expect(request).not.toHaveBeenCalled();
});
it("withdraws only currently active scopes with their generations and no legacy revision", async () => {
  render(<MarketplacePricingWorkbench {...scopedProps} />);
  confirm();
  fireEvent.click(button("Withdraw active scopes"));
  await waitFor(() => expect(router.refresh).toHaveBeenCalled());
  expect(payload()).toEqual({
    action: "DEACTIVATE",
    profileId: "profile",
    data: {
      formats: ["DIGITAL"],
      expectedGenerations: { DIGITAL: 3 },
      reason: "Synthetic reviewed inputs",
    },
  });
});
it("blocks scoped decisions when retained scope state cannot be read", () => {
  render(
    <MarketplacePricingWorkbench {...scopedProps} scopedAvailable={false} />,
  );
  fireEvent.click(
    screen.getByRole("checkbox", { name: "Digital pricing reviewed" }),
  );
  confirm();
  expect(disabled(button("Activate selected scopes"))).toBe(true);
  expect(disabled(button("Withdraw active scopes"))).toBe(true);
  expect(screen.getByText(/Scoped pricing state could not be read/))
    .toBeTruthy();
  expect(request).not.toHaveBeenCalled();
});
it("offers no withdrawal when the profile has no active scope", () => {
  render(<MarketplacePricingWorkbench {...props} />);
  confirm();
  expect(disabled(button("Withdraw active scopes"))).toBe(true);
  expect(request).not.toHaveBeenCalled();
});
it("requires a reviewed format and clears consent when that choice changes", () => {
  render(<MarketplacePricingWorkbench {...props} />);
  confirm();
  expect(disabled(button("Activate selected scopes"))).toBe(true);
  expect(
    disabled(screen.getByLabelText("Activation test postcodes (one per line)")),
  ).toBe(true);
  fireEvent.click(
    screen.getByRole("checkbox", { name: "Digital pricing reviewed" }),
  );
  expect((confirmation() as HTMLInputElement).checked).toBe(false);
  fireEvent.click(confirmation());
  expect(disabled(button("Activate selected scopes"))).toBe(false);
  fireEvent.click(
    screen.getByRole("checkbox", { name: "Digital pricing reviewed" }),
  );
  expect((confirmation() as HTMLInputElement).checked).toBe(false);
  expect(disabled(button("Activate selected scopes"))).toBe(true);
  expect(request).not.toHaveBeenCalled();
});
it("sends digital-only qualification with no shipping destinations or dormant-format approval", async () => {
  render(<MarketplacePricingWorkbench {...props} />);
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: "Physical pricing and shipping reviewed",
    }),
  );
  fireEvent.change(
    screen.getByLabelText("Activation test postcodes (one per line)"),
    { target: { value: "SW1A 1AA" } },
  );
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: "Physical pricing and shipping reviewed",
    }),
  );
  fireEvent.click(
    screen.getByRole("checkbox", { name: "Digital pricing reviewed" }),
  );
  confirm();
  fireEvent.click(button("Activate selected scopes"));
  await waitFor(() => expect(router.refresh).toHaveBeenCalled());
  expect(payload().data).toMatchObject({
    formats: ["DIGITAL"],
    destinations: [],
  });
  expect(payload().data).not.toHaveProperty("activationEvidence");
});
it("runs digital presets without physical quantities or delivery facts and invalidates old results", () => {
  render(<MarketplacePricingWorkbench {...props} />);
  fireEvent.click(button("Calculate custom basket"));
  const old = FakeWorker.instances[0];
  fireEvent.change(screen.getByLabelText("Preset format"), {
    target: { value: "DIGITAL" },
  });
  expect(old.terminate).toHaveBeenCalled();
  const input = JSON.parse(
    (screen.getByLabelText(
      "Custom title / format mix and destination (JSON)",
    ) as HTMLTextAreaElement).value,
  );
  expect(input.destination).toEqual({ billingCountry: "GB" });
  expect(input.lines).toHaveLength(1);
  expect(input.lines[0]).toMatchObject({ format: "DIGITAL", quantity: 1 });
  expect(disabled(button("Calculate quantity ranges"))).toBe(true);
  expect(disabled(button("Maximum additional discount"))).toBe(true);
  fireEvent.click(button("Run all seven presets"));
  expect(FakeWorker.instances[1].postMessage).toHaveBeenCalledWith({
    mode: "PRESETS",
    configuration: draft.configuration,
    input,
    format: "DIGITAL",
  });
  expect(request).not.toHaveBeenCalled();
});
it("locks unknown outcomes and permits correction after explicit validation rejection", async () => {
  request.mockRejectedValueOnce(new Error("Connection lost"));
  const view = render(<MarketplacePricingWorkbench {...props} />);
  confirm();
  fireEvent.click(button("Save draft"));
  await waitFor(() =>
    expect(screen.getByText(/Reload and reconcile before retrying/))
      .toBeTruthy()
  );
  expect(disabled(button("Save draft"))).toBe(true);
  view.unmount();
  request.mockResolvedValueOnce(
    Response.json({ error: "Configuration is incomplete" }, { status: 400 }),
  );
  render(<MarketplacePricingWorkbench {...props} />);
  confirm();
  fireEvent.click(button("Save draft"));
  await waitFor(() =>
    expect(screen.getByText("Configuration is incomplete")).toBeTruthy()
  );
  expect(disabled(button("Save draft"))).toBe(false);
});
it("invalidates stale worker results when configuration changes and releases the worker", () => {
  const view = render(<MarketplacePricingWorkbench {...props} />);
  fireEvent.change(
    screen.getByLabelText("Custom title / format mix and destination (JSON)"),
    { target: { value: JSON.stringify(pricingInput()) } },
  );
  fireEvent.click(button("Calculate custom basket"));
  const worker = FakeWorker.instances[0];
  expect(worker.postMessage).toHaveBeenCalledWith({
    mode: "CUSTOM",
    configuration: draft.configuration,
    input: pricingInput(),
  });
  fireEvent.change(
    screen.getByLabelText("Advanced profile configuration (JSON)"),
    { target: { value: "{}" } },
  );
  act(() =>
    worker.onmessage?.({
      data: {
        mode: "CUSTOM",
        value: calculateMarketplace(draft.configuration, pricingInput()),
      },
    })
  );
  expect(screen.queryByText("Estimated gross contribution", { exact: true }))
    .toBeNull();
  expect(worker.terminate).toHaveBeenCalled();
  fireEvent.click(button("Calculate quantity ranges"));
  const second = FakeWorker.instances[1];
  view.unmount();
  expect(second.terminate).toHaveBeenCalled();
});
it("terminates the worker and clears the busy state when setup fails", () => {
  render(<MarketplacePricingWorkbench {...props} />);
  const postMessage = vi.fn(() => {
    throw new Error("worker rejected input");
  });
  vi.stubGlobal(
    "Worker",
    class extends FakeWorker {
      postMessage = postMessage;
    },
  );
  fireEvent.click(button("Calculate custom basket"));
  expect(postMessage).toHaveBeenCalledTimes(1);
  expect(FakeWorker.instances[0].terminate).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("alert").textContent).toContain(
    "worker rejected input",
  );
  expect(disabled(button("Calculate quantity ranges"))).toBe(false);
});
it("formats additional basis points as percentage points", () => {
  render(<MarketplacePricingWorkbench {...props} />);
  fireEvent.click(button("Maximum additional discount"));
  act(() =>
    FakeWorker.instances[0].onmessage?.({
      data: {
        mode: "MAXIMUM",
        value: {
          additionalBps: 1250,
          totalBasketBps: 1750,
          result: calculateMarketplace(draft.configuration, pricingInput()),
        },
      },
    })
  );
  expect(
    screen.getByText(
      "Maximum additional discount: 12.50 percentage points; total physical basket rate 17.50%.",
    ),
  ).toBeTruthy();
});
it("shows exact contribution and distinct physical/digital metrics from the shared engine", () => {
  render(<MarketplacePricingWorkbench {...props} />);
  fireEvent.click(button("Calculate custom basket"));
  act(() =>
    FakeWorker.instances[0].onmessage?.({
      data: {
        mode: "CUSTOM",
        value: calculateMarketplace(draft.configuration, pricingInput()),
      },
    })
  );
  expect(screen.getByText("Estimated gross contribution", { exact: true }))
    .toBeTruthy();
  expect(screen.getByText("Contribution per physical copy")).toBeTruthy();
  expect(screen.getByText("Shipping tax")).toBeTruthy();
  expect(screen.getAllByText("£0.90").length).toBeGreaterThan(0);
});
it("does not issue a write for invalid local JSON and binds saved scenarios to the saved draft", async () => {
  render(<MarketplacePricingWorkbench {...props} />);
  fireEvent.change(
    screen.getByLabelText("Advanced profile configuration (JSON)"),
    { target: { value: "{" } },
  );
  confirm();
  fireEvent.click(button("Save draft"));
  await waitFor(() => expect(disabled(button("Save draft"))).toBe(false));
  expect(request).not.toHaveBeenCalled();
  expect(disabled(button("Save exact scenario"))).toBe(true);
});
