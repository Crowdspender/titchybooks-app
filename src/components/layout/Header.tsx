"use client";

import { signOut, useSession } from "next-auth/react";
import Image from "next/image";
import Link from "next/link";
import { useState } from "react";

export default function Header() {
  const { data: session } = useSession();
  const [mobileOpen, setMobileOpen] = useState(false);

  function requestSignOut() {
    const proceed = () => {
      void signOut({ callbackUrl: "/" });
    };
    if (
      window.dispatchEvent(
        new CustomEvent("titchybook-before-leave", {
          cancelable: true,
          detail: { proceed },
        }),
      )
    ) proceed();
  }

  return (
    <header
      className="sticky top-0 z-50 border-b"
      style={{
        background: "rgba(250, 250, 247, 0.92)",
        backdropFilter: "blur(12px)",
        WebkitBackdropFilter: "blur(12px)",
        borderColor: "var(--color-border)",
      }}
    >
      <div className="page-container flex h-16 items-center justify-between">
        {/* Brand */}
        <Link
          href="/"
          className="flex shrink-0 items-center no-underline"
        >
          <Image
            src="/titchybooks-logo.png"
            alt="Titchybooks"
            width={36}
            height={36}
            className="h-9 w-auto"
            priority
          />
        </Link>

        {/* Desktop nav */}
        <nav className="hidden xl:flex items-center gap-1">
          <NavLink href="/shop">Shop</NavLink>
          <NavLink href="/basket">Basket</NavLink>
          {session?.user
            ? (
              <>
                <NavLink href="/dashboard">Dashboard</NavLink>
                <NavLink href="/dashboard/purchases">Purchases</NavLink>
                <NavLink href="/create?new=true">New Book</NavLink>
                <NavLink href="/vault">Vault</NavLink>
                <NavLink href="/contact">Contact</NavLink>
                {session.user.role === "ADMIN" && (
                  <>
                    <NavDivider />
                    <NavLink href="/admin">Admin</NavLink>
                    <NavLink href="/admin/templates">Templates</NavLink>
                    <NavLink href="/admin/pricing">Pricing</NavLink>
                    <NavLink href="/admin/queue">Queue</NavLink>
                  </>
                )}
                <NavDivider />
                <span
                  className="max-w-36 truncate px-3 py-1 text-xs font-medium rounded-full"
                  title={session.user.email ?? undefined}
                  style={{
                    background: "var(--color-primary-muted)",
                    color: "var(--color-primary)",
                  }}
                >
                  {session.user.email?.split("@")[0]}
                </span>
                <button
                  onClick={requestSignOut}
                  className="btn btn-ghost btn-sm"
                  style={{ color: "var(--color-text-muted)" }}
                >
                  Sign out
                </button>
              </>
            )
            : (
              <>
                <NavLink href="/login">Sign in</NavLink>
                <NavLink href="/vault">Vault</NavLink>
                <NavLink href="/contact">Contact</NavLink>
                <Link
                  href="/register"
                  className="btn btn-primary btn-sm ml-2"
                >
                  Get started
                </Link>
              </>
            )}
        </nav>

        {/* Mobile menu button */}
        <div className="xl:hidden">
          <button
            className="btn btn-ghost btn-sm p-2"
            onClick={() => setMobileOpen((v) => !v)}
            aria-label="Toggle menu"
            aria-expanded={mobileOpen}
          >
            {mobileOpen
              ? (
                <svg
                  width="20"
                  height="20"
                  viewBox="0 0 20 20"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                >
                  <path d="M5 5l10 10M15 5L5 15" />
                </svg>
              )
              : (
                <svg
                  width="20"
                  height="20"
                  viewBox="0 0 20 20"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                >
                  <path d="M3 5h14M3 10h14M3 15h14" />
                </svg>
              )}
          </button>
        </div>
      </div>

      {/* Mobile nav dropdown */}
      {mobileOpen && (
        <div
          className="xl:hidden border-t"
          style={{
            borderColor: "var(--color-border)",
            background: "var(--color-surface)",
          }}
        >
          <div className="page-container py-4 flex flex-col gap-1">
            <MobileNavLink href="/shop" onClick={() => setMobileOpen(false)}>
              Shop
            </MobileNavLink>
            <MobileNavLink href="/basket" onClick={() => setMobileOpen(false)}>
              Basket
            </MobileNavLink>
            {session?.user
              ? (
                <>
                  <MobileNavLink
                    href="/dashboard"
                    onClick={() => setMobileOpen(false)}
                  >
                    Dashboard
                  </MobileNavLink>
                  <MobileNavLink
                    href="/dashboard/purchases"
                    onClick={() => setMobileOpen(false)}
                  >
                    Purchases
                  </MobileNavLink>
                  <MobileNavLink
                    href="/create?new=true"
                    onClick={() => setMobileOpen(false)}
                  >
                    New Book
                  </MobileNavLink>
                  <MobileNavLink
                    href="/vault"
                    onClick={() => setMobileOpen(false)}
                  >
                    Vault
                  </MobileNavLink>
                  <MobileNavLink
                    href="/contact"
                    onClick={() => setMobileOpen(false)}
                  >
                    Contact
                  </MobileNavLink>
                  {session.user.role === "ADMIN" && (
                    <>
                      <div
                        className="my-2 h-px"
                        style={{ background: "var(--color-border)" }}
                      />
                      <MobileNavLink
                        href="/admin"
                        onClick={() => setMobileOpen(false)}
                      >
                        Admin
                      </MobileNavLink>
                      <MobileNavLink
                        href="/admin/templates"
                        onClick={() => setMobileOpen(false)}
                      >
                        Templates
                      </MobileNavLink>
                      <MobileNavLink
                        href="/admin/pricing"
                        onClick={() => setMobileOpen(false)}
                      >
                        Pricing
                      </MobileNavLink>
                      <MobileNavLink
                        href="/admin/queue"
                        onClick={() => setMobileOpen(false)}
                      >
                        Queue
                      </MobileNavLink>
                    </>
                  )}
                  <div
                    className="my-2 h-px"
                    style={{ background: "var(--color-border)" }}
                  />
                  <div
                    className="max-w-full break-all px-3 py-1.5 text-xs font-medium rounded-full w-fit mb-1"
                    style={{
                      background: "var(--color-primary-muted)",
                      color: "var(--color-primary)",
                    }}
                  >
                    {session.user.email}
                  </div>
                  <button
                    onClick={requestSignOut}
                    className="btn btn-ghost btn-sm justify-start"
                  >
                    Sign out
                  </button>
                </>
              )
              : (
                <>
                  <MobileNavLink
                    href="/login"
                    onClick={() => setMobileOpen(false)}
                  >
                    Sign in
                  </MobileNavLink>
                  <MobileNavLink
                    href="/vault"
                    onClick={() => setMobileOpen(false)}
                  >
                    Vault
                  </MobileNavLink>
                  <MobileNavLink
                    href="/contact"
                    onClick={() => setMobileOpen(false)}
                  >
                    Contact
                  </MobileNavLink>
                  <Link
                    href="/register"
                    className="btn btn-primary btn-sm mt-2 w-fit"
                    onClick={() => setMobileOpen(false)}
                  >
                    Get started
                  </Link>
                </>
              )}
          </div>
        </div>
      )}
    </header>
  );
}

