import { Suspense } from "react";
import VerifyEmailForm from "@/components/account/VerifyEmailForm";

export const dynamic = "force-dynamic";

export default function VerifyEmailPage() {
  return (
    <Suspense
      fallback={
        <main className="mx-auto max-w-lg px-4 py-16">
          <h1 className="mb-2 text-2xl font-semibold">
            Confirm your email address
          </h1>
          <p className="text-sm text-gray-700">Loading…</p>
        </main>
      }
    >
      <VerifyEmailForm />
    </Suspense>
  );
}
