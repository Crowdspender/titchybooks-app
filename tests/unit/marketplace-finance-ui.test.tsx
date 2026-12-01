// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import FinanceAction from "@/components/marketplace/FinanceAction";
import AdminFinanceDesk from "@/components/marketplace/AdminFinanceDesk";
import OrderFinancePanel from "@/components/marketplace/OrderFinancePanel";
import AuthorEarningsLedger from "@/components/marketplace/AuthorEarningsLedger";
import { formatGbpPence } from "@/lib/marketplace/finance-format";
import type {
  AdminFinanceOverview,
  AdminOrderFinance,
  AuthorEarnings,
} from "@/lib/marketplace/finance-readers";

const m = vi.hoisted(() => ({ refresh: vi.fn(), fetch: vi.fn() }));
vi.mock(
  "next/navigation",
  () => ({ useRouter: () => ({ refresh: m.refresh }) }),
);
vi.mock(
  "next/link",
  () => ({
    default: (
      { children, href, ...props }: React.AnchorHTMLAttributes<
        HTMLAnchorElement
      >,
    ) => <a href={href} {...props}>{children}</a>,
  }),
);
beforeEach(() => {
  m.refresh.mockReset();
  m.fetch.mockReset();
  vi.stubGlobal("fetch", m.fetch);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const date = "2026-01-02T12:00:00Z";
const author: AuthorEarnings = {
  currency: "GBP",
  earnedPence: "123",
  pendingPence: "23",
  availablePence: "-10",
  paidPence: "100",
  reservedPence: "10",
  page: 2,
  hasNext: true,
  payoutsHasNext: false,
  listedPublications: 1,
  sales: {
    physicalUnits: "3",
    digitalLicenses: "1",
    originalGrossPence: "9007199254740993123",
    originalNetPence: "400",
    refundedGrossPence: "50",
  },
  entries: [{
    id: "entry",
    orderId: "original-order",
    orderItemId: "original-item",
    versionId: "sold-version",
    kind: "REVERSAL",
    quantity: 1,
    eligibleNetPence: 2,
    amountPence: "-1",
    createdAt: date,
    title: "The Moon’s Small Library",
    edition: 2,
    format: "DIGITAL",
  }],
  payouts: [{
    id: "payout",
    amountPence: "100",
    status: "RESERVED",
    createdAt: date,
    paidAt: null,
  }],
};
const overview: AdminFinanceOverview = {
  page: 1,
  hasNext: false,
  checkoutCancellations: [],
  refunds: [],
  policies: [],
  payouts: [{
    id: "payout",
    authorId: "author",
    requestKey: "original-reservation-key",
    amountPence: "100",
    status: "RESERVED",
    createdAt: date,
    result: null,
    observationCount: 1,
    observations: [{
      id: "observation",
      createdAt: date,
      explanation: "Bank status remains unknown; reconcile original transfer.",
    }],
  }],
};
const order: AdminOrderFinance = {
  id: "original-order",
  source: "STRIPE",
  paymentState: null,
  paymentHold: true,
  cleanPayment: false,
  physicalCommissions: [],
  status: "PAID",
  unpaidCancellationSafe: false,
  cancellations: [],
  cancellationsHasNext: false,
  checkoutCancellation: null,
  checkoutCancellationRequestable: false,
  checkoutRecovery: {
    unfinishedDispatches: "0",
    unknownDispatches: "0",
    untrackedAttempts: "0",
    observationsHasNext: false,
    observations: [],
  },
  unresolvedRefunds: 0,
  fingerprint: "a".repeat(64),
  amountPence: "1000",
  shippingPence: "100",
  remainingShippingPence: "100",
  items: [{
    id: "original-item",
    authorId: "author",
    versionId: "sold-version",
    title: "The Moon’s Small Library",
    edition: 2,
    format: "DIGITAL",
    quantity: 1,
    grossPence: "900",
    remainingGrossPence: "900",
    remainingQuantity: 1,
  }],
  providerRefunds: [{
    id: "re_external",
    status: "succeeded",
    amountPence: "3",
    currency: "GBP",
  }],
  disputes: [],
  losses: [],
  lossesHasNext: false,
  page: 1,
  hasNext: false,
  refunds: [{
    id: "refund",
    requestKey: "original-refund-key",
    reason: "Synthetic reviewed reservation",
    source: "STRIPE",
    amountPence: "3",
    shippingPence: "0",
    external: false,
    status: "RESERVED",
    providerRefundId: null,
    dispatched: false,
    observations: [],
    createdAt: date,
    allocations: [{
      orderItemId: "original-item",
      canceledQuantity: 0,
      grossPence: "3",
      taxPence: "1",
      commissionPence: "1",
    }],
  }],
};
it("confirms only unstarted unpaid closure and never offers a refund or transfer for an unpaid order", async () => {
  m.fetch.mockResolvedValue(
    response({ id: "intent", status: "UNPAID_CLOSED", refundId: null }),
  );
  const unpaid = {
    ...order,
    source: null,
    status: "PENDING_PAYMENT" as const,
    paymentState: "UNPAID" as const,
    paymentHold: false,
    unpaidCancellationSafe: true,
    refunds: [],
  };
  const { rerender } = render(
    <OrderFinancePanel order={unpaid} policies={[]} />,
  );
  expect(screen.getByText(/No settlement recorded/)).toBeTruthy();
  expect(screen.queryByRole("form", { name: "Reserve an itemized refund" }))
    .toBeNull();
  expect(
    screen.queryByRole("form", {
      name: "Request paid cancellation with refund reservation",
    }),
  ).toBeNull();
  const form = screen.getByRole("form", {
    name: "Close unstarted unpaid issuance",
  });
  fireEvent.submit(form);
  expect(m.fetch).not.toHaveBeenCalled();
  fireEvent.change(within(form).getByLabelText("Reason and review reference"), {
    target: { value: "Reviewed unstarted cancellation" },
  });
  fireEvent.change(
    within(form).getByLabelText(/Original cancellation request key/),
    { target: { value: "original-cancellation-key" } },
  );
  confirm(form);
  fireEvent.submit(form);
  await waitFor(() => expect(m.fetch).toHaveBeenCalledTimes(1));
  expect(JSON.parse(m.fetch.mock.calls[0][1].body)).toEqual({
    action: "CANCEL_ORDER",
    confirmed: true,
    orderId: order.id,
    data: {
      kind: "UNPAID_CLOSED",
      requestKey: "original-cancellation-key",
      reason: "Reviewed unstarted cancellation",
    },
  });
  await waitFor(() =>
    expect(within(form).getByRole("status").textContent).toContain(
      "No money was returned",
    )
  );
  rerender(
    <OrderFinancePanel
      key="started"
      order={{ ...unpaid, unpaidCancellationSafe: false }}
      policies={[]}
    />,
  );
  expect(
    (screen.getByRole("button", {
      name: "Close unstarted unpaid issuance",
    }) as HTMLButtonElement).disabled,
  ).toBe(true);
  expect(screen.getByText(/Started or ambiguous provider requests/))
    .toBeTruthy();
});
it("freezes paid cancellation quantities and recovers byte-identical intent after a later hold", async () => {
  m.fetch.mockRejectedValueOnce(new Error("Response lost"))
    .mockResolvedValueOnce(
      response({
        id: "intent",
        status: "PAID_REFUND_REQUESTED",
        refundId: "linked-refund",
      }),
    );
  const paid = { ...order, status: "SHIPPED" as const, cleanPayment: true };
  const { rerender } = render(<OrderFinancePanel order={paid} policies={[]} />);
  const form = screen.getByRole("form", {
    name: "Request paid cancellation with refund reservation",
  });
  fireEvent.change(within(form).getByLabelText(/Refund pence/), {
    target: { value: "900" },
  });
  fireEvent.change(within(form).getByLabelText(/Canceled units/), {
    target: { value: "1" },
  });
  fireEvent.change(within(form).getByLabelText("Reason and review reference"), {
    target: { value: "Reviewed exact cancellation allocation" },
  });
  fireEvent.change(
    within(form).getByLabelText(/Original cancellation request key/),
    { target: { value: "original-cancellation-key" } },
  );
  confirm(form);
  fireEvent.change(within(form).getByLabelText(/Shipping refund pence/), {
    target: { value: "1" },
  });
  expect((within(form).getByRole("button") as HTMLButtonElement).disabled).toBe(
    true,
  );
  confirm(form);
  fireEvent.submit(form);
  await waitFor(() =>
    expect(within(form).getByRole("status").textContent).toContain(
      "may be ambiguous",
    )
  );
  const frozen = m.fetch.mock.calls[0][1].body;
  expect(JSON.parse(frozen)).toEqual({
    action: "CANCEL_ORDER",
    confirmed: true,
    orderId: order.id,
    data: {
      kind: "PAID_REFUND_REQUESTED",
      requestKey: "original-cancellation-key",
      reason: "Reviewed exact cancellation allocation",
      lines: [{
        orderItemId: "original-item",
        grossPence: 900,
        canceledQuantity: 1,
      }],
      shippingPence: 1,
    },
  });
  rerender(
    <OrderFinancePanel
      order={{ ...paid, cleanPayment: false, unresolvedRefunds: 1 }}
      policies={[]}
    />,
  );
  confirm(form);
  fireEvent.click(
    within(form).getByRole("button", {
      name: "Retry original cancellation request",
    }),
  );
  await waitFor(() => expect(m.fetch).toHaveBeenCalledTimes(2));
  expect(m.fetch.mock.calls[1][1].body).toBe(frozen);
  await waitFor(() =>
    expect(within(form).getByRole("status").textContent).toContain(
      "No money transfer or shipping change is confirmed",
    )
  );
  expect(within(form).getByRole("status").textContent).toContain(
    "linked-refund",
  );
});
it("keeps cancellation intent and actual failed refund outcome distinct from shipped history", () => {
  const intent = {
    id: "intent",
    kind: "PAID_REFUND_REQUESTED",
    requestKey: "original-cancellation-key",
    reason: "Reviewed original intent",
    priorStatus: "SHIPPED" as const,
    createdAt: date,
    refundId: "failed-refund",
    refundStatus: "FAILED",
  };
  render(
    <OrderFinancePanel
      order={{
        ...order,
        status: "SHIPPED",
        page: 2,
        cancellationsHasNext: true,
        cancellations: [intent],
      }}
      policies={[]}
    />,
  );
  const history = screen.getByRole("region", {
    name: "Retained cancellation intents",
  });
  expect(within(history).getByText(/Linked refund failed-refund · FAILED/))
    .toBeTruthy();
  expect(within(history).queryByRole("button")).toBeNull();
  expect(screen.getByText(/Order history: SHIPPED/)).toBeTruthy();
  expect(
    within(history).getByRole("link", { name: "Next cancellations" })
      .getAttribute("href"),
  ).toBe("?orderId=original-order&page=3");
});
it("freezes the checkout fence request and requires separate retained-ID recovery confirmation", async () => {
  m.fetch.mockRejectedValueOnce(new Error("Response lost"))
    .mockResolvedValueOnce(
      response({ id: "request", status: "PENDING_RECOVERY" }),
    );
  const unpaid = {
    ...order,
    source: null,
    status: "PENDING_PAYMENT" as const,
    checkoutCancellationRequestable: true,
  };
  const { rerender } = render(
    <OrderFinancePanel order={unpaid} policies={[]} />,
  );
  const form = screen.getByRole("form", {
    name: "Fence started checkout cancellation",
  });
  fireEvent.change(within(form).getByLabelText("Reason and review reference"), {
    target: { value: "Reviewed exact started cancellation" },
  });
  fireEvent.change(
    within(form).getByLabelText(/Original checkout cancellation request key/),
    { target: { value: "original-checkout-key" } },
  );
  fireEvent.submit(form);
  expect(m.fetch).not.toHaveBeenCalled();
  confirm(form);
  fireEvent.submit(form);
  await waitFor(() =>
    expect(within(form).getByRole("status").textContent).toContain("ambiguous")
  );
  const frozen = m.fetch.mock.calls[0][1].body;
  rerender(
    <OrderFinancePanel
      order={{ ...unpaid, checkoutCancellationRequestable: false }}
      policies={[]}
    />,
  );
  confirm(form);
  fireEvent.click(
    within(form).getByRole("button", {
      name: "Retry original checkout cancellation request",
    }),
  );
  await waitFor(() => expect(m.fetch).toHaveBeenCalledTimes(2));
  expect(m.fetch.mock.calls[1][1].body).toBe(frozen);
  expect(JSON.parse(frozen)).toMatchObject({
    action: "REQUEST_CHECKOUT_CANCELLATION",
    confirmed: true,
    data: {
      requestKey: "original-checkout-key",
      reason: "Reviewed exact started cancellation",
    },
  });
  await waitFor(() =>
    expect(within(form).getByRole("status").textContent).toContain(
      "Separately confirm recovery",
    )
  );
  rerender(
    <OrderFinancePanel
      order={{
        ...unpaid,
        checkoutCancellation: {
          id: "request",
          requestKey: "original-checkout-key",
          reason: "Reviewed exact started cancellation",
          status: "PENDING_RECOVERY",
          createdAt: date,
        },
      }}
      policies={[]}
    />,
  );
  const recovery = screen.getByRole("form", {
    name: "Recover retained checkout cancellation",
  });
  fireEvent.submit(recovery);
  expect(m.fetch).toHaveBeenCalledTimes(2);
  m.fetch.mockResolvedValueOnce(
    response({ id: "request", status: "CLOSED_UNPAID" }),
  );
  confirm(recovery);
  fireEvent.submit(recovery);
  await waitFor(() => expect(m.fetch).toHaveBeenCalledTimes(3));
  expect(JSON.parse(m.fetch.mock.calls[2][1].body)).toEqual({
    action: "RECOVER_CHECKOUT_CANCELLATION",
    confirmed: true,
    requestId: "request",
  });
  await waitFor(() =>
    expect(within(recovery).getByRole("status").textContent).toContain(
      "No money was returned",
    )
  );
});
it.each(["PENDING_RECOVERY", "CLOSED_UNPAID", "PAYMENT_WON"])(
  "renders truthful %s history without automatic actions",
  (status) => {
    render(
      <OrderFinancePanel
        order={{
          ...order,
          checkoutCancellation: {
            id: "request",
            requestKey: "original-checkout-key",
            reason: "Reviewed original cancellation",
            status,
            createdAt: date,
          },
          checkoutRecovery: {
            ...order.checkoutRecovery,
            unfinishedDispatches: "1",
            unknownDispatches: "2",
            untrackedAttempts: "3",
            observationsHasNext: true,
            observations: [{
              id: "observation",
              outcome: "CANONICAL_FAILED",
              createdAt: date,
            }],
          },
        }}
        policies={[]}
      />,
    );
    const history = screen.getByRole("region", {
      name: "Retained checkout cancellation recovery",
    });
    expect(within(history).getByText(status)).toBeTruthy();
    expect(within(history).getByText(/Unfinished dispatches: 1/)).toBeTruthy();
    expect(
      within(history).getByRole("link", { name: "Next recovery observations" })
        .getAttribute("href"),
    ).toBe("?orderId=original-order&page=2");
    expect(Boolean(within(history).queryByRole("form"))).toBe(
      status === "PENDING_RECOVERY",
    );
    if (status === "PAYMENT_WON") {expect(
        within(history).getByText(/No refund was sent/),
      ).toBeTruthy();}
    expect(m.fetch).not.toHaveBeenCalled();
  },
);
function confirm(form: HTMLElement) {
  fireEvent.click(within(form).getByRole("checkbox"));
}
function response(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}
it("requires reviewed confirmation and resets it when financial details change", async () => {
  m.fetch.mockResolvedValue(
    response({ id: "reservation", status: "RESERVED" }),
  );
  render(
    <FinanceAction
      title="Reserve"
      description="Original terms only"
      fields={[{ name: "amount", label: "Whole pence", type: "number" }]}
      build={(form) => ({ amount: String(form.get("amount")) })}
    />,
  );
  const form = screen.getByRole("form", { name: "Reserve" }),
    button = within(form).getByRole("button", { name: "Reserve" });
  expect((button as HTMLButtonElement).disabled).toBe(true);
  fireEvent.submit(form);
  expect(m.fetch).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText("Whole pence"), {
    target: { value: "3" },
  });
  confirm(form);
  fireEvent.change(screen.getByLabelText("Whole pence"), {
    target: { value: "4" },
  });
  expect((button as HTMLButtonElement).disabled).toBe(true);
  confirm(form);
  fireEvent.submit(form);
  await waitFor(() => expect(m.fetch).toHaveBeenCalledTimes(1));
  expect(JSON.parse(m.fetch.mock.calls[0][1].body)).toEqual({
    amount: "4",
    confirmed: true,
  });
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toContain(
      "does not confirm a transfer",
    )
  );
});
it("freezes an ambiguous reservation and requires renewed confirmation for byte-identical recovery", async () => {
  m.fetch.mockRejectedValueOnce(new Error("Connection lost"))
    .mockResolvedValueOnce(response({ id: "reservation", status: "RESERVED" }));
  const build = vi.fn((form: FormData) => ({
    action: "RESERVE_PAYOUT",
    data: {
      amountPence: String(form.get("amount")),
      requestKey: crypto.randomUUID(),
    },
  }));
  render(
    <FinanceAction
      title="Reserve"
      description="Original terms"
      replayable
      fields={[{ name: "amount", label: "Whole pence", initial: "3" }]}
      build={build}
    />,
  );
  const form = screen.getByRole("form", { name: "Reserve" });
  confirm(form);
  fireEvent.submit(form);
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toContain("may be ambiguous")
  );
  const frozen = m.fetch.mock.calls[0][1].body;
  const retry = screen.getByRole("button", {
    name: "Retry original reservation",
  });
  expect((retry as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByLabelText("Whole pence").matches(":disabled")).toBe(true);
  confirm(form);
  fireEvent.click(retry);
  await waitFor(() => expect(m.fetch).toHaveBeenCalledTimes(2));
  expect(m.fetch.mock.calls[1][1].body).toBe(frozen);
  expect(build).toHaveBeenCalledTimes(1);
  expect(screen.getByText(frozen)).toBeTruthy();
});
it("blocks a newly held action even when its earlier confirmation remains checked", () => {
  const props = {
    title: "Reserve",
    description: "Original terms",
    build: () => ({ action: "RESERVE_PAYOUT" }),
  };
  const { rerender } = render(<FinanceAction {...props} />);
  const form = screen.getByRole("form", { name: "Reserve" });
  confirm(form);
  rerender(<FinanceAction {...props} disabled />);
  fireEvent.submit(form);
  expect(m.fetch).not.toHaveBeenCalled();
});
it("retains exact reservation recovery when a later hold disables new actions", async () => {
  m.fetch.mockRejectedValueOnce(new Error("Connection lost"))
    .mockResolvedValueOnce(response({ id: "reservation", status: "RESERVED" }));
  const build = vi.fn(() => ({
    action: "RESERVE_PAYOUT",
    data: { amountPence: "3", requestKey: "original-reservation-key" },
  }));
  const props = {
    title: "Reserve",
    description: "Original terms",
    build,
    replayable: true,
  };
  const { rerender } = render(<FinanceAction {...props} />);
  const form = screen.getByRole("form", { name: "Reserve" });
  confirm(form);
  fireEvent.submit(form);
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toContain("may be ambiguous")
  );
  const frozen = m.fetch.mock.calls[0][1].body;
  rerender(<FinanceAction {...props} disabled />);
  confirm(form);
  fireEvent.click(
    screen.getByRole("button", { name: "Retry original reservation" }),
  );
  await waitFor(() => expect(m.fetch).toHaveBeenCalledTimes(2));
  expect(m.fetch.mock.calls[1][1].body).toBe(frozen);
  expect(build).toHaveBeenCalledTimes(1);
});
it("locks double submits during I/O and never offers automatic provider issuance retry", async () => {
  let finish!: (value: Response) => void;
  m.fetch.mockImplementation(() =>
    new Promise<Response>((resolve) => {
      finish = resolve;
    })
  );
  render(
    <FinanceAction
      title="Issue retained refund"
      description="May send money"
      build={() => ({ action: "ISSUE_REFUND", refundId: "refund" })}
    />,
  );
  const form = screen.getByRole("form", { name: "Issue retained refund" });
  confirm(form);
  fireEvent.submit(form);
  fireEvent.submit(form);
  expect(m.fetch).toHaveBeenCalledTimes(1);
  finish(response({ refundId: "refund", status: "RECONCILE" }));
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toContain(
      "Observed identity only",
    )
  );
  expect(screen.queryByRole("button", { name: "Retry original reservation" }))
    .toBeNull();
});
it("retains recovery details after an unreadable success response without implying success", async () => {
  m.fetch.mockResolvedValue(new Response("unreadable", { status: 200 }));
  render(
    <FinanceAction
      title="Record evidence"
      description="No money sent"
      build={() => ({ action: "PAYOUT_RESULT", payoutId: "payout" })}
    />,
  );
  const form = screen.getByRole("form", { name: "Record evidence" });
  confirm(form);
  fireEvent.submit(form);
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toContain("may be ambiguous")
  );
  expect(m.refresh).not.toHaveBeenCalled();
  expect(screen.getByText("Original request for recovery")).toBeTruthy();
});
it("formats large and negative decimal pence without floating-point loss", () => {
  expect(formatGbpPence("9007199254740993123")).toBe(
    "£90,071,992,547,409,931.23",
  );
  expect(formatGbpPence("-1")).toBe("−£0.01");
  expect(formatGbpPence(0)).toBe("£0.00");
  for (const invalid of ["1.2", "NaN", "1e20", Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => formatGbpPence(invalid)).toThrow();
  }
});
it("shows exact author aggregates, immutable references and no buyer or operator evidence links", () => {
  render(<AuthorEarningsLedger data={author} />);
  expect(screen.getByText(/£90,071,992,547,409,931\.23/)).toBeTruthy();
  expect(screen.getByText("−£0.10")).toBeTruthy();
  expect(screen.getByText(/Order original-order/)).toBeTruthy();
  expect(screen.queryByText(/Self-purchases/)).toBeNull();
  expect(screen.getByRole("link", { name: "Previous" }).getAttribute("href"))
    .toBe("?page=1");
  expect(screen.getByRole("link", { name: "Next" }).getAttribute("href")).toBe(
    "?page=3",
  );
  expect(screen.queryByRole("link", { name: /Order original-order/ }))
    .toBeNull();
  expect(document.body.textContent).not.toContain("original-reservation-key");
});
it("does not fabricate zero balances or an empty ledger after a read failure", () => {
  render(<AuthorEarningsLedger data={null} page={2} unavailable />);
  expect(screen.getByRole("alert").textContent).toContain(
    "No balance is confirmed",
  );
  expect(screen.queryByText("£0.00")).toBeNull();
  expect(screen.queryByText("No commission entries on this page.")).toBeNull();
  expect(
    screen.getByRole("link", { name: "Retry earnings" }).getAttribute("href"),
  ).toBe("?page=2");
});
it("keeps held new reservations disabled while offering separately confirmed external accounting", async () => {
  m.fetch.mockResolvedValue(response({ id: "external", status: "SUCCEEDED" }));
  render(<OrderFinancePanel order={order} policies={[]} />);
  expect(screen.getByText(/Payment state unavailable/)).toBeTruthy();
  expect(
    (screen.getByRole("button", {
      name: "Reserve an itemized refund",
    }) as HTMLButtonElement).disabled,
  ).toBe(true);
  expect(
    (screen.getByRole("button", {
      name: /Release digital commission/,
    }) as HTMLButtonElement).disabled,
  ).toBe(true);
  const external = screen.getByRole("form", {
    name: "Account for an external refund",
  });
  fireEvent.change(within(external).getByLabelText(/Refund pence/), {
    target: { value: "3" },
  });
  fireEvent.change(
    within(external).getByLabelText("Reason and review reference"),
    { target: { value: "Reviewed actual external refund" } },
  );
  confirm(external);
  fireEvent.submit(external);
  await waitFor(() => expect(m.fetch).toHaveBeenCalledTimes(1));
  expect(JSON.parse(m.fetch.mock.calls[0][1].body)).toEqual({
    action: "EXTERNAL_REFUND",
    confirmed: true,
    orderId: order.id,
    data: {
      providerRefundId: "re_external",
      fingerprint: order.fingerprint,
      reason: "Reviewed actual external refund",
      allocation: {
        mode: "ITEMS",
        lines: [{
          orderItemId: "original-item",
          grossPence: 3,
          canceledQuantity: 0,
        }],
        shippingPence: 0,
      },
    },
  });
});
it("offers only succeeded native GBP refunds for external accounting", () => {
  const providerRefunds = [
    ...order.providerRefunds,
    {
      id: "re_foreign",
      status: "succeeded",
      amountPence: "300",
      currency: "HUF",
    },
    { id: "re_pending", status: "pending", amountPence: "4", currency: "GBP" },
  ];
  const { rerender } = render(
    <OrderFinancePanel order={{ ...order, providerRefunds }} policies={[]} />,
  );
  const form = screen.getByRole("form", {
    name: "Account for an external refund",
  });
  expect(
    within(form).getAllByRole("option").filter((option) =>
      (option as HTMLOptionElement).value.startsWith("re_")
    ).map((option) => (option as HTMLOptionElement).value),
  ).toEqual(["re_external"]);
  expect(screen.getByText(/re_foreign.*300 minor HUF/)).toBeTruthy();
  rerender(
    <OrderFinancePanel
      order={{ ...order, providerRefunds: providerRefunds.slice(1) }}
      policies={[]}
    />,
  );
  expect(
    (within(form).getByRole("button", {
      name: "Account for an external refund",
    }) as HTMLButtonElement).disabled,
  ).toBe(true);
  expect(within(form).queryByRole("option", { name: /re_foreign|re_pending/ }))
    .toBeNull();
});
it("requires renewed exact loss confirmation and recovers a frozen accounting request", async () => {
  m.fetch.mockRejectedValueOnce(new Error("Response lost"))
    .mockResolvedValueOnce(
      response({ id: "loss", status: "RECORDED", created: false }),
    );
  const disputes = [{
    id: "dp_lost",
    status: "lost",
    currency: "GBP",
    amountPence: "3",
    recorded: false,
  }];
  render(<OrderFinancePanel order={{ ...order, disputes }} policies={[]} />);
  const form = screen.getByRole("form", {
    name: "Account for a canonical dispute loss",
  });
  fireEvent.submit(form);
  expect(m.fetch).not.toHaveBeenCalled();
  fireEvent.change(within(form).getByLabelText(/Loss pence/), {
    target: { value: "3" },
  });
  fireEvent.change(within(form).getByLabelText("Reason and review reference"), {
    target: { value: "Reviewed unchanged loss and original attribution" },
  });
  confirm(form);
  fireEvent.change(within(form).getByLabelText(/Loss pence/), {
    target: { value: "2" },
  });
  expect(
    (within(form).getByRole("button", {
      name: "Account for a canonical dispute loss",
    }) as HTMLButtonElement).disabled,
  ).toBe(true);
  fireEvent.change(within(form).getByLabelText(/Loss pence/), {
    target: { value: "3" },
  });
  confirm(form);
  fireEvent.submit(form);
  await waitFor(() =>
    expect(within(form).getByRole("status").textContent).toContain(
      "may be ambiguous",
    )
  );
  const frozen = m.fetch.mock.calls[0][1].body;
  expect(JSON.parse(frozen)).toEqual({
    action: "DISPUTE_LOSS",
    confirmed: true,
    orderId: order.id,
    data: {
      providerDisputeId: "dp_lost",
      fingerprint: order.fingerprint,
      reason: "Reviewed unchanged loss and original attribution",
      allocation: {
        mode: "ITEMS",
        lines: [{
          orderItemId: "original-item",
          grossPence: 3,
          canceledQuantity: 0,
        }],
        shippingPence: 0,
      },
    },
  });
  const retry = within(form).getByRole("button", {
    name: "Retry original accounting request",
  });
  expect((retry as HTMLButtonElement).disabled).toBe(true);
  confirm(form);
  fireEvent.click(retry);
  await waitFor(() => expect(m.fetch).toHaveBeenCalledTimes(2));
  expect(m.fetch.mock.calls[1][1].body).toBe(frozen);
  await waitFor(() =>
    expect(within(form).getByRole("status").textContent).toContain("RECORDED")
  );
});
it("offers only unique unrecorded lost GBP disputes and fences unresolved refunds", () => {
  const disputes = [{
    id: "dp_lost",
    status: "lost",
    currency: "GBP",
    amountPence: "3",
    recorded: false,
  }, {
    id: "dp_won",
    status: "won",
    currency: "GBP",
    amountPence: "3",
    recorded: false,
  }, {
    id: "dp_open",
    status: "under_review",
    currency: "GBP",
    amountPence: "3",
    recorded: false,
  }, {
    id: "dp_foreign",
    status: "lost",
    currency: "EUR",
    amountPence: "3",
    recorded: false,
  }, {
    id: "dp_recorded",
    status: "lost",
    currency: "GBP",
    amountPence: "3",
    recorded: true,
  }];
  const { rerender } = render(
    <OrderFinancePanel order={{ ...order, disputes }} policies={[]} />,
  );
  const options = () =>
    within(
      screen.getByRole("form", {
        name: "Account for a canonical dispute loss",
      }),
    ).getAllByRole("option")
      .filter((option) => (option as HTMLOptionElement).value.startsWith("dp_"))
      .map((option) => (option as HTMLOptionElement).value);
  expect(options()).toEqual(["dp_lost"]);
  rerender(
    <OrderFinancePanel
      order={{ ...order, disputes: [...disputes, disputes[0]] }}
      policies={[]}
    />,
  );
  expect(options()).toEqual([]);
  rerender(
    <OrderFinancePanel
      order={{ ...order, disputes, unresolvedRefunds: 1 }}
      policies={[]}
    />,
  );
  expect(
    (screen.getByRole("button", {
      name: "Account for a canonical dispute loss",
    }) as HTMLButtonElement).disabled,
  ).toBe(true);
});
it("shows durable paginated loss allocations without offering recovery transfers or clearing holds", () => {
  const loss = {
    id: "loss_original",
    providerDisputeId: "dp_recorded",
    reason: "Reviewed exact original loss",
    amountPence: "3",
    shippingPence: "0",
    createdAt: date,
    allocations: [{
      orderItemId: "original-item",
      canceledQuantity: 0,
      grossPence: "3",
      taxPence: "1",
      commissionPence: "1",
    }],
  };
  render(
    <OrderFinancePanel
      order={{ ...order, page: 2, lossesHasNext: true, losses: [loss] }}
      policies={[]}
    />,
  );
  const history = screen.getByRole("region", {
    name: "Retained dispute losses",
  });
  expect(within(history).getByText("loss_original")).toBeTruthy();
  expect(within(history).getByText(/posted commission reversal/)).toBeTruthy();
  expect(
    within(history).getByRole("link", { name: "Previous losses" }).getAttribute(
      "href",
    ),
  ).toBe("?orderId=original-order&page=1");
  expect(
    within(history).getByRole("link", { name: "Next losses" }).getAttribute(
      "href",
    ),
  ).toBe("?orderId=original-order&page=3");
  expect(within(history).queryByRole("button")).toBeNull();
  expect(within(history).getByText(/no recovery or hold release is inferred/))
    .toBeTruthy();
});
it("distinguishes unposted allocations, receipt observations and posted reversals", () => {
  const { rerender } = render(
    <OrderFinancePanel order={order} policies={[]} />,
  );
  expect(screen.getByText(/allocated commission \(not posted\)/)).toBeTruthy();
  expect(screen.queryByText(/posted commission reversal/)).toBeNull();
  expect(
    (screen.getByRole("button", {
      name: "Reconcile this refund canonically",
    }) as HTMLButtonElement).disabled,
  ).toBe(true);
  rerender(
    <OrderFinancePanel
      order={{
        ...order,
        refunds: [{
          ...order.refunds[0],
          status: "SUCCEEDED",
          providerRefundId: "re_verified",
        }],
      }}
      policies={[]}
    />,
  );
  expect(screen.getByText(/posted commission reversal/)).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: "Issue the reserved Stripe refund" }),
  ).toBeNull();
});
it("external accounting records never offer provider issuance", () => {
  render(
    <OrderFinancePanel
      order={{ ...order, refunds: [{ ...order.refunds[0], external: true }] }}
      policies={[]}
    />,
  );
  expect(
    screen.queryByRole("button", { name: /Issue the reserved Stripe refund/ }),
  ).toBeNull();
});
it("shows retained unknown payout explanations and original keys without releasing funds", () => {
  render(<AdminFinanceDesk overview={overview} />);
  expect(screen.getByText(/original-reservation-key/)).toBeTruthy();
  expect(screen.getByText(/Bank status remains unknown/)).toBeTruthy();
  expect(screen.getByRole("form", { name: "Record unknown transfer outcome" }))
    .toBeTruthy();
  expect(screen.getByRole("form", { name: "Record verified payout result" }))
    .toBeTruthy();
  expect(screen.getByText(/Unknown outcomes remain reserved/)).toBeTruthy();
});
it("shows final payout evidence and does not offer a second transfer or observation", () => {
  render(
    <AdminFinanceDesk
      overview={{
        ...overview,
        payouts: [{
          ...overview.payouts[0],
          status: "PAID",
          result: {
            status: "PAID",
            paidAt: date,
            externalReference: "verified-transfer-identity",
            explanation: "Reconciled actual transfer evidence",
          },
        }],
      }}
    />,
  );
  expect(screen.getByText(/verified-transfer-identity/)).toBeTruthy();
  expect(screen.getByText("Reconciled actual transfer evidence")).toBeTruthy();
  expect(screen.queryByRole("form", { name: "Record verified payout result" }))
    .toBeNull();
  expect(
    screen.queryByRole("form", { name: "Record unknown transfer outcome" }),
  ).toBeNull();
});
it("keeps confirmed finance writes confirmed when the subsequent refresh fails", async () => {
  m.fetch.mockResolvedValue(
    response({ id: "physical-release", status: "RELEASED" }),
  );
  m.refresh.mockImplementation(() => {
    throw new Error("Synthetic refresh unavailable");
  });
  render(
    <FinanceAction
      title="Release"
      description="Explicit policy"
      replayable
      build={() => ({ action: "RELEASE_PHYSICAL" })}
    />,
  );
  const form = screen.getByRole("form", { name: "Release" });
  confirm(form);
  fireEvent.submit(form);
  await waitFor(() =>
    expect(within(form).getByRole("status").textContent).toContain(
      "write is confirmed",
    )
  );
  expect(within(form).getByRole("status").textContent).not.toContain(
    "ambiguous",
  );
  expect(within(form).queryByRole("button", { name: /Retry/ })).toBeNull();
});
it("physical policy is unselected and an unknown release retains its exact proof through a later replacement hold", async () => {
  const physical = {
    orderItemId: "original-item",
    itemId: "fulfillment",
    jobId: "job",
    originalDeliveryEventId: "delivery-proof",
    completedAt: date,
    holdUntil: null,
    unresolvedReprints: "0",
    remainingQuantity: 1,
    remainingCommissionPence: "10",
    payable: false,
    release: null,
    policies: [{
      policyId: "explicit-policy",
      physicalHoldDays: 2,
      holdUntil: date,
      eligible: true,
    }],
  };
  const value = {
    ...order,
    source: "MANUAL",
    cleanPayment: true,
    refunds: [],
    items: [{ ...order.items[0], format: "PHYSICAL" as const }],
    physicalCommissions: [physical],
  };
  m.fetch.mockRejectedValueOnce(new Error("Response lost"))
    .mockResolvedValueOnce(
      response({ id: "retained-release", status: "RELEASED" }),
    );
  const { rerender } = render(
    <OrderFinancePanel order={value} policies={[]} />,
  );
  const form = screen.getByRole("form", {
    name: /Release physical commission/,
  });
  expect(
    (within(form).getByLabelText(
      "Explicit physical hold policy",
    ) as HTMLSelectElement).value,
  ).toBe("");
  fireEvent.change(
    within(form).getByLabelText("Explicit physical hold policy"),
    { target: { value: "explicit-policy" } },
  );
  confirm(form);
  fireEvent.submit(form);
  await waitFor(() =>
    expect(within(form).getByRole("status").textContent).toContain("ambiguous")
  );
  const frozen = m.fetch.mock.calls[0][1].body;
  expect(JSON.parse(frozen)).toEqual({
    action: "RELEASE_PHYSICAL",
    orderItemId: "original-item",
    policyId: "explicit-policy",
    physicalDeliveryEventId: "delivery-proof",
    confirmed: true,
  });
  rerender(
    <OrderFinancePanel
      order={{
        ...value,
        physicalCommissions: [{
          ...physical,
          unresolvedReprints: "1",
          policies: [{ ...physical.policies[0], eligible: false }],
        }],
      }}
      policies={[]}
    />,
  );
  confirm(form);
  fireEvent.click(
    within(form).getByRole("button", {
      name: "Retry original physical release",
    }),
  );
  await waitFor(() => expect(m.fetch).toHaveBeenCalledTimes(2));
  expect(m.fetch.mock.calls[1][1].body).toBe(frozen);
  await waitFor(() =>
    expect(within(form).getByRole("status").textContent).toContain("RELEASED")
  );
  expect(
    screen.getByRole("link", {
      name: "Review original run and replacement cases",
    }).getAttribute("href"),
  ).toContain("jobId=job&itemId=fulfillment");
});
it("requires independently entered policy durations and truthful unavailable state", () => {
  render(
    <AdminFinanceDesk
      overview={overview}
      loadError="Selected record unavailable"
    />,
  );
  expect(screen.getByRole("alert").textContent).toContain(
    "No selected record or balance is confirmed",
  );
  expect(
    (screen.getByLabelText("Approved digital hold days") as HTMLInputElement)
      .value,
  ).toBe("");
  expect(
    (screen.getByLabelText("Approved physical hold days") as HTMLInputElement)
      .value,
  ).toBe("");
  expect(screen.queryByRole("button", { name: "Reserve a manual payout" }))
    .toBeNull();
});
