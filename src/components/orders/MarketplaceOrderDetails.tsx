import type { MarketplaceOrderView } from "@/lib/marketplace/order-readers";
import { formatCharge } from "@/lib/pricing/currency";
import PaymentStatus from "./PaymentStatus";
import { fulfillmentStateLabel } from "@/lib/marketplace/fulfillment-status";

const gbp = (pence: number) => formatCharge(pence, "GBP");

/** Accepts only the redacted, exact-edition DTO, never a raw order or live listing. */
export default function MarketplaceOrderDetails(
  { order }: { order: MarketplaceOrderView },
) {
  return (
    <div className="space-y-5 min-w-0">
      <section
        className="card p-5 sm:p-6"
        aria-label="Accepted marketplace items"
      >
        <p className="section-label mb-2">
          GBP marketplace · accepted editions
        </p>
        <p
          className="text-sm mb-5"
          style={{ color: "var(--color-text-muted)" }}
        >
          {order.physicalCopies} physical copies · {order.digitalLicenses}{" "}
          digital licenses. These are the editions and prices accepted with this
          order.
        </p>
        <ul className="space-y-4">
          {order.items.map((item) => (
            <li
              key={item.id}
              className="border-t pt-4 space-y-2 break-words"
              style={{ borderColor: "var(--color-border)" }}
            >
              <div className="flex flex-wrap justify-between items-start gap-3">
                <div className="min-w-0">
                  <h2 className="font-semibold">{item.title}</h2>
                  <p
                    className="text-sm"
                    style={{ color: "var(--color-text-muted)" }}
                  >
                    {item.author ?? "Author not recorded"} · Edition{" "}
                    {item.edition}
                  </p>
                  <p className="text-sm">
                    {item.format === "PHYSICAL"
                      ? `${item.quantity} physical copies`
                      : "1 personal digital license"}
                  </p>
                </div>
                <p className="font-semibold tabular-nums">
                  {gbp(item.grossPence)}
                </p>
              </div>
              <dl className="text-sm space-y-1">
                <Amount
                  label="List price per copy/license"
                  value={gbp(item.listUnitPence)}
                />
                <Amount
                  label="Original line total"
                  value={gbp(item.originalPence)}
                />
                {item.tierDiscountPence > 0 && (
                  <Amount
                    label="Quantity discount"
                    value={`−${gbp(item.tierDiscountPence)}`}
                  />
                )}
                {item.digitalPromotionPence > 0 && (
                  <Amount
                    label="Digital promotion"
                    value={`−${gbp(item.digitalPromotionPence)}`}
                  />
                )}
                {item.basketDiscountPence > 0 && (
                  <Amount
                    label="Allocated basket discount"
                    value={`−${gbp(item.basketDiscountPence)}`}
                  />
                )}
                <Amount label="Included tax" value={gbp(item.taxPence)} />
              </dl>
              {item.includedFiles.length > 0 && (
                <p
                  className="text-xs"
                  style={{ color: "var(--color-text-muted)" }}
                >
                  Included files: {item.includedFiles.map((file) =>
                    file === "reading-pdf" ? "reading PDF" : "print/fold PDF"
                  ).join(", ")}. File inclusion does not grant download access
                  without an active purchased entitlement.
                </p>
              )}
            </li>
          ))}
        </ul>
      </section>
      {order.physicalCopies > 0 && (
        <section
          className="card p-5 sm:p-6"
          aria-label="Recorded physical fulfillment"
        >
          <h2 className="section-label mb-3">
            Physical fulfillment · recorded evidence
          </h2>
          <p className="font-semibold">
            {fulfillmentStateLabel[order.fulfillment.state]}
          </p>
          <p className="text-sm mt-2">
            Produced {order.fulfillment.producedQuantity ?? "unknown"} · Shipped
            {" "}
            {order.fulfillment.shippedQuantity ?? "unknown"} · Delivered{" "}
            {order.fulfillment.deliveredQuantity ?? "unknown"}
          </p>
          {order.fulfillment.items.map((item) => (
            <p key={item.orderItemId} className="text-sm mt-2 break-words">
              {order.items.find((line) =>
                line.id === item.orderItemId
              )?.title}: {fulfillmentStateLabel[item.state]} ·{" "}
              {item.deliveredQuantity} delivered / {item.remainingQuantity}{" "}
              remaining requirement · {item.canceledQuantity} canceled
            </p>
          ))}
          <p className="text-xs mt-3">
            Recorded quantities remain visible through refunds and review holds.
            Payment and download access are separate; this display does not
            authorize production or commission release.
          </p>
        </section>
      )}
      <div className="grid gap-5 md:grid-cols-2">
        <section className="card p-5 sm:p-6" aria-label="Accepted charge">
          <h2 className="section-label mb-4">Accepted charge</h2>
          <dl className="space-y-2 text-sm">
            <Amount
              label="Items"
              value={gbp(
                order.items.reduce((sum, item) => sum + item.grossPence, 0),
              )}
            />
            <Amount label="Shipping" value={gbp(order.shippingPence)} />
            <Amount
              label="Total (tax inclusive)"
              value={gbp(order.expectedMinorAmount)}
            />
            <Amount label="Included tax" value={gbp(order.taxPence)} />
          </dl>
          <p
            className="mt-4 text-xs"
            style={{ color: "var(--color-text-muted)" }}
          >
            Accepted{" "}
            {new Date(order.quoteAcceptedAt).toLocaleString("en-US")}. Native
            GBP; no currency conversion or repricing.
          </p>
        </section>
        <section className="card p-5 sm:p-6" aria-label="Marketplace payment">
          <h2 className="section-label mb-4">Payment</h2>
          <PaymentStatus
            state={order.paymentState}
            hold={order.paymentHold}
            summary={order.paymentSummary}
            origin="MARKETPLACE"
          />
          <p
            className="mt-3 text-xs"
            style={{ color: "var(--color-text-muted)" }}
          >
            Payment, download access, and physical delivery are tracked
            separately. Marketplace purchases do not create Vault copies.
          </p>
        </section>
        {order.shippingAddress && (
          <section
            className="card p-5 sm:p-6"
            aria-label="Marketplace shipping"
          >
            <h2 className="section-label mb-4">Shipping address</h2>
            <address className="not-italic text-sm space-y-1 break-words">
              <p className="font-semibold">{order.shippingAddress.name}</p>
              <p>{order.shippingAddress.line1}</p>
              {order.shippingAddress.line2 && (
                <p>{order.shippingAddress.line2}</p>
              )}
              <p>
                {order.shippingAddress.city}, {order.shippingAddress.postcode}
              </p>
              {order.shippingAddress.region && (
                <p>{order.shippingAddress.region}</p>
              )}
              <p>{order.shippingAddress.country}</p>
            </address>
            {order.shippingService && (
              <p className="mt-3 text-sm">
                Accepted service: {order.shippingService}
              </p>
            )}
          </section>
        )}
        <section
          className="card p-5 sm:p-6"
          aria-label="Accepted personal license"
        >
          <h2 className="section-label mb-4">Personal-use license</h2>
          <p className="text-sm break-words">{order.license.text}</p>
          <p
            className="mt-2 text-xs"
            style={{ color: "var(--color-text-muted)" }}
          >
            {order.license.version}
          </p>
        </section>
      </div>
    </div>
  );
}

function Amount({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-wrap justify-between gap-x-4 gap-y-1">
      <dt>{label}</dt>
      <dd className="font-medium tabular-nums">{value}</dd>
    </div>
  );
}
