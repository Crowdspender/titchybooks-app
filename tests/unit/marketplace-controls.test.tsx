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
import ListingEditor, {
  type ListingFields,
} from "@/components/marketplace/ListingEditor";
import {
  MarketplaceAdminForm,
  PublicMediaUpload,
} from "@/components/marketplace/MarketplaceAdminActions";

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
const request = vi.fn<typeof fetch>();
const initial: ListingFields = {
  versionId: "edition",
  title: "Little book",
  description: "A small story",
  categoryId: "category",
  tags: ["story"],
  physicalEnabled: true,
  digitalEnabled: false,
  coverMediaId: "cover",
  previewMediaId: null,
};
const props = {
  initial,
  listing: { id: "listing", slug: "little-book", revision: 7, status: "DRAFT" },
  editions: [{
    id: "edition",
    edition: 1,
    sourceSubmissionId: "source",
    titleSnapshot: "Little book",
    publicMedia: [{ id: "cover", kind: "COVER" as const }],
  }],
  categories: [{ id: "category", name: "Stories" }],
  policy: {
    id: "policy",
    version: "v1",
    text: "Test-only rights policy",
    textDigest: "a".repeat(64),
  },
  enabled: true,
};
const button = (name: string) => screen.getByRole("button", { name });
const disabled = (element: HTMLElement) => element.matches(":disabled");
function payload() {
  return JSON.parse(String(request.mock.calls[0][1]?.body));
}
beforeEach(() => {
  vi.clearAllMocks();
  request.mockReset();
  request.mockResolvedValue(Response.json({ listing: props.listing }));
  vi.stubGlobal("fetch", request);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("binds consent to the saved revision and clears it whenever metadata changes", () => {
  render(<ListingEditor {...props} />);
  const consent = screen.getByRole("checkbox", { name: /I have read/ });
  expect(disabled(button("Request commercial review"))).toBe(true);
  fireEvent.click(consent);
  expect(disabled(button("Request commercial review"))).toBe(false);
  fireEvent.change(screen.getByLabelText("Public title"), {
    target: { value: "Changed title" },
  });
  expect((consent as HTMLInputElement).checked).toBe(false);
  expect(disabled(consent)).toBe(true);
  expect(disabled(button("Request commercial review"))).toBe(true);
  expect(request).not.toHaveBeenCalled();
});
it("sends only exact saved consent and holds the lock through the success refresh", async () => {
  render(<ListingEditor {...props} />);
  fireEvent.click(screen.getByRole("checkbox", { name: /I have read/ }));
  fireEvent.click(button("Request commercial review"));
  await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1));
  expect(payload()).toEqual({
    action: "SUBMIT",
    data: {
      expectedRevision: 7,
      policyId: "policy",
      policyDigest: "a".repeat(64),
      accepted: true,
    },
  });
  fireEvent.click(button("Request commercial review"));
  expect(request).toHaveBeenCalledTimes(1);
  expect(disabled(button("Request commercial review"))).toBe(true);
  expect(disabled(button("Reload current state"))).toBe(false);
});
it("prevents double save while pending and normalizes comma tags", async () => {
  let resolve!: (response: Response) => void;
  request.mockImplementation(() =>
    new Promise<Response>((done) => {
      resolve = done;
    })
  );
  render(<ListingEditor {...props} />);
  fireEvent.change(screen.getByLabelText(/Tags, separated/), {
    target: { value: " story, , new " },
  });
  fireEvent.submit(button("Save as a new draft revision").closest("form")!);
  fireEvent.submit(button("Saving…").closest("form")!);
  expect(request).toHaveBeenCalledTimes(1);
  expect(payload().data).toMatchObject({
    tags: ["story", "new"],
    expectedRevision: 7,
  });
  expect(disabled(screen.getByLabelText("Public title"))).toBe(true);
  await act(async () => resolve(Response.json({ listing: props.listing })));
});
it("preserves withdrawal when listing gates are off and blocks disabled author actions", async () => {
  const view = render(<ListingEditor {...props} enabled={false} />);
  expect(disabled(button("Save as a new draft revision"))).toBe(true);
  fireEvent.click(button("Withdraw from the shop"));
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  expect(payload()).toEqual({ action: "WITHDRAW", expectedRevision: 7 });
  view.unmount();
  render(
    <ListingEditor
      {...props}
      listing={{ ...props.listing, status: "DISABLED" }}
    />,
  );
  expect(disabled(button("Withdraw from the shop"))).toBe(true);
  expect(disabled(button("Create a revised-edition draft"))).toBe(true);
});
it("uses the supported editor route for an explicit revised edition", async () => {
  request.mockResolvedValue(Response.json({ submission: { id: "new draft" } }));
  render(<ListingEditor {...props} />);
  fireEvent.click(button("Create a revised-edition draft"));
  await waitFor(() =>
    expect(router.push).toHaveBeenCalledWith("/create?submissionId=new%20draft")
  );
  expect(request.mock.calls[0][0]).toBe(
    "/api/submissions/source/revised-edition",
  );
  expect(request.mock.calls[0][1]?.method).toBe("POST");
});
it("retains an ambiguous error and requires reload instead of repeating a draft creation", async () => {
  request.mockRejectedValue(new TypeError("Connection lost"));
  render(<ListingEditor {...props} />);
  fireEvent.click(button("Create a revised-edition draft"));
  await screen.findByText(/Reload and check the saved state/);
  expect(disabled(button("Create a revised-edition draft"))).toBe(true);
  expect(disabled(button("Reload current state"))).toBe(false);
  expect(router.refresh).not.toHaveBeenCalled();
});
it("keeps a definite rejection visible and permits corrected input", async () => {
  request.mockResolvedValue(
    Response.json({ error: "The listing changed. Reload before continuing." }, {
      status: 409,
    }),
  );
  render(<ListingEditor {...props} />);
  fireEvent.submit(button("Save as a new draft revision").closest("form")!);
  await screen.findByText("The listing changed. Reload before continuing.");
  expect(disabled(screen.getByLabelText("Public title"))).toBe(false);
  expect(router.refresh).not.toHaveBeenCalled();
});
function reviewForm() {
  render(
    <MarketplaceAdminForm
      title="Record review"
      action="REVIEW"
      target={{ listingId: "listing" }}
      defaults={{ expectedRevision: 7 }}
      fields={[
        {
          name: "decision",
          label: "Decision",
          options: [{ value: "REJECT", label: "Reject" }, {
            value: "DISABLE",
            label: "Disable",
          }],
        },
        { name: "reason", label: "Evidence", multiline: true },
      ]}
    />,
  );
  fireEvent.change(screen.getByLabelText("Evidence"), {
    target: { value: "Test evidence" },
  });
}
it("requires renewed admin confirmation after a decision or evidence change", () => {
  reviewForm();
  expect(disabled(button("Record review"))).toBe(true);
  fireEvent.click(screen.getByRole("checkbox"));
  expect(disabled(button("Record review"))).toBe(false);
  fireEvent.change(screen.getByLabelText("Decision"), {
    target: { value: "DISABLE" },
  });
  expect(disabled(button("Record review"))).toBe(true);
});
it("retains numeric revision and only one admin action through refresh", async () => {
  reviewForm();
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(button("Record review"));
  await waitFor(() => expect(router.refresh).toHaveBeenCalled());
  expect(payload()).toEqual({
    action: "REVIEW",
    listingId: "listing",
    data: { expectedRevision: 7, decision: "REJECT", reason: "Test evidence" },
  });
  expect(disabled(button("Record review"))).toBe(true);
  expect(disabled(button("Reload current state"))).toBe(false);
});
it("does not clear or auto-refresh an ambiguous administrator response", async () => {
  request.mockResolvedValue(
    Response.json({ error: "Storage unavailable" }, { status: 503 }),
  );
  reviewForm();
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(button("Record review"));
  await screen.findByText(/Storage unavailable.*Reload and reconcile/);
  expect(router.refresh).not.toHaveBeenCalled();
  expect(disabled(button("Record review"))).toBe(true);
});
it("sends content-safety booleans with the version and expected revision", async () => {
  render(
    <MarketplaceAdminForm
      title="Record hold"
      action="SUSPENSION"
      target={{ versionId: "edition" }}
      defaults={{ expectedRevision: 3 }}
      fields={[
        {
          name: "suspended",
          label: "Hold",
          options: [{ value: "false", label: "Release" }],
        },
        { name: "reason", label: "Reason" },
      ]}
    />,
  );
  fireEvent.change(screen.getByLabelText("Reason"), {
    target: { value: "Resolved test hold" },
  });
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(button("Record hold"));
  await waitFor(() => expect(request).toHaveBeenCalled());
  expect(payload()).toEqual({
    action: "SUSPENSION",
    versionId: "edition",
    data: {
      expectedRevision: 3,
      suspended: false,
      reason: "Resolved test hold",
    },
  });
});
it("keeps upload validation local before a request begins", async () => {
  render(<PublicMediaUpload />);
  fireEvent.submit(button("Prepare private derivative").closest("form")!);
  await screen.findByText("Choose an image smaller than 8 MiB");
  expect(request).not.toHaveBeenCalled();
  expect(disabled(button("Prepare private derivative"))).toBe(false);
});