function NavLink({
  href,
  children,
}: {
  href: string;
  children: React.ReactNode;
}) {
  return (
    <Link
      href={href}
      className="whitespace-nowrap px-3 py-1.5 text-sm font-medium rounded-full transition-colors no-underline"
      style={{
        color: "var(--color-text-muted)",
        transition:
          "color var(--transition-fast), background var(--transition-fast)",
      }}
      onMouseEnter={(e) => {
        e.currentTarget.style.color = "var(--color-text)";
        e.currentTarget.style.background = "var(--color-border)";
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.color = "var(--color-text-muted)";
        e.currentTarget.style.background = "transparent";
      }}
    >
      {children}
    </Link>
  );
}

function NavDivider() {
  return (
    <span
      className="mx-1.5 inline-block w-px h-4"
      style={{ background: "var(--color-border-strong)" }}
    />
  );
}

function MobileNavLink({
  href,
  children,
  onClick,
}: {
  href: string;
  children: React.ReactNode;
  onClick?: () => void;
}) {
  return (
    <Link
      href={href}
      onClick={onClick}
      className="flex items-center px-3 py-2.5 text-sm font-medium rounded-lg no-underline transition-colors"
      style={{ color: "var(--color-text-muted)" }}
      onMouseEnter={(e) => {
        e.currentTarget.style.background = "var(--color-border)";
        e.currentTarget.style.color = "var(--color-text)";
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.background = "transparent";
        e.currentTarget.style.color = "var(--color-text-muted)";
      }}
    >
      {children}
    </Link>
  );
}
