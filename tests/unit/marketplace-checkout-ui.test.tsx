// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import MarketplaceCheckout from "@/components/marketplace/MarketplaceCheckout";
import CheckoutPage from "@/app/(protected)/checkout/page";
import {
  acceptanceResultSchema,
  customerCheckoutQuoteSchema,
  quoteMatchesBasket,
} from "@/lib/marketplace/checkout-contract";
import {
  checkoutRecoveryKey,
  checkoutRecoverySnapshot,
  clearCheckoutRecovery,
  clearQuotedBasket,
  decodeCheckoutRecovery,
  saveCheckoutRecovery,
} from "@/lib/marketplace/checkout-storage";
import {
  BASKET_STORAGE_KEY,
  updateStoredBasket,
} from "@/lib/marketplace/basket-storage";
import { syntheticCheckoutQuote } from "../fixtures/marketplace-orders";

const mocks = vi.hoisted(() => ({ auth: vi.fn(), controls: vi.fn() }));
vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock(
  "@/lib/prisma",
  () => ({ prisma: { marketplaceControl: { findUnique: mocks.controls } } }),
);
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`redirect:${path}`);
  },
}));
const buyer = "independent-buyer";
const request = {
  quoteId: "opaque-quote",
  requestKey: "original-request-key",
  acceptTerms: true as const,
  licenseVersion: "personal-use-v1" as const,
};
const fetchMock = vi.fn<typeof fetch>();
const selection = (digital = false) => ({
  version: 1 as const,
  lines: syntheticCheckoutQuote(digital).lines.map((
    { listingId, versionId, format, quantity },
  ) => ({ listingId, versionId, format, quantity })),
});
const quoteRequest = () =>
  fetchMock.mock.calls.filter(([url]) => url === "/api/marketplace/quotes");
const acceptRequest = () =>
  fetchMock.mock.calls.filter(([url]) => url === "/api/marketplace/checkout");
