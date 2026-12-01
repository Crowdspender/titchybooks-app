import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import MarketplaceOrderDetails from "@/components/orders/MarketplaceOrderDetails";
import OrderModeration from "@/components/admin/OrderModeration";
import type { MarketplaceOrderView } from "@/lib/marketplace/order-readers";
import PurchasesShelf from "@/components/marketplace/PurchasesShelf";
import type { PurchasedEditionView } from "@/lib/marketplace/purchases";
import ListingEditor from "@/components/marketplace/ListingEditor";
import MarketplaceBasket, {
  AddToBasket,
} from "@/components/marketplace/MarketplaceBasket";
import MarketplaceCheckout from "@/components/marketplace/MarketplaceCheckout";
import AdminFinanceDesk from "@/components/marketplace/AdminFinanceDesk";
import AdminProductionDesk from "@/components/marketplace/AdminProductionDesk";
import {
  syntheticProduction,
  syntheticReprint,
} from "../fixtures/marketplace-production";
import AuthorEarningsLedger from "@/components/marketplace/AuthorEarningsLedger";
import type {
  AdminFinanceOverview,
  AdminOrderFinance,
  AuthorEarnings,
} from "@/lib/marketplace/finance-readers";
import {
  MarketplaceAdminForm,
  PublicMediaUpload,
} from "@/components/marketplace/MarketplaceAdminActions";
import "@/app/globals.css";

