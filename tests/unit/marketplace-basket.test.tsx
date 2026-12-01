// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import MarketplaceBasket, {
  AddToBasket,
} from "@/components/marketplace/MarketplaceBasket";
import {
  type BasketLine,
  basketLineKey,
  changeBasket,
  emptyBasket,
  normalizeBasketSelection,
} from "@/lib/marketplace/basket";
import {
  BASKET_STORAGE_KEY,
  basketServerSnapshot,
  basketStorageSnapshot,
  decodeBasketSnapshot,
  subscribeBasket,
  updateStoredBasket,
} from "@/lib/marketplace/basket-storage";

const physical: BasketLine = {
  listingId: "listing-a",
  versionId: "edition-a",
  format: "PHYSICAL",
  quantity: 2,
};
const digital: BasketLine = { ...physical, format: "DIGITAL", quantity: 1 };
const book = {
  id: physical.listingId,
  versionId: physical.versionId,
  formats: { physical: true, digital: true },
};
const request = vi.fn<typeof fetch>();
const selection = (lines = [physical, digital]) => ({
  version: 1 as const,
  lines,
});
const stored = () =>
  JSON.parse(window.localStorage.getItem(BASKET_STORAGE_KEY)!);
const button = (name: string | RegExp) => screen.getByRole("button", { name });
beforeEach(() => {
  localStorage.clear();
  request.mockReset();
  request.mockResolvedValue(
    Response.json({ error: "Closed" }, { status: 503 }),
  );
  vi.stubGlobal("fetch", request);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("identifier-only selection", () => {
  it("merges physical duplicates, deduplicates licenses, and sorts stably without mutation", () => {
    const raw = selection([physical, digital, physical, digital]);
    expect(normalizeBasketSelection(raw)).toEqual(
      selection([digital, { ...physical, quantity: 4 }]),
    );
    expect(raw.lines[0].quantity).toBe(2);
    expect(normalizeBasketSelection(selection([...raw.lines].reverse())))
      .toEqual(normalizeBasketSelection(raw));
  });
  it.each([0, -1, 1.5, 10001, NaN, Infinity, "2"])(
    "rejects invalid quantities: %s",
    (quantity) => {
      expect(() =>
        normalizeBasketSelection(
          selection([{ ...physical, quantity } as BasketLine]),
        )
      ).toThrow();
    },
  );
  it("rejects prices, author identity, root identity, personal data, and unknown fields", () => {
    for (
      const field of [
        "price",
        "authorId",
        "rootId",
        "email",
        "title",
        "storageKey",
      ]
    ) {
      expect(() =>
        normalizeBasketSelection(
          selection([{ ...physical, [field]: "forged" }]),
        )
      ).toThrow();
    }
    expect(() =>
      normalizeBasketSelection({ ...selection(), buyerId: "forged" })
    ).toThrow();
  });
  it("rejects conflicting editions and listing aliases, but permits both formats of one edition", () => {
    expect(() =>
      normalizeBasketSelection(
        selection([physical, { ...digital, versionId: "newer" }]),
      )
    ).toThrow("Conflicting editions");
    expect(() =>
      normalizeBasketSelection(
        selection([physical, { ...digital, listingId: "alias" }]),
      )
    ).toThrow("Conflicting editions");
    expect(normalizeBasketSelection(selection()).lines).toHaveLength(2);
  });
  it("bounds combined quantities and line count rather than silently clamping", () => {
    expect(() =>
      normalizeBasketSelection(
        selection([{ ...physical, quantity: 6000 }, {
          ...physical,
          quantity: 6000,
        }]),
      )
    ).toThrow("manual quote");
    expect(() =>
      normalizeBasketSelection(
        selection(Array.from({ length: 1001 }, () => digital)),
      )
    ).toThrow();
    expect(() =>
      normalizeBasketSelection(selection([{ ...digital, quantity: 2 }]))
    ).toThrow();
  });
  it("updates or removes only the requested line and does not mutate the original", () => {
    const original = normalizeBasketSelection(selection());
    const changed = changeBasket(original, {
      kind: "QUANTITY",
      key: basketLineKey(physical),
      quantity: 10,
    });
    expect(changed.lines).toContainEqual({ ...physical, quantity: 10 });
    expect(original.lines).toContainEqual(physical);
    expect(
      changeBasket(changed, { kind: "REMOVE", key: basketLineKey(digital) })
        .lines,
    ).toHaveLength(1);
    expect(() => changeBasket(original, { kind: "REMOVE", key: "absent" }))
      .toThrow("changed");
    expect(changeBasket(original, { kind: "CLEAR" })).toEqual(emptyBasket());
  });
});

describe("browser storage", () => {
  it("has a stable SSR/loading snapshot and an empty first-visit basket", () => {
    expect(basketServerSnapshot()).toBeUndefined();
    expect(decodeBasketSnapshot(undefined)).toEqual({ state: "LOADING" });
    expect(decodeBasketSnapshot(basketStorageSnapshot())).toEqual({
      state: "READY",
      basket: emptyBasket(),
    });
  });
  it("never overwrites malformed storage until the user explicitly clears it", () => {
    localStorage.setItem(BASKET_STORAGE_KEY, "{broken");
    expect(decodeBasketSnapshot(basketStorageSnapshot()).state).toBe("ERROR");
    expect(() => updateStoredBasket({ kind: "ADD", line: physical })).toThrow(
      "could not be read",
    );
    expect(localStorage.getItem(BASKET_STORAGE_KEY)).toBe("{broken");
    updateStoredBasket({ kind: "CLEAR" });
    expect(stored()).toEqual(emptyBasket());
    expect(decodeBasketSnapshot("x".repeat(256 * 1024 + 1)).state).toBe(
      "ERROR",
    );
  });
  it("rereads newer selections and retains unrelated local keys", () => {
    localStorage.setItem("editor-draft", "untouched");
    updateStoredBasket({ kind: "ADD", line: physical });
    localStorage.setItem(
      BASKET_STORAGE_KEY,
      JSON.stringify(selection([digital])),
    );
    updateStoredBasket({ kind: "ADD", line: physical });
    expect(stored().lines).toEqual([digital, physical]);
    expect(localStorage.getItem("editor-draft")).toBe("untouched");
  });
  it("reports blocked storage and failed writes without a success event", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeBasket(listener);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("Quota exceeded");
    });
    expect(() => updateStoredBasket({ kind: "ADD", line: physical })).toThrow(
      "could not be saved",
    );
    expect(listener).not.toHaveBeenCalled();
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("Blocked");
    });
    expect(decodeBasketSnapshot(basketStorageSnapshot())).toMatchObject({
      state: "ERROR",
      error: expect.stringContaining("unavailable"),
    });
    unsubscribe();
  });
  it("notifies same-tab and matching cross-tab changes and unsubscribes correctly", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeBasket(listener);
    updateStoredBasket({ kind: "ADD", line: digital });
    window.dispatchEvent(new StorageEvent("storage", { key: "unrelated" }));
    window.dispatchEvent(
      new StorageEvent("storage", { key: BASKET_STORAGE_KEY }),
    );
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(listener).toHaveBeenCalledTimes(3);
    unsubscribe();
    window.dispatchEvent(
      new StorageEvent("storage", { key: BASKET_STORAGE_KEY }),
    );
    expect(listener).toHaveBeenCalledTimes(3);
  });
});