function mount(digital = false, enabled = true) {
  localStorage.setItem(BASKET_STORAGE_KEY, JSON.stringify(selection(digital)));
  return render(<MarketplaceCheckout buyerId={buyer} enabled={enabled} />);
}
async function review(digital = false) {
  fireEvent.click(screen.getByRole("checkbox", { name: /billing\/tax/ }));
  if (!digital) {
    for (
      const [label, value] of [
        ["Recipient name", "Émilie Buyer"],
        ["Address line 1", "1 Synthetic Road"],
        ["Town or city", "London"],
        ["UK postcode", "SW1A 1AA"],
      ]
    ) {
      fireEvent.change(screen.getByLabelText(label, { exact: true }), {
        target: { value },
      });
    }
  }
  fetchMock.mockResolvedValueOnce(
    Response.json({ quote: syntheticCheckoutQuote(digital) }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Request itemized quote" }),
  );
  await screen.findByText(/Quote reference: opaque-quote/);
}
const acceptButton = () =>
  screen.getByRole("button", { name: "Accept quote and create order" });
function consent() {
  fireEvent.click(
    screen.getByRole("checkbox", { name: /I accept this itemized/ }),
  );
}
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.resetAllMocks();
  vi.stubGlobal("fetch", fetchMock);
  mocks.auth.mockResolvedValue({ user: { id: buyer } });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
it("requires login with a local callback, and never derives readiness from a client flag", async () => {
  mocks.auth.mockResolvedValueOnce(null);
  await expect(CheckoutPage()).rejects.toThrow(
    "redirect:/login?callbackUrl=%2Fcheckout",
  );
  render(await CheckoutPage());
  expect(screen.getByText("Not open for new orders yet.")).toBeDefined();
  expect(mocks.controls).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});
it("does not fetch or discard a saved basket while sales are gated", () => {
  mount(false, false);
  expect(screen.getByText("Not open for new orders yet.")).toBeDefined();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(JSON.parse(localStorage.getItem(BASKET_STORAGE_KEY)!)).toEqual(
    selection(),
  );
});
it.each([false, true])(
  "reviews exact itemized formats and requires fresh explicit consent (digital-only: %s)",
  async (digital) => {
    mount(digital);
    expect(fetchMock).not.toHaveBeenCalled();
    await review(digital);
    expect(acceptButton().matches(":disabled")).toBe(true);
    expect(screen.getAllByText("The accepted moon")).toHaveLength(
      digital ? 1 : 2,
    );
    expect(screen.getByText(/Included: print\/fold PDF, reading PDF/))
      .toBeDefined();
    expect(screen.queryByLabelText("Recipient name") === null).toBe(digital);
    expect(JSON.parse(quoteRequest()[0][1]!.body as string)).toMatchObject({
      billingCountry: "GB",
      shippingAddress: digital ? null : { name: "Émilie Buyer", country: "GB" },
    });
    consent();
    expect(acceptButton().matches(":disabled")).toBe(false);
    fireEvent.change(screen.getByLabelText("Pricing code (optional)"), {
      target: { value: "SUMMER" },
    });
    expect(
      screen.queryByRole("button", { name: "Accept quote and create order" }),
    ).toBeNull();
    expect(acceptRequest()).toHaveLength(0);
  },
);
it("permits digital review with physical sales unavailable and no delivery inputs", async () => {
  localStorage.setItem(BASKET_STORAGE_KEY, JSON.stringify(selection(true)));
  render(
    <MarketplaceCheckout
      buyerId={buyer}
      enabled
      availability={{ DIGITAL: true, PHYSICAL: false }}
    />,
  );
  await review(true);
  consent();
  expect(acceptButton().matches(":disabled")).toBe(false);
  expect(screen.queryByLabelText("Recipient name")).toBeNull();
  expect(JSON.parse(quoteRequest()[0][1]!.body as string).shippingAddress)
    .toBeNull();
});
it.each([false, true])(
  "keeps the entire basket when a selected format is unavailable (digital-only: %s)",
  (digital) => {
    localStorage.setItem(
      BASKET_STORAGE_KEY,
      JSON.stringify(selection(digital)),
    );
    render(
      <MarketplaceCheckout
        buyerId={buyer}
        enabled
        availability={{ DIGITAL: !digital, PHYSICAL: digital }}
      />,
    );
    expect(screen.getByRole("region", { name: "Selected format unavailable" }))
      .toBeDefined();
    expect(
      screen.getByRole("link", { name: "Review and explicitly revise basket" })
        .getAttribute("href"),
    ).toBe("/basket");
    expect(screen.queryByRole("button", { name: "Request itemized quote" }))
      .toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem(BASKET_STORAGE_KEY)!)).toEqual(
      selection(digital),
    );
  },
);
it("withdraws fresh acceptance when format hints change without erasing the reviewed basket", async () => {
  const view = mount(true);
  await review(true);
  consent();
  view.rerender(
    <MarketplaceCheckout
      buyerId={buyer}
      enabled
      availability={{ DIGITAL: false, PHYSICAL: true }}
    />,
  );
  expect(
    screen.queryByRole("button", { name: "Accept quote and create order" }),
  ).toBeNull();
  expect(acceptRequest()).toHaveLength(0);
  expect(JSON.parse(localStorage.getItem(BASKET_STORAGE_KEY)!)).toEqual(
    selection(true),
  );
});
it("recovers the exact original request with both format hints off", async () => {
  saveCheckoutRecovery(buyer, request);
  localStorage.setItem(BASKET_STORAGE_KEY, JSON.stringify(selection()));
  render(
    <MarketplaceCheckout
      buyerId={buyer}
      enabled={false}
      availability={{ DIGITAL: false, PHYSICAL: false }}
    />,
  );
  fetchMock.mockResolvedValueOnce(
    Response.json({ order: { id: "original-order" }, created: false }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Recover original request" }),
  );
  await screen.findByText("Your order is recorded.");
  expect(JSON.parse(acceptRequest()[0][1]!.body as string)).toEqual(request);
  expect(quoteRequest()).toHaveLength(0);
  expect(JSON.parse(localStorage.getItem(BASKET_STORAGE_KEY)!)).toEqual(
    selection(),
  );
});
it("invalidates an old quote immediately when another tab changes the basket", async () => {
  mount(true);
  await review(true);
  consent();
  act(() =>
    updateStoredBasket({
      kind: "ADD",
      line: {
        listingId: "another",
        versionId: "another-edition",
        format: "DIGITAL",
        quantity: 1,
      },
    })
  );
  expect(
    screen.getByText(
      "Your selections changed. Request and review a fresh quote.",
    ),
  ).toBeDefined();
  expect(acceptRequest()).toHaveLength(0);
});
it("does not display a slow preview response for a newer selection", async () => {
  mount(true);
  fireEvent.click(screen.getByRole("checkbox", { name: /billing\/tax/ }));
  let resolve!: (response: Response) => void;
  fetchMock.mockImplementationOnce(() =>
    new Promise((done) => {
      resolve = done;
    })
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Request itemized quote" }),
  );
  act(() => updateStoredBasket({ kind: "CLEAR" }));
  await act(async () => {
    resolve(Response.json({ quote: syntheticCheckoutQuote(true) }));
  });
  expect(screen.queryByText("The accepted moon")).toBeNull();
  expect(acceptRequest()).toHaveLength(0);
});
it("persists acceptance identity before sending once, then clears only the unchanged basket", async () => {
  mount(true);
  await review(true);
  consent();
  fetchMock.mockImplementationOnce(async (_url, init) => {
    const sent = JSON.parse(init!.body as string);
    expect(JSON.parse(sessionStorage.getItem(checkoutRecoveryKey(buyer))!))
      .toEqual(sent);
    expect(Object.keys(sent).sort()).toEqual([
      "acceptTerms",
      "licenseVersion",
      "quoteId",
      "requestKey",
    ]);
    return Response.json({ order: { id: "sealed-order" }, created: true });
  });
  fireEvent.click(acceptButton());
  await screen.findByText("Your order is recorded.");
  expect(acceptRequest()).toHaveLength(1);
  expect(
    screen.getByRole("link", { name: "Open original order and payment status" })
      .getAttribute("href"),
  ).toBe("/dashboard/orders/sealed-order");
  expect(JSON.parse(localStorage.getItem(BASKET_STORAGE_KEY)!).lines).toEqual(
    [],
  );
  expect(sessionStorage.getItem(checkoutRecoveryKey(buyer))).toBeNull();
  expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/pay")))
    .toBe(false);
});
it.each([401, 429, 503])(
  "retains the same request after a %s response and across component reload",
  async (status) => {
    const view = mount(true);
    await review(true);
    consent();
    fetchMock.mockResolvedValueOnce(
      Response.json({ error: "Unconfirmed original request" }, { status }),
    );
    fireEvent.click(acceptButton());
    await screen.findByRole("button", { name: "Recover original request" });
    const original = sessionStorage.getItem(checkoutRecoveryKey(buyer));
    expect(original).toBeTruthy();
    view.unmount();
    render(<MarketplaceCheckout buyerId={buyer} enabled={false} />);
    fetchMock.mockResolvedValueOnce(
      Response.json({ order: { id: "original-order" }, created: false }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Recover original request" }),
    );
    await screen.findByText("Your order is recorded.");
    expect(acceptRequest().map(([, init]) => init!.body)).toEqual([
      original,
      original,
    ]);
    expect(JSON.parse(localStorage.getItem(BASKET_STORAGE_KEY)!)).toEqual(
      selection(true),
    );
  },
);
it("retains unknown network outcomes and malformed success responses without enabling another purchase", async () => {
  mount(true);
  await review(true);
  consent();
  fetchMock.mockRejectedValueOnce(new Error("Network interrupted"));
  fireEvent.click(acceptButton());
  await screen.findByText("Network interrupted");
  const original = sessionStorage.getItem(checkoutRecoveryKey(buyer));
  fetchMock.mockResolvedValueOnce(
    Response.json({ order: { id: "https://evil.invalid" }, created: true }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Recover original request" }),
  );
  await screen.findByText(/response could not be verified/);
  expect(sessionStorage.getItem(checkoutRecoveryKey(buyer))).toBe(original);
  expect(screen.queryByText("Your order is recorded.")).toBeNull();
  expect(screen.queryByRole("button", { name: "Request itemized quote" }))
    .toBeNull();
});
it("allows a fresh reviewed preview only after a fenced quote-review rejection", async () => {
  mount(true);
  await review(true);
  consent();
  fetchMock.mockResolvedValueOnce(
    Response.json({ error: "Quote expired", code: "QUOTE_REVIEW_REQUIRED" }, {
      status: 409,
    }),
  );
  fireEvent.click(acceptButton());
  await screen.findByText("Quote expired");
  expect(sessionStorage.getItem(checkoutRecoveryKey(buyer))).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Accept quote and create order" }),
  ).toBeNull();
  expect(
    screen.getByRole("button", { name: "Request itemized quote" }).matches(
      ":disabled",
    ),
  ).toBe(false);
});
it("never replaces a conflicted request key with a new acceptance", async () => {
  mount(true);
  await review(true);
  consent();
  fetchMock.mockResolvedValueOnce(
    Response.json({
      error: "Request key conflict",
      code: "REQUEST_KEY_CONFLICT",
    }, { status: 409 }),
  );
  fireEvent.click(acceptButton());
  await screen.findByText("Request key conflict");
  expect(sessionStorage.getItem(checkoutRecoveryKey(buyer))).not.toBeNull();
  expect(screen.queryByRole("button", { name: "Request itemized quote" }))
    .toBeNull();
});
it("leaves a newly edited basket intact after delayed successful acceptance", async () => {
  mount(true);
  await review(true);
  consent();
  let resolve!: (response: Response) => void;
  fetchMock.mockImplementationOnce(() =>
    new Promise((done) => {
      resolve = done;
    })
  );
  fireEvent.click(acceptButton());
  const added = {
    listingId: "another",
    versionId: "another-edition",
    format: "DIGITAL" as const,
    quantity: 1,
  };
  act(() => updateStoredBasket({ kind: "ADD", line: added }));
  await act(async () => {
    resolve(Response.json({ order: { id: "sealed-order" }, created: true }));
  });
  expect(JSON.parse(localStorage.getItem(BASKET_STORAGE_KEY)!).lines)
    .toContainEqual(added);
  expect(screen.getByText(/basket was kept/)).toBeDefined();
});
it("blocks acceptance if recovery cannot be saved, without erasing the selection", async () => {
  mount(true);
  await review(true);
  consent();
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("Quota");
  });
  fireEvent.click(acceptButton());
  await screen.findByText(/recovery could not be saved/);
  expect(acceptRequest()).toHaveLength(0);
  expect(JSON.parse(localStorage.getItem(BASKET_STORAGE_KEY)!)).toEqual(
    selection(true),
  );
});
it("keeps a confirmed order visible even if browser cleanup fails", async () => {
  mount(true);
  await review(true);
  consent();
  fetchMock.mockImplementationOnce(async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("Quota");
    });
    return Response.json({ order: { id: "sealed-order" }, created: true });
  });
  fireEvent.click(acceptButton());
  await screen.findByText("Your order is recorded.");
  expect(screen.getByText(/Browser cleanup failed/)).toBeDefined();
});
it("does not accept expired or license-less quotes", async () => {
  mount(true);
  fireEvent.click(screen.getByRole("checkbox", { name: /billing\/tax/ }));
  fetchMock.mockResolvedValueOnce(
    Response.json({ quote: syntheticCheckoutQuote(true, Date.now() - 1) }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Request itemized quote" }),
  );
  await screen.findByText(/This quote expired/);
  expect(acceptButton().matches(":disabled")).toBe(true);
  fetchMock.mockResolvedValueOnce(
    Response.json({
      quote: { ...syntheticCheckoutQuote(true), license: null },
    }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Request itemized quote" }),
  );
  await screen.findByText(/no approved license snapshot/);
  expect(acceptRequest()).toHaveLength(0);
});
it("isolates recovery by buyer and refuses malformed/oversized saved requests", () => {
  saveCheckoutRecovery(buyer, request);
  expect(decodeCheckoutRecovery(checkoutRecoverySnapshot("another-buyer")))
    .toEqual({ state: "READY", request: null });
  expect(() => saveCheckoutRecovery(buyer, { ...request, quoteId: "other" }))
    .toThrow("original");
  expect(() => clearCheckoutRecovery(buyer, { ...request, quoteId: "other" }))
    .toThrow("changed");
  expect(decodeCheckoutRecovery("{")).toEqual({ state: "BLOCKED" });
  expect(decodeCheckoutRecovery("x".repeat(4097))).toEqual({
    state: "BLOCKED",
  });
  expect(() =>
    saveCheckoutRecovery(
      "other",
      { ...request, amountMinor: 199 } as typeof request,
    )
  ).toThrow();
});
it("blocks unreadable recovery instead of silently discarding an unknown outcome", () => {
  sessionStorage.setItem(checkoutRecoveryKey(buyer), "{broken");
  mount(true);
  expect(screen.getByText(/recovery is unavailable or unreadable/))
    .toBeDefined();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(checkoutRecoveryKey(buyer))).toBe("{broken");
});
it("only clears an equal, readable quoted basket and rejects forged result destinations", () => {
  localStorage.setItem(BASKET_STORAGE_KEY, "{broken");
  expect(clearQuotedBasket(selection())).toBe(false);
  expect(localStorage.getItem(BASKET_STORAGE_KEY)).toBe("{broken");
  expect(() =>
    acceptanceResultSchema.parse({
      created: true,
      order: { id: "//evil.invalid" },
    })
  ).toThrow();
  expect(quoteMatchesBasket(syntheticCheckoutQuote(), selection(true))).toBe(
    false,
  );
});
it.each([
  "chargePence",
  "currency",
  "commissionPence",
  "includedFiles",
  "quantity",
  "taxPence",
  "basketDiscountPence",
])("fails closed on incoherent or private quote fields: %s", (field) => {
  const quote = syntheticCheckoutQuote(true);
  const altered = field === "includedFiles" || field === "quantity"
    ? {
      ...quote,
      lines: [{ ...quote.lines[0], [field]: field === "quantity" ? 2 : [] }],
    }
    : {
      ...quote,
      [field]: field === "currency"
        ? "EUR"
        : field === "commissionPence"
        ? 10
        : quote[field as "chargePence" | "taxPence" | "basketDiscountPence"] +
          1,
    };
  expect(() => customerCheckoutQuoteSchema.parse(altered)).toThrow();
});