// Synthetic UI projections only: no database, real account, transfer, or provider.
const financeDate = "2026-01-02T12:00:00Z";
const earnings: AuthorEarnings = {
  currency: "GBP",
  earnedPence: "9007199254740993123",
  pendingPence: "23",
  availablePence: "-10",
  paidPence: "100",
  reservedPence: "10",
  page: 1,
  hasNext: false,
  payoutsHasNext: false,
  listedPublications: 1,
  sales: {
    physicalUnits: "3",
    digitalLicenses: "1",
    originalGrossPence: "1099",
    originalNetPence: "999",
    refundedGrossPence: "50",
  },
  entries: [{
    id: "synthetic-entry",
    orderId: "synthetic-order",
    orderItemId: "synthetic-digital-item",
    versionId: "synthetic-sold-edition",
    kind: "REVERSAL",
    quantity: 1,
    eligibleNetPence: 2,
    amountPence: "-1",
    createdAt: financeDate,
    title: "The Lantern and the Sea",
    edition: 2,
    format: "DIGITAL",
  }],
  payouts: [{
    id: "synthetic-payout",
    amountPence: "100",
    status: "RESERVED",
    createdAt: financeDate,
    paidAt: null,
  }],
};
const financeOverview: AdminFinanceOverview = {
  page: 1,
  hasNext: false,
  checkoutCancellations: [],
  refunds: [],
  policies: [{
    id: "synthetic-approved-policy",
    digitalHoldDays: 3,
    physicalHoldDays: 7,
    evidenceReference: "Synthetic durations only — not commercial approval",
    createdAt: financeDate,
  }],
  payouts: [{
    id: "synthetic-payout",
    authorId: "synthetic-author",
    requestKey: "synthetic-retained-original-payout-key",
    amountPence: "100",
    status: "RESERVED",
    createdAt: financeDate,
    result: null,
    observationCount: 1,
    observations: [{
      id: "synthetic-observation",
      createdAt: financeDate,
      explanation:
        "Synthetic unknown transfer — check the original reference, never transfer twice.",
    }],
  }],
};
const financeOrder: AdminOrderFinance = {
  id: "synthetic-order",
  source: "STRIPE",
  paymentState: "REVIEW",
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
  amountPence: "1099",
  shippingPence: "100",
  remainingShippingPence: "100",
  items: [{
    id: "synthetic-digital-item",
    authorId: "synthetic-author",
    versionId: "synthetic-sold-edition",
    title: "The Lantern and the Sea",
    edition: 2,
    format: "DIGITAL",
    quantity: 1,
    grossPence: "999",
    remainingGrossPence: "999",
    remainingQuantity: 1,
  }],
  providerRefunds: [{
    id: "re_synthetic_external",
    status: "succeeded",
    amountPence: "3",
    currency: "GBP",
  }],
  disputes: [{
    id: "dp_synthetic_lost",
    status: "lost",
    amountPence: "3",
    currency: "GBP",
    recorded: false,
  }, {
    id: "dp_synthetic_open",
    status: "under_review",
    amountPence: "4",
    currency: "GBP",
    recorded: false,
  }],
  losses: [],
  lossesHasNext: false,
  page: 1,
  hasNext: false,
  refunds: [{
    id: "synthetic-refund",
    requestKey: "synthetic-original-refund-key",
    reason: "Synthetic original refund reservation",
    source: "STRIPE",
    amountPence: "3",
    shippingPence: "0",
    external: false,
    status: "RESERVED",
    providerRefundId: null,
    dispatched: true,
    observations: ["UNCERTAIN"],
    createdAt: financeDate,
    allocations: [{
      orderItemId: "synthetic-digital-item",
      canceledQuantity: 0,
      grossPence: "3",
      taxPence: "1",
      commissionPence: "1",
    }],
  }],
};
const params = new URLSearchParams(location.search);
const cancellationCase = params.get("cancellation");
const cancellationOrder: AdminOrderFinance = {
  ...financeOrder,
  source: cancellationCase === "paid" || cancellationCase === "failed"
    ? "MANUAL"
    : null,
  status: cancellationCase === "paid" || cancellationCase === "failed"
    ? "SHIPPED"
    : cancellationCase === "closed"
    ? "CANCELLED"
    : "PENDING_PAYMENT",
  paymentState: cancellationCase === "paid" || cancellationCase === "failed"
    ? "PAID"
    : "UNPAID",
  paymentHold: false,
  cleanPayment: cancellationCase === "paid" || cancellationCase === "failed",
  unpaidCancellationSafe: cancellationCase === "unpaid",
  refunds: [],
  providerRefunds: [],
  disputes: [],
  cancellations: cancellationCase === "failed" || cancellationCase === "closed"
    ? [{
      id: "synthetic-cancellation",
      requestKey: "synthetic-original-cancellation-key",
      kind: cancellationCase === "failed"
        ? "PAID_REFUND_REQUESTED"
        : "UNPAID_CLOSED",
      reason: "Synthetic retained cancellation review",
      priorStatus: cancellationCase === "failed"
        ? "SHIPPED"
        : "PENDING_PAYMENT",
      createdAt: financeDate,
      refundId: cancellationCase === "failed"
        ? "synthetic-failed-linked-refund"
        : null,
      refundStatus: cancellationCase === "failed" ? "FAILED" : null,
    }]
    : [],
};
const physicalCase = params.get("physicalRelease");
const physicalOrder: AdminOrderFinance = {
  ...cancellationOrder,
  source: "MANUAL",
  status: "PAID",
  paymentState: "PAID",
  cleanPayment: true,
  refunds: [],
  items: [{
    ...financeOrder.items[0],
    id: "synthetic-line",
    format: "PHYSICAL",
    quantity: 3,
    remainingQuantity: 3,
  }],
  physicalCommissions: [{
    orderItemId: "synthetic-line",
    itemId: "synthetic-item",
    jobId: "synthetic-job",
    originalDeliveryEventId: "synthetic-original-delivery",
    completedAt: financeDate,
    holdUntil: physicalCase === "released-held" ? "2035-01-01T00:00:00Z" : null,
    unresolvedReprints: physicalCase?.includes("held") ? "1" : "0",
    remainingQuantity: 3,
    remainingCommissionPence: "100",
    payable: physicalCase === "released",
    release: physicalCase?.startsWith("released")
      ? {
        id: "synthetic-physical-release",
        policyId: "synthetic-approved-policy",
        amountPence: "100",
        physicalDeliveryEventId: "synthetic-original-delivery",
        createdAt: financeDate,
      }
      : null,
    policies: [{
      policyId: "synthetic-approved-policy",
      physicalHoldDays: 7,
      holdUntil: "2026-01-09T12:00:00Z",
      eligible: !physicalCase?.includes("held"),
    }],
  }],
};
const recoveryCase = params.get("recovery");
const recoveryOrder: AdminOrderFinance = {
  ...cancellationOrder,
  source: recoveryCase === "payment-won" ? "STRIPE" : null,
  status: recoveryCase === "payment-won"
    ? "PAID"
    : recoveryCase === "closed"
    ? "CANCELLED"
    : "PENDING_PAYMENT",
  cleanPayment: recoveryCase === "payment-won",
  paymentState: recoveryCase === "payment-won" ? "PAID" : "UNPAID",
  unpaidCancellationSafe: false,
  checkoutCancellationRequestable: recoveryCase === "new",
  checkoutCancellation: recoveryCase === "new"
    ? null
    : {
      id: "synthetic-checkout-request",
      requestKey: "synthetic-original-checkout-key",
      reason: "Synthetic reviewed started cancellation",
      createdAt: financeDate,
      status: recoveryCase === "payment-won"
        ? "PAYMENT_WON"
        : recoveryCase === "closed"
        ? "CLOSED_UNPAID"
        : "PENDING_RECOVERY",
    },
  checkoutRecovery: {
    unfinishedDispatches: recoveryCase === "pending" ? "1" : "0",
    unknownDispatches: "0",
    untrackedAttempts: "0",
    observationsHasNext: true,
    observations: [{
      id: "synthetic-recovery-observation",
      outcome: "CANONICAL_FAILED",
      createdAt: financeDate,
    }],
  },
};
let productionMode = params.get("productionCase") ?? "ready";
const production = syntheticProduction(productionMode);
const reprint = syntheticReprint(params.get("replacementCase") ?? "unreserved");
let reprintExists = params.has("replacementCase");
let reprintUnknown = params.has("replacementUnknown");
let recoveryUnknown = params.has("productionRecoveryUnknown");
const productionReplays = new Map<string, { body: string; result: unknown }>();
const nativeFetch = window.fetch.bind(window);
window.fetch = (input, init) => {
  const url = new URL(
    typeof input === "string"
      ? input
      : input instanceof URL
      ? input.href
      : input.url,
    location.href,
  );
  if (url.origin !== location.origin) {
    throw new Error("External network blocked by fixture");
  }
  if (params.has("production") && url.pathname.startsWith("/api/")) {
    if (!url.pathname.startsWith("/api/admin/marketplace/production")) {
      throw new Error("Unexpected production fixture API");
    }
    if (productionMode === "disabled") {
      return Promise.resolve(
        Response.json({ error: "Marketplace production is unavailable." }, {
          status: 503,
        }),
      );
    }
    if (url.pathname.includes("/reprints")) {
      if (init?.method === "POST") {
        const body = String(init.body),
          data = JSON.parse(body),
          replayKey = `${url.pathname}:${data.requestKey}`,
          replay = productionReplays.get(replayKey);
        if (replay) {
          return Promise.resolve(Response.json(
            replay.body === body
              ? replay.result
              : { error: "Synthetic changed request key" },
            { status: replay.body === body ? 200 : 409 },
          ));
        }
        if (url.pathname.endsWith("/authorization")) {
          reprintExists = true;
          reprint.detail.replacementQuantity = data.quantity;
          reprint.preparation.quantity = data.quantity;
        } else if (url.pathname.endsWith("/closure")) {
          reprint.detail.state = "CLOSED_UNSTARTED";
          reprint.detail.closedAt = new Date().toISOString();
        } else {
          if (!reprint.detail.claim) {
            reprint.detail.claim = syntheticReprint("reserved").detail.claim;
            reprint.detail.claim!.reservation.quantity =
              reprint.preparation.quantity;
            reprint.detail.claim!.progress.reservedQuantity =
              reprint.preparation.quantity;
          }
          const claim = reprint.detail.claim!;
          if (data.kind === "START") {
            claim.progress.executionSequence++;
            claim.progress.state = "IN_PRODUCTION";
            claim.reservation.state = "STARTED";
          } else if (["PRODUCED", "SHIPPED", "DELIVERED"].includes(data.kind)) {
            claim.progress.executionSequence++;
            if (data.kind === "PRODUCED") {
              claim.progress.producedQuantity = data.quantity;
            }
            if (data.kind === "SHIPPED") {
              claim.progress.shippedQuantity = data.quantity;
            }
            if (data.kind === "DELIVERED") {
              claim.progress.deliveredQuantity = data.quantity;
            }
            claim.progress.state = data.kind;
            if (
              claim.progress.deliveredQuantity === claim.reservation.quantity
            ) {
              reprint.detail.state = "DELIVERED";
              reprint.detail.completedAt = new Date().toISOString();
            }
          } else if (data.kind === "RENEW" || data.kind === "RECOVER_STARTED") {
            claim.reservation.eventSequence++;
            claim.reservation.expiresAt = new Date(
              Date.now() + data.leaseSeconds * 1000,
            ).toISOString();
            claim.reservation.state = claim.progress.state === "NOT_STARTED"
              ? "RESERVED"
              : "STARTED";
          } else if (data.kind) claim.reservation.state = "CLEARED_UNSTARTED";
          reprint.preparation.history = claim;
        }
        const result = structuredClone(
          url.pathname.endsWith("/authorization") ||
            url.pathname.endsWith("/closure")
            ? { created: true, authorization: reprint.detail }
            : { created: true, ...reprint.detail.claim },
        );
        productionReplays.set(replayKey, { body, result });
        if (reprintUnknown) {
          reprintUnknown = false;
          return Promise.reject(
            new Error("Synthetic lost replacement response after recording"),
          );
        }
        return Promise.resolve(Response.json(result));
      }
      if (url.pathname.endsWith("/authorization")) {
        return Promise.resolve(
          Response.json({
            ...reprint.review,
            latest: reprintExists ? reprint.detail : null,
          }),
        );
      }
      if (url.pathname.endsWith("/reprints")) {
        return Promise.resolve(
          Response.json({
            items: reprintExists ? [reprint.detail] : [],
            nextCursor: null,
          }),
        );
      }
      if (url.pathname.endsWith("/reservation")) {
        return reprint.detail.state === "UNRESOLVED"
          ? Promise.resolve(Response.json(reprint.preparation))
          : Promise.resolve(
            Response.json({ error: "Synthetic resolved replacement" }, {
              status: 409,
            }),
          );
      }
      if (
        url.pathname.includes("/claims/") && url.pathname.endsWith("/history")
      ) {
        return Promise.resolve(
          Response.json({
            leaseEvents: [],
            executionEvents: [],
            nextLeaseBefore: null,
            nextExecutionBefore: null,
          }),
        );
      }
      if (url.pathname.endsWith("/history")) {
        return Promise.resolve(
          Response.json({
            items: reprint.detail.claim ? [reprint.detail.claim] : [],
            nextCursor: null,
          }),
        );
      }
      if (url.pathname.endsWith("/artifact")) {
        throw new Error("Synthetic artifact transport is not a print dispatch");
      }
      return Promise.resolve(Response.json(reprint.detail));
    }
    if (init?.method === "POST") {
      const body = String(init.body),
        data = JSON.parse(body),
        replayKey = `${url.pathname}:${data.requestKey}`,
        replay = productionReplays.get(replayKey);
      if (replay) {
        return Promise.resolve(Response.json(
          replay.body === body
            ? replay.result
            : { error: "Synthetic changed request key" },
          { status: replay.body === body ? 200 : 409 },
        ));
      }
      if (data.kind === "START") {
        production.history.progress.executionSequence++;
        production.history.progress.state = "IN_PRODUCTION";
        production.history.reservation.state = "STARTED";
      } else if (["PRODUCED", "SHIPPED", "DELIVERED"].includes(data.kind)) {
        production.history.progress.executionSequence++;
        if (data.kind === "PRODUCED") {
          production.history.progress.producedQuantity = data.quantity;
        }
        if (data.kind === "SHIPPED") {
          production.history.progress.shippedQuantity = data.quantity;
        }
        if (data.kind === "DELIVERED") {
          production.history.progress.deliveredQuantity = data.quantity;
        }
        production.history.progress.state = data.kind;
      } else if (data.kind === "RENEW" || data.kind === "RECOVER_STARTED") {
        production.history.reservation.eventSequence++;
        production.history.reservation.expiresAt = new Date(
          Date.now() + data.leaseSeconds * 1000,
        ).toISOString();
        production.history.reservation.state =
          production.history.progress.state === "NOT_STARTED"
            ? "RESERVED"
            : "STARTED";
      } else if (data.kind) {
        production.history.reservation.state = "CLEARED_UNSTARTED";
      }
      production.preparation.history = production.history;
      const progress = production.history.progress;
      const state = progress.deliveredQuantity === 3
        ? "DELIVERED"
        : progress.deliveredQuantity
        ? "PARTIALLY_DELIVERED"
        : progress.shippedQuantity === 3
        ? "SHIPPED"
        : progress.shippedQuantity
        ? "PARTIALLY_SHIPPED"
        : progress.producedQuantity === 3
        ? "PRODUCED"
        : progress.state === "IN_PRODUCTION"
        ? "IN_PRODUCTION"
        : production.history.reservation.state === "CLEARED_UNSTARTED"
        ? "READY"
        : "RESERVED";
      Object.assign(production.overview.items[0].fulfillment, {
        state,
        producedQuantity: progress.producedQuantity,
        shippedQuantity: progress.shippedQuantity,
        deliveredQuantity: progress.deliveredQuantity,
      });
      Object.assign(production.overview.items[0].fulfillment.items[0], {
        state,
        producedQuantity: progress.producedQuantity,
        shippedQuantity: progress.shippedQuantity,
        deliveredQuantity: progress.deliveredQuantity,
      });
      const result = structuredClone({
        created: true,
        reservation: production.history.reservation,
        progress,
      });
      productionReplays.set(replayKey, { body, result });
      if (productionMode === "unknown" || recoveryUnknown) {
        productionMode = "reserved";
        recoveryUnknown = false;
        return Promise.reject(
          new Error("Synthetic lost response after recording"),
        );
      }
      return Promise.resolve(Response.json(result));
    }
    if (url.pathname.endsWith("/overview")) {
      return Promise.resolve(Response.json(production.overview));
    }
    if (url.pathname.endsWith("/reservation")) {
      return Promise.resolve(Response.json(production.preparation));
    }
    if (url.pathname.includes("/claims/")) {
      return Promise.resolve(Response.json(production.history));
    }
    if (url.pathname.endsWith("/artifact")) {
      throw new Error(
        "Artifact delivery is not part of this synthetic fixture",
      );
    }
    return Promise.resolve(Response.json(production.manifest));
  }
  if (params.has("order-admin") && url.pathname.startsWith("/api/")) {
    if (init?.method && init.method !== "GET") {
      throw new Error("Read-only order fixture");
    }
    if (url.pathname === "/api/admin/orders") {
      return nativeFetch(
        `/fixtures/marketplace-orders${
          params.has("digital") ? "?digital" : ""
        }`,
      );
    }
    if (url.pathname === "/api/admin/payment-alerts") {
      return Promise.resolve(
        Response.json({ alerts: [], events: [], eventCount: 0 }),
      );
    }
    throw new Error("Unexpected order fixture API");
  }
  return nativeFetch(input, init);
};
createRoot(document.getElementById("root")!).render(
  <>
    <div className="border-b bg-amber-50 px-6 py-2 text-xs">
      LOCAL FIXTURE · Synthetic rights and metadata · No accounts or external
      services
    </div>
    <main
      className={params.has("finance") || params.has("earnings") ||
          params.has("production")
        ? ""
        : "page-container py-10"}
    >
      {!params.has("purchases") && !params.has("finance") &&
        !params.has("earnings") && !params.has("production") && (
        <>
          <p className="section-label mb-3">Commercial publishing</p>
          <h1 className="mb-8 font-serif text-4xl">
            {params.has("checkout")
              ? "Make room for a little read."
              : params.has("order") || params.has("order-admin")
              ? "Accepted marketplace order"
              : params.has("basket")
              ? "Your little collection"
              : params.has("admin")
              ? "Marketplace control room"
              : "Your bookshop listing"}
          </h1>
        </>
      )}
      {params.has("production")
        ? (
          <AdminProductionDesk
            initialJobId={params.get("jobId") ?? ""}
            initialItemId={params.get("itemId") ?? ""}
          />
        )
        : params.has("finance")
        ? (
          <AdminFinanceDesk
            overview={financeOverview}
            order={params.has("author")
              ? null
              : physicalCase
              ? physicalOrder
              : recoveryCase
              ? recoveryOrder
              : cancellationCase
              ? cancellationOrder
              : financeOrder}
            author={params.has("author")
              ? { author: { id: "synthetic-author", name: "Zoë" }, earnings }
              : null}
          />
        )
        : params.has("earnings")
        ? (
          <AuthorEarningsLedger
            data={params.has("unavailable") ? null : earnings}
            unavailable={params.has("unavailable")}
          />
        )
        : params.has("checkout")
        ? (
          <MarketplaceCheckout
            buyerId="independent-buyer"
            enabled={!params.has("disabled")}
          />
        )
        : params.has("purchases")
        ? <PurchasesFixture />
        : params.has("order-admin")
        ? <OrderModeration />
        : params.has("order")
        ? <OrderFixture />
        : params.has("basket")
        ? (
          <>
            <AddToBasket
              book={{
                id: "fixture-listing",
                versionId: "fixture-edition",
                formats: { physical: true, digital: true },
              }}
            />
            <MarketplaceBasket />
          </>
        )
        : params.has("admin")
        ? (
          <div className="grid gap-8 lg:grid-cols-2">
            <section className="card p-6">
              <MarketplaceAdminForm
                title="Record review"
                action="REVIEW"
                target={{ listingId: "fixture-listing" }}
                defaults={{ expectedRevision: 7 }}
                fields={[
                  {
                    name: "decision",
                    label: "Decision",
                    options: [{
                      value: "REJECT",
                      label: "Reject with explanation",
                    }, { value: "DISABLE", label: "Disable new sales" }],
                  },
                  {
                    name: "reason",
                    label: "Review evidence and explanation",
                    multiline: true,
                  },
                ]}
              />
            </section>
            <section className="card p-6">
              <PublicMediaUpload />
            </section>
          </div>
        )
        : (
          <ListingEditor
            enabled={!params.has("disabled")}
            initial={{
              versionId: "fixture-edition",
              title: "The Lantern and the Sea",
              description:
                "Émilie follows a small light across the harbor. An independent story, made to fold into your pocket.",
              categoryId: "stories",
              tags: ["sea", "stories"],
              physicalEnabled: true,
              digitalEnabled: true,
              coverMediaId: null,
              previewMediaId: null,
            }}
            listing={{
              id: "fixture-listing",
              slug: "lantern-and-sea",
              revision: 7,
              status: params.get("status") ?? "DRAFT",
            }}
            editions={[{
              id: "fixture-edition",
              edition: 1,
              sourceSubmissionId: "fixture-submission",
              titleSnapshot: "The Lantern and the Sea",
              publicMedia: [],
            }]}
            categories={[{ id: "stories", name: "Stories" }]}
            policy={{
              id: "fixture-policy",
              version: "fixture-v1",
              textDigest: "a".repeat(64),
              text:
                "Synthetic browser-test policy only.\nThis fixture does not grant commercial rights or authorize marketplace sales.",
            }}
          />
        )}
    </main>
  </>,
);

