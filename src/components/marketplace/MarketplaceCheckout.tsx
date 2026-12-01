"use client";

import Link from "next/link";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  basketServerSnapshot,
  basketStorageSnapshot,
  decodeBasketSnapshot,
  subscribeBasket,
} from "@/lib/marketplace/basket-storage";
import {
  acceptanceResultSchema,
  type CustomerCheckoutQuote,
  customerCheckoutQuoteSchema,
  type MarketplaceAcceptance,
  quoteMatchesBasket,
} from "@/lib/marketplace/checkout-contract";
import {
  checkoutRecoverySnapshot,
  clearCheckoutRecovery,
  clearQuotedBasket,
  decodeCheckoutRecovery,
  saveCheckoutRecovery,
  subscribeCheckoutRecovery,
} from "@/lib/marketplace/checkout-storage";
import type { BasketSelection } from "@/lib/marketplace/basket";
import { formatCharge } from "@/lib/pricing/currency";

const money = (pence: number) => formatCharge(pence, "GBP");
const initialAddress = {
  name: "",
  line1: "",
  line2: "",
  city: "",
  region: "",
  postcode: "",
};
type Reviewed = {
  quote: CustomerCheckoutQuote;
  inputKey: string;
  basket: BasketSelection;
};
const errorText = (body: unknown, fallback: string) =>
  body && typeof body === "object" && "error" in body &&
    typeof body.error === "string"
    ? body.error.slice(0, 600)
    : fallback;

/** Receives only server readiness and account identity. The buyer's browser never
 * supplies totals or grants; each mutation is separately authorized server-side. */
