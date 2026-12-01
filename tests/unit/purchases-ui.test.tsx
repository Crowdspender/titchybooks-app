// @vitest-environment jsdom
import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import PurchasesShelf from "@/components/marketplace/PurchasesShelf";
import type { PurchasedEditionView } from "@/lib/marketplace/purchases";
import { PERSONAL_USE_LICENSE } from "@/lib/marketplace/license";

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
afterEach(cleanup);
const purchase: PurchasedEditionView = {
  id: "my-edition",
  orderId: "original-order",
  versionId: "pinned-edition",
  title: "The Moon’s Small Library",
  author: "Zoë",
  edition: 2,
  purchasedAt: "2026-01-02T12:00:00Z",
  license: PERSONAL_USE_LICENSE,
  access: "AVAILABLE",
  includedFiles: ["print", "reading"],
};
it("offers native same-origin exact-edition links, license and original order without save claims", () => {
  render(<PurchasesShelf items={[purchase]} page={1} hasNext={false} />);
  expect(screen.getByRole("heading", { name: purchase.title })).toBeTruthy();
  const link = screen.getByRole("link", { name: /Download print\/fold PDF/ });
  expect(link.getAttribute("href")).toBe(
    "/api/purchases/my-edition/downloads?kind=print",
  );
  expect(link.getAttribute("target")).toBe("_blank");
  expect(link.hasAttribute("download")).toBe(false);
  expect(
    screen.getByRole("link", { name: /Download reading PDF/ }).getAttribute(
      "href",
    ),
  ).toContain("kind=reading");
  expect(screen.getByText(PERSONAL_USE_LICENSE.text)).toBeTruthy();
  expect(screen.getByText(/started request does not confirm a saved file/))
    .toBeTruthy();
  for (const forbidden of ["Edit book", "Add to Vault", "Download source"]) {
    expect(screen.queryByText(forbidden)).toBeNull();
  }
});
it.each(["CONTENT_HOLD", "PAYMENT_HOLD"] as const)(
  "withholds download links for %s and offers support",
  (access) => {
    render(
      <PurchasesShelf
        items={[{ ...purchase, access }]}
        page={1}
        hasNext={false}
      />,
    );
    expect(screen.queryByRole("link", { name: /Download print/ })).toBeNull();
    expect(screen.getByRole("status")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Contact support" })).toBeTruthy();
  },
);
it("advertises only the files included in the sold edition", () => {
  render(
    <PurchasesShelf
      items={[{ ...purchase, includedFiles: ["print"] }]}
      page={1}
      hasNext={false}
    />,
  );
  expect(screen.queryByRole("link", { name: /Download reading/ })).toBeNull();
  expect(screen.getByText(/No reading PDF was included/)).toBeTruthy();
});
it("shows the digital-only empty state and keeps physical orders separate", () => {
  render(<PurchasesShelf items={[]} page={1} hasNext={false} />);
  expect(screen.getByRole("heading", { name: "No digital purchases yet" }))
    .toBeTruthy();
  expect(screen.getByText(/Physical-only orders/)).toBeTruthy();
});
it("retains retry and pagination recovery without a false empty state on load failure", () => {
  render(<PurchasesShelf items={[]} page={2} hasNext={false} unavailable />);
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(
    screen.getByRole("link", { name: "Retry purchases" }).getAttribute("href"),
  ).toContain("page=2");
  expect(screen.queryByText("No digital purchases yet")).toBeNull();
});
it("provides bounded previous/next navigation", () => {
  render(<PurchasesShelf items={[purchase]} page={2} hasNext />);
  expect(screen.getByRole("link", { name: "Previous" }).getAttribute("href"))
    .toBe("?page=1");
  expect(screen.getByRole("link", { name: "Next" }).getAttribute("href")).toBe(
    "?page=3",
  );
});