function PurchasesFixture() {
  const [shelf, setShelf] = useState<
    {
      items: PurchasedEditionView[];
      page: number;
      hasNext: boolean;
      unavailable?: boolean;
    } | null
  >(null);
  useEffect(() => {
    let active = true;
    nativeFetch(
      `/fixtures/purchases?case=${
        encodeURIComponent(params.get("purchaseCase") ?? "available")
      }`,
    )
      .then((response) => {
        if (!response.ok) throw new Error("Fixture unavailable");
        return response.json();
      })
      .then((data) => {
        if (active) setShelf(data);
      })
      .catch(() => {
        if (active) {
          setShelf({ items: [], page: 1, hasNext: false, unavailable: true });
        }
      });
    return () => {
      active = false;
    };
  }, []);
  return shelf
    ? <PurchasesShelf {...shelf} />
    : <p role="status">Loading purchases fixture…</p>;
}

function OrderFixture() {
  const [order, setOrder] = useState<MarketplaceOrderView | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    nativeFetch(
      `/fixtures/marketplace-order${params.has("digital") ? "?digital" : ""}`,
    )
      .then((response) => {
        if (!response.ok) throw new Error("Fixture unavailable");
        return response.json();
      })
      .then((data) => {
        if (active) setOrder(data.order);
      })
      .catch(() => {
        if (active) setError(true);
      });
    return () => {
      active = false;
    };
  }, []);
  return error
    ? <p role="alert">Order fixture unavailable.</p>
    : order
    ? <MarketplaceOrderDetails order={order} />
    : <p role="status">Loading order fixture…</p>;
}