export default function MarketplaceCheckout(
  { buyerId, enabled, availability }: {
    buyerId: string;
    enabled: boolean;
    availability?: Readonly<Record<"DIGITAL" | "PHYSICAL", boolean>>;
  },
) {
  const snapshot = useSyncExternalStore(
    subscribeBasket,
    basketStorageSnapshot,
    basketServerSnapshot,
  );
  const basket = useMemo(() => decodeBasketSnapshot(snapshot), [snapshot]);
  const recoverySnapshot = useCallback(
    () => checkoutRecoverySnapshot(buyerId),
    [buyerId],
  );
  const stored = useSyncExternalStore(
    subscribeCheckoutRecovery,
    recoverySnapshot,
    basketServerSnapshot,
  );
  const recovery = useMemo(() => decodeCheckoutRecovery(stored), [stored]);
  const [address, setAddress] = useState(initialAddress);
  const [billing, setBilling] = useState(false);
  const [code, setCode] = useState("");
  const [reviewed, setReviewed] = useState<Reviewed | null>(null);
  const [consent, setConsent] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [accepted, setAccepted] = useState<string | null>(null);
  const [cleanup, setCleanup] = useState<string | null>(null);
  const [now, setNow] = useState(0);
  useEffect(() => {
    if (!reviewed) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [reviewed]);
  const physical = basket.state === "READY" &&
    basket.basket.lines.some((line) => line.format === "PHYSICAL");
  const formatHints = availability ?? { DIGITAL: enabled, PHYSICAL: enabled };
  const selectedFormatsReady = basket.state === "READY" &&
    basket.basket.lines.every((line) => formatHints[line.format] === true);
  const input = basket.state === "READY"
    ? {
      basket: basket.basket,
      billingCountry: billing ? "GB" : "",
      code: code.trim() || null,
      shippingAddress: physical
        ? {
          ...address,
          line2: address.line2.trim() || null,
          region: address.region.trim() || null,
          country: "GB",
        }
        : null,
    }
    : null;
  const inputKey = JSON.stringify(input);
  const current = reviewed?.inputKey === inputKey ? reviewed : null;
  const expired = current ? Date.parse(current.quote.expiresAt) <= now : false;
  const pending = recovery.state === "READY" ? recovery.request : null;
  function invalidate() {
    setReviewed(null);
    setConsent(null);
    setError(null);
  }

  async function preview() {
    if (
      lock.current || !enabled || !selectedFormatsReady || !input || !billing ||
      !input.basket.lines.length || recovery.state !== "READY" || pending
    ) return;
    lock.current = true;
    setBusy(true);
    invalidate();
    try {
      const response = await fetch("/api/marketplace/quotes", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      const body = await response.json();
      if (!response.ok) {
        throw new Error(errorText(body, "This basket could not be quoted."));
      }
      const quote = customerCheckoutQuoteSchema.parse(body.quote);
      if (!quoteMatchesBasket(quote, input.basket)) {
        throw new Error(
          "The quote does not match your selections. Request a fresh review.",
        );
      }
      setReviewed({ quote, inputKey, basket: input.basket });
      setNow(Date.now());
    } catch (cause) {
      setError(
        cause instanceof Error && cause.name !== "ZodError"
          ? cause.message
          : "Quote details could not be verified. Request a fresh review.",
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  async function accept(
    request: MarketplaceAcceptance,
    quoted?: BasketSelection,
  ) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError(null);
    try {
      saveCheckoutRecovery(buyerId, request);
      const response = await fetch("/api/marketplace/checkout", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
      });
      const body = await response.json();
      if (!response.ok) {
        // Only a fenced, unconsumed-quote review rejection permits a new request.
        // Auth/rate/gate/network errors and request-key conflicts retain identity.
        if (response.status === 409 && body.code === "QUOTE_REVIEW_REQUIRED") {
          clearCheckoutRecovery(buyerId, request);
          invalidate();
        }
        throw new Error(
          errorText(
            body,
            "The original request has no confirmed result. Retry it before creating another order.",
          ),
        );
      }
      const result = acceptanceResultSchema.parse(body);
      setAccepted(result.order.id);
      try {
        const cleared = quoted ? clearQuotedBasket(quoted) : false;
        setCleanup(
          cleared
            ? "The unchanged quoted selection was cleared from this browser."
            : "Your basket was kept. Review it before placing another order.",
        );
        clearCheckoutRecovery(buyerId, request);
      } catch {
        setCleanup(
          "The order is retained. Browser cleanup failed; review your basket and original order before purchasing again.",
        );
      }
    } catch (cause) {
      setError(
        cause instanceof Error && cause.name !== "ZodError"
          ? cause.message
          : "The response could not be verified. Recover the original request; do not create another order.",
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  if (accepted) {
    return (
      <section
        className="card space-y-5 p-6 sm:p-8"
        aria-label="Accepted order"
      >
        <p className="section-label">Terms retained · payment separate</p>
        <h2 className="font-serif text-3xl">Your order is recorded.</h2>
        <p className="text-sm">
          Accepting a quote is not payment confirmation. Downloads become
          available only after verified payment and eligibility checks.
        </p>
        <p className="text-sm text-text-muted">{cleanup}</p>
        <Link
          className="btn btn-primary"
          prefetch={false}
          href={`/dashboard/orders/${encodeURIComponent(accepted)}`}
        >
          Open original order and payment status
        </Link>
      </section>
    );
  }
  if (recovery.state === "LOADING") {
    return <p role="status">Checking checkout recovery…</p>;
  }
  if (recovery.state === "BLOCKED") {
    return (
      <section className="card space-y-4 p-6">
        <p role="alert">
          Checkout recovery is unavailable or unreadable. No new acceptance will
          be sent. Review your order history before starting another purchase.
        </p>
        <Link href="/dashboard/orders" className="btn btn-outline">
          Review original orders
        </Link>
      </section>
    );
  }
  if (pending) {
    return (
      <section
        className="card space-y-5 p-6 sm:p-8"
        aria-label="Recover original checkout"
      >
        <p className="section-label">One request, one order</p>
        <h2 className="font-serif text-3xl">Resolve your original request.</h2>
        <p className="text-sm leading-relaxed">
          Its result is not confirmed here. Retrying uses the same previously
          consented quote and request key, even after reload or quote expiry. It
          may complete the original acceptance; it does not start a different
          purchase or payment.
        </p>
        <p className="break-all text-xs text-text-muted">
          Quote reference: {pending.quoteId}
        </p>
        {error && <p role="alert">{error}</p>}
        <div className="flex flex-wrap gap-3">
          <button
            className="btn btn-primary"
            disabled={busy}
            onClick={() => void accept(pending)}
          >
            {busy ? "Checking original request…" : "Recover original request"}
          </button>
          <Link className="btn btn-outline" href="/dashboard/orders">
            Review original orders
          </Link>
        </div>
        <Link className="text-sm underline" href="/contact?topic=other">
          Contact us about this request
        </Link>
      </section>
    );
  }
  if (!enabled) {
    return (
      <section className="card space-y-4 p-6">
        <p className="section-label">Marketplace checkout</p>
        <h2 className="font-serif text-3xl">Not open for new orders yet.</h2>
        <p className="text-sm">
          Your basket stays saved. No quote, order, or payment has been created.
          Existing purchases and original payment history remain available.
        </p>
        <Link href="/basket" className="btn btn-outline">
          Back to your basket
        </Link>
        <Link href="/dashboard/orders" className="ml-3 text-sm underline">
          Order history
        </Link>
      </section>
    );
  }
  if (basket.state !== "READY") {
    return (
      <p role={basket.state === "ERROR" ? "alert" : "status"}>
        {basket.state === "ERROR" ? basket.error : "Loading your selections…"}
      </p>
    );
  }
  if (!basket.basket.lines.length) {
    return (
      <section className="card space-y-4 p-6">
        <h2 className="font-serif text-3xl">Add a little read first.</h2>
        <Link href="/shop" className="btn btn-primary">
          Explore the bookshop
        </Link>
      </section>
    );
  }
  if (!selectedFormatsReady) {
    return (
      <section
        className="card space-y-4 p-6"
        aria-label="Selected format unavailable"
      >
        <p className="section-label">Your selection is retained</p>
        <h2 className="font-serif text-3xl">
          A selected format is not open for new orders.
        </h2>
        <p className="text-sm">
          {physical && !formatHints.PHYSICAL
            ? "Printed-book sales are unavailable."
            : "Personal PDF sales are unavailable."}{" "}
          Your entire basket stays saved. No lines have been removed and no new
          quote, order, or payment has been created.
        </p>
        <Link href="/basket" className="btn btn-outline">
          Review and explicitly revise basket
        </Link>
        <Link href="/dashboard/orders" className="ml-3 text-sm underline">
          Original orders
        </Link>
      </section>
    );
  }

  return (
    <div className="grid items-start gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
      <form
        className="card min-w-0 space-y-5 p-6 sm:p-8"
        onChange={invalidate}
        onSubmit={(event) => {
          event.preventDefault();
          void preview();
        }}
      >
        <fieldset disabled={busy} className="min-w-0 space-y-5">
          <legend className="mb-5 font-serif text-2xl">
            01 / Where it belongs
          </legend>
          <label className="flex items-start gap-3 text-sm leading-relaxed">
            <input
              type="checkbox"
              required
              checked={billing}
              onChange={(event) => setBilling(event.target.checked)}
              className="mt-1"
            />I confirm my billing/tax country is the United Kingdom.
          </label>
          <p className="text-xs text-text-muted">
            Full billing details are collected securely at payment and checked
            against this declaration.
          </p>
          {physical
            ? (
              <div className="space-y-4">
                <p className="section-label">
                  UK delivery · printed books only
                </p>
                {(Object.keys(initialAddress) as Array<
                  keyof typeof initialAddress
                >).map((name) => (
                  <label key={name} className="block text-sm">
                    {({
                      name: "Recipient name",
                      line1: "Address line 1",
                      line2: "Address line 2 (optional)",
                      city: "Town or city",
                      region: "County (optional)",
                      postcode: "UK postcode",
                    })[name]}
                    <input
                      className="input mt-2 block w-full"
                      name={name}
                      value={address[name]}
                      maxLength={name === "postcode"
                        ? 16
                        : name === "city" || name === "region"
                        ? 100
                        : 200}
                      required={name !== "line2" && name !== "region"}
                      autoComplete={({
                        name: "shipping name",
                        line1: "shipping address-line1",
                        line2: "shipping address-line2",
                        city: "shipping address-level2",
                        region: "shipping address-level1",
                        postcode: "shipping postal-code",
                      })[name]}
                      onChange={(event) =>
                        setAddress((value) => ({
                          ...value,
                          [name]: event.target.value,
                        }))}
                    />
                  </label>
                ))}
                <p className="text-sm">
                  Country: United Kingdom. Unsupported postcodes or weights
                  require a manual quote.
                </p>
              </div>
            )
            : (
              <p className="rounded-lg border border-border p-4 text-sm">
                Personal PDFs only. No delivery address or shipping charge is
                needed.
              </p>
            )}
          <label className="block text-sm">
            Pricing code (optional)<input
              className="input mt-2 block w-full"
              maxLength={40}
              value={code}
              onChange={(event) => setCode(event.target.value)}
              autoComplete="off"
            />
          </label>
          <button className="btn btn-primary w-full">
            {busy ? "Checking exact editions…" : "Request itemized quote"}
          </button>
        </fieldset>
        <p className="text-xs leading-relaxed text-text-muted">
          A preview is not a reservation or order. Changing your selection,
          destination, or code requires a fresh review.
        </p>
        <div className="flex flex-wrap gap-4 text-sm">
          <Link href="/basket" className="underline">Edit basket</Link>
          <Link href="/contact?topic=other" className="underline">
            Request a manual quote
          </Link>
        </div>
        {error && <p role="alert" className="text-sm text-error">{error}</p>}
      </form>
      <section
        className="min-w-0 rounded-xl border border-border bg-surface p-6 sm:p-8"
        aria-label="Review quote"
      >
        <p className="section-label mb-3">02 / The exact editions</p>
        <h2 className="font-serif text-3xl">A little collection, itemized.</h2>
        {!current
          ? (
            <p className="mt-6 text-sm text-text-muted">
              {reviewed
                ? "Your selections changed. Request and review a fresh quote."
                : "Request a quote to review current editions, discounts, included tax, and delivery."}
            </p>
          )
          : (
            <>
              <ol className="my-6 divide-y divide-border border-y border-border">
                {current.quote.lines.map((line) => (
                  <li
                    key={`${line.versionId}:${line.format}`}
                    className="space-y-2 py-5"
                  >
                    <p className="section-label">
                      {line.format === "PHYSICAL"
                        ? `${line.quantity} printed copies`
                        : "1 personal PDF license"}
                    </p>
                    <h3 className="break-words font-serif text-2xl">
                      {line.title}
                    </h3>
                    <p className="text-sm text-text-muted">
                      Edition {line.edition} ·{" "}
                      {line.author ?? "Independent author"}
                    </p>
                    <Amount
                      label="List price per copy/license"
                      value={money(line.listUnitPence)}
                    />
                    <Amount
                      label="Original line total"
                      value={money(line.originalPence)}
                    />
                    {line.tierDiscountPence > 0 && (
                      <Amount
                        label="Quantity discount"
                        value={`−${money(line.tierDiscountPence)}`}
                      />
                    )}
                    {line.digitalPromotionPence > 0 && (
                      <Amount
                        label="Digital promotion"
                        value={`−${money(line.digitalPromotionPence)}`}
                      />
                    )}
                    {line.basketDiscountPence > 0 && (
                      <Amount
                        label="Allocated basket discount"
                        value={`−${money(line.basketDiscountPence)}`}
                      />
                    )}
                    <Amount
                      label="Line total (tax inclusive)"
                      value={money(line.grossPence)}
                    />
                    <Amount
                      label="Included item tax"
                      value={money(line.taxPence)}
                    />
                    {line.includedFiles.length > 0 && (
                      <p className="text-xs">
                        Included: {line.includedFiles.map((file) =>
                          file === "reading-pdf"
                            ? "reading PDF"
                            : "print/fold PDF"
                        ).join(", ")}. This exact edition only.
                      </p>
                    )}
                  </li>
                ))}
              </ol>
              <dl className="space-y-3">
                <Amount
                  label="Shipping"
                  value={money(current.quote.shippingPence)}
                />
                <Amount
                  label="Total (tax inclusive)"
                  value={money(current.quote.chargePence)}
                />
                <Amount
                  label="Included tax"
                  value={money(current.quote.taxPence)}
                />
              </dl>
              <p className="mt-5 text-xs text-text-muted">
                Valid until{" "}
                {new Date(current.quote.expiresAt).toLocaleString("en-US")}. The
                server rechecks availability and expiry at acceptance.
              </p>
              <p className="mt-2 break-all text-xs text-text-muted">
                Quote reference: {current.quote.id}
              </p>
              {expired && (
                <p role="status" className="mt-4 text-sm">
                  This quote expired. Request and review a fresh quote.
                </p>
              )}
              {current.quote.license
                ? (
                  <div className="mt-6 space-y-4 border-t border-border pt-5">
                    <p className="text-sm leading-relaxed">
                      {current.quote.license.text}
                    </p>
                    <label className="flex items-start gap-3 text-sm">
                      <input
                        type="checkbox"
                        checked={consent === current.quote.id}
                        disabled={busy || expired}
                        onChange={(event) =>
                          setConsent(
                            event.target.checked ? current.quote.id : null,
                          )}
                        className="mt-1"
                      />I accept this itemized quote and the displayed
                      personal-use license ({current.quote.license.version}).
                    </label>
                    <button
                      className="btn btn-secondary w-full"
                      disabled={busy || expired || consent !== current.quote.id}
                      onClick={() => {
                        if (
                          expired ||
                          Date.now() >= Date.parse(current.quote.expiresAt) ||
                          !enabled || !selectedFormatsReady ||
                          consent !== current.quote.id
                        ) return;
                        const live = decodeBasketSnapshot(
                          basketStorageSnapshot(),
                        );
                        if (
                          live.state !== "READY" ||
                          !quoteMatchesBasket(current.quote, live.basket)
                        ) {
                          setConsent(null);
                          setError(
                            "Your basket changed. Request and review a fresh quote.",
                          );
                          return;
                        }
                        try {
                          void accept({
                            quoteId: current.quote.id,
                            requestKey: crypto.randomUUID(),
                            acceptTerms: true,
                            licenseVersion: current.quote.license!.version,
                          }, current.basket);
                        } catch {
                          setError(
                            "A secure checkout request key could not be created. No order request was sent.",
                          );
                        }
                      }}
                    >
                      Accept quote and create order
                    </button>
                    <p className="text-xs text-text-muted">
                      Payment is a separate step on the original order. Nothing
                      is charged by accepting this quote. Marketplace purchases
                      do not create Vault copies.
                    </p>
                  </div>
                )
                : (
                  <p role="alert" className="mt-5 text-sm">
                    This preview has no approved license snapshot. Request a
                    fresh quote.
                  </p>
                )}
            </>
          )}
      </section>
    </div>
  );
}
function Amount({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-wrap justify-between gap-3 text-sm">
      <dt>{label}</dt>
      <dd className="font-semibold tabular-nums">{value}</dd>
    </div>
  );
}