describe("basket controls", () => {
  it("adds physical copies and a single digital license without making an order request", () => {
    render(<AddToBasket book={book} />);
    fireEvent.change(screen.getByLabelText("Copies"), {
      target: { value: "3" },
    });
    fireEvent.click(button("Add to basket"));
    fireEvent.change(screen.getByLabelText("Choose a format"), {
      target: { value: "DIGITAL" },
    });
    fireEvent.click(button("Add to basket"));
    fireEvent.click(button("Add to basket"));
    expect(stored().lines).toEqual([digital, { ...physical, quantity: 3 }]);
    expect(screen.getByRole("status").textContent).toContain(
      "Saved to your basket",
    );
    expect(request).not.toHaveBeenCalled();
  });
  it("does not claim an add succeeded when browser storage fails", () => {
    render(<AddToBasket book={book} />);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("Blocked");
    });
    fireEvent.click(button("Add to basket"));
    expect(screen.getByRole("alert").textContent).toContain(
      "could not be saved",
    );
    expect(screen.queryByRole("status")).toBeNull();
  });
  it("shows an empty basket without authentication or a catalog request", () => {
    render(<MarketplaceBasket />);
    expect(screen.getByText("Your basket is empty.")).toBeTruthy();
    expect(request).not.toHaveBeenCalled();
  });
  it("keeps gated selections editable, stores identifiers only, and disables checkout", async () => {
    localStorage.setItem(BASKET_STORAGE_KEY, JSON.stringify(selection()));
    render(<MarketplaceBasket />);
    await screen.findByText(
      "The marketplace is not open yet. Your selections are still saved.",
    );
    expect(button("Checkout unavailable").matches(":disabled")).toBe(true);
    fireEvent.change(screen.getByLabelText("Copies for selection 2"), {
      target: { value: "5" },
    });
    fireEvent.click(button("Update quantity"));
    expect(stored().lines).toContainEqual({ ...physical, quantity: 5 });
    fireEvent.click(button("Remove selection 1 PDF"));
    expect(stored().lines).toEqual([{ ...physical, quantity: 5 }]);
    expect(request.mock.calls.every(([url]) => url === "/api/shop/basket"))
      .toBe(true);
    fireEvent.click(button("Clear saved basket"));
    expect(screen.getByText("Your basket is empty.")).toBeTruthy();
  });
  it("does not display a late response for an earlier selection", async () => {
    let first!: (response: Response) => void;
    request.mockImplementationOnce(() =>
      new Promise((resolve) => {
        first = resolve;
      })
    );
    localStorage.setItem(
      BASKET_STORAGE_KEY,
      JSON.stringify(selection([physical])),
    );
    render(<MarketplaceBasket />);
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    act(() => {
      updateStoredBasket({ kind: "REMOVE", key: basketLineKey(physical) });
    });
    await act(async () => {
      first(
        Response.json({
          lines: [{ selection: physical, product: { title: "Stale title" } }],
        }),
      );
    });
    expect(screen.queryByText("Stale title")).toBeNull();
    expect(screen.getByText("Your basket is empty.")).toBeTruthy();
    expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });
  it("shows a generic unavailable edition without substituting or silently removing it", async () => {
    request.mockResolvedValue(
      Response.json({ lines: [{ selection: physical, product: null }] }),
    );
    localStorage.setItem(
      BASKET_STORAGE_KEY,
      JSON.stringify(selection([physical])),
    );
    render(<MarketplaceBasket />);
    await screen.findByText(
      "This edition or format is unavailable. No newer edition has been substituted.",
    );
    expect(stored().lines).toEqual([physical]);
  });
});
