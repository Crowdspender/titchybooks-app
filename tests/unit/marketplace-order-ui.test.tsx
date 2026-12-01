// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import MarketplaceOrderDetails from "@/components/orders/MarketplaceOrderDetails";
import OrderModeration from "@/components/admin/OrderModeration";
import OrderDetailPage from "@/app/(protected)/dashboard/orders/[id]/page";
import OrdersListPage from "@/app/(protected)/dashboard/orders/page";
import { marketplaceOrderView } from "@/lib/marketplace/order-readers";
import { formatCharge } from "@/lib/pricing/currency";
import { syntheticMarketplaceOrder } from "../fixtures/marketplace-orders";
import { fulfillmentOrderInclude } from "@/lib/marketplace/fulfillment-status";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  detail: vi.fn(),
  list: vi.fn(),
  user: vi.fn(),
  checkout: vi.fn(),
}));
vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock(
  "@/lib/prisma",
  () => ({
    prisma: {
      order: { findUnique: mocks.detail, findMany: mocks.list },
      user: { findUnique: mocks.user },
      $transaction: (work: (tx: unknown) => unknown) =>
        work({ order: { findUnique: mocks.detail, findMany: mocks.list } }),
    },
  }),
);
vi.mock("@/lib/stripe", () => ({ isStripeConfigured: () => true }));
vi.mock(
  "@/lib/marketplace/checkout-status",
  () => ({ marketplaceCheckoutAvailable: mocks.checkout }),
);
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`redirect:${path}`);
  },
  notFound: () => {
    throw new Error("not-found");
  },
  useRouter: () => ({ refresh: vi.fn() }),
}));
beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue({
    user: { id: "independent-buyer", role: "USER" },
  });
  mocks.detail.mockResolvedValue(syntheticMarketplaceOrder());
  mocks.list.mockResolvedValue([syntheticMarketplaceOrder()]);
  mocks.user.mockResolvedValue({ role: "USER" });
  mocks.checkout.mockResolvedValue(false);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it("renders accepted mixed items with itemized GBP discounts and tax, never costs or latest titles", () => {
  render(
    <MarketplaceOrderDetails
      order={marketplaceOrderView(syntheticMarketplaceOrder())}
    />,
  );
  expect(screen.getAllByText("The accepted moon")).toHaveLength(2);
  expect(screen.getAllByText(/Zoë · Edition 2/)).toHaveLength(2);
  expect(screen.getByText("Quantity discount")).toBeDefined();
  expect(screen.getByText("Émilie Buyer")).toBeDefined();
  expect(screen.getAllByText(formatCharge(1039, "GBP"))).toHaveLength(1);
  for (
    const secret of [
      "Changed newer edition",
      "HUF",
      "Original FX",
      "private/",
      "private-provider",
      "productionPence",
      "commissionPence",
    ]
  ) {
    expect(document.body.textContent).not.toContain(secret);
  }
});
it("digital-only detail shows its license/files with no physical address, pay or download action", async () => {
  mocks.detail.mockResolvedValue(syntheticMarketplaceOrder(true, false));
  render(
    await OrderDetailPage({
      params: Promise.resolve({ id: "marketplace-order" }),
      searchParams: Promise.resolve({ checkout: "success" }),
    }),
  );
  expect(screen.getByText("1 personal digital license")).toBeDefined();
  expect(screen.getByText(/Included files: print\/fold PDF/)).toBeDefined();
  expect(screen.queryByText("Shipping address")).toBeNull();
  expect(screen.queryByText(/reading PDF/)).toBeNull();
  expect(screen.queryByRole("button", { name: /^Pay now$/ })).toBeNull();
  expect(screen.getByRole("button", { name: "Refresh payment status" }))
    .toBeDefined();
  expect(screen.queryByRole("link", { name: /download/i })).toBeNull();
  expect(screen.getAllByText(/A checkout return URL is not proof of payment/))
    .toHaveLength(2);
  expect(document.body.textContent).not.toContain("HUF");
  expect(document.body.textContent).not.toContain("physical Vault receipt");
});
it("offers payment only on the original buyer-owned pending order with server readiness", async () => {
  mocks.checkout.mockResolvedValue(true);
  render(
    await OrderDetailPage({
      params: Promise.resolve({ id: "marketplace-order" }),
      searchParams: Promise.resolve({}),
    }),
  );
  expect(screen.getByRole("button", { name: /^Pay now$/ })).toBeDefined();
  expect(document.body.textContent).not.toContain("payment confirmed");
});
it.each(["PAID", "MANUAL_PAID", "PROCESSING", "REVIEW"])(
  "never offers another payment for persisted %s",
  async (paymentState) => {
    mocks.checkout.mockResolvedValue(true);
    mocks.detail.mockResolvedValue({
      ...syntheticMarketplaceOrder(),
      paymentState,
    });
    render(
      await OrderDetailPage({
        params: Promise.resolve({ id: "marketplace-order" }),
        searchParams: Promise.resolve({ checkout: "success" }),
      }),
    );
    expect(screen.queryByRole("button", { name: /^Pay now$/ })).toBeNull();
    expect(mocks.checkout).not.toHaveBeenCalled();
  },
);
it.each(["hold", "foreign-admin"])(
  "does not provide a payment action for %s even if readiness is true",
  async (mode) => {
    mocks.checkout.mockResolvedValue(true);
    if (mode === "hold") {
      mocks.detail.mockResolvedValue({
        ...syntheticMarketplaceOrder(),
        paymentHold: true,
      });
    } else {
      mocks.auth.mockResolvedValue({
        user: { id: "current-admin", role: "ADMIN" },
      });
      mocks.user.mockResolvedValue({ role: "ADMIN" });
    }
    render(
      await OrderDetailPage({
        params: Promise.resolve({ id: "marketplace-order" }),
        searchParams: Promise.resolve({}),
      }),
    );
    expect(screen.queryByRole("button", { name: /^Pay now$/ })).toBeNull();
    expect(mocks.checkout).not.toHaveBeenCalled();
  },
);
it("buyer history supports both marketplace formats without nullable legacy arithmetic", async () => {
  render(await OrdersListPage());
  expect(screen.getByText(/The accepted moon · Edition 2/)).toBeDefined();
  expect(
    screen.getByText(
      /3 physical copies · 1 digital licenses · GBP marketplace/,
    ),
  ).toBeDefined();
  expect(screen.getByText(formatCharge(1039, "GBP"))).toBeDefined();
  expect(document.body.textContent).not.toContain("HUF total");
  expect(mocks.list.mock.calls[0][0]).toMatchObject({
    where: { userId: "independent-buyer" },
    include: fulfillmentOrderInclude,
  });
});
it("blocks a stale administrator before rendering another buyer edition", async () => {
  mocks.auth.mockResolvedValue({
    user: { id: "revoked-admin", role: "ADMIN" },
  });
  await expect(
    OrderDetailPage({
      params: Promise.resolve({ id: "marketplace-order" }),
      searchParams: Promise.resolve({}),
    }),
  ).rejects.toThrow("redirect:/dashboard/orders");
});
it("admin marketplace rows are explicit read-only GBP orders with no legacy mutation controls", async () => {
  const view = {
    ...marketplaceOrderView(syntheticMarketplaceOrder(true)),
    user: {
      id: "independent-buyer",
      email: "buyer@example.invalid",
      name: "Émilie Buyer",
    },
    notes: "Synthetic operator note",
  };
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    expect(!init?.method || init.method === "GET").toBe(true);
    return Response.json(
      url.includes("payment-alerts")
        ? { alerts: [], events: [] }
        : { orders: [view] },
    );
  });
  vi.stubGlobal("fetch", fetch);
  render(<OrderModeration />);
  expect(await screen.findByText("Marketplace order marketpl")).toBeDefined();
  expect(screen.getByText(/Read-only marketplace order/)).toBeDefined();
  expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Payment history" })).toBeNull();
  expect(screen.queryByRole("combobox", { name: "Order status" })).toBeNull();
  expect(screen.queryByText(/Order status:/)).toBeNull();
  expect(document.body.textContent).not.toContain("HUF");
  expect(
    fetch.mock.calls.every(([, init]) =>
      !init?.method || init.method === "GET"
    ),
  ).toBe(true);
});
