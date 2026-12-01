"use client";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";

export type ListingFields = {
  versionId: string;
  title: string;
  description: string;
  categoryId: string | null;
  tags: string[];
  physicalEnabled: boolean;
  digitalEnabled: boolean;
  coverMediaId: string | null;
  previewMediaId: string | null;
};
type Edition = {
  id: string;
  edition: number;
  sourceSubmissionId: string;
  titleSnapshot: string | null;
  publicMedia: { id: string; kind: "COVER" | "PREVIEW" }[];
};
export default function ListingEditor(
  { initial, listing, editions, categories, policy, enabled }: {
    initial: ListingFields;
    listing:
      | { id: string; slug: string; revision: number; status: string }
      | null;
    editions: Edition[];
    categories: { id: string; name: string }[];
    policy:
      | { id: string; version: string; text: string; textDigest: string }
      | null;
    enabled: boolean;
  },
) {
  const router = useRouter();
  const lock = useRef(false);
  const [fields, setFields] = useState(initial);
  const [slug, setSlug] = useState(listing?.slug ?? "");
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [reloadRequired, setReloadRequired] = useState(false);
  const dirty = JSON.stringify(fields) !== JSON.stringify(initial);
  const disabled = reloadRequired || !enabled || listing?.status === "DISABLED";
  const edition = editions.find((row) => row.id === fields.versionId);
  const set = <K extends keyof ListingFields>(
    key: K,
    value: ListingFields[K],
  ) => {
    setFields((old) => ({ ...old, [key]: value }));
    setAccepted(false);
  };
  async function send(action: "SAVE" | "SUBMIT" | "WITHDRAW" | "REVISE") {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setMessage("");
    let safeToRetry = false;
    try {
      const normalized = {
        ...fields,
        tags: fields.tags.map((tag) => tag.trim()).filter(Boolean),
      };
      const url = action === "REVISE"
        ? `/api/submissions/${edition!.sourceSubmissionId}/revised-edition`
        : listing
        ? `/api/marketplace/listings/${listing.id}`
        : "/api/marketplace/listings";
      const body = action === "REVISE"
        ? {}
        : action === "SAVE"
        ? listing
          ? {
            action: "EDIT",
            data: { ...normalized, expectedRevision: listing.revision },
          }
          : { ...normalized, slug }
        : action === "WITHDRAW"
        ? { action, expectedRevision: listing!.revision }
        : {
          action,
          data: {
            expectedRevision: listing!.revision,
            policyId: policy!.id,
            policyDigest: policy!.textDigest,
            accepted,
          },
        };
      const response = await fetch(url, {
        method: listing && action !== "REVISE" ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      safeToRetry = [400, 401, 403, 404, 409, 413, 429].includes(
        response.status,
      );
      const result = await response.json();
      if (!response.ok) {
        throw new Error(result.error ?? "The listing could not be saved.");
      }
      if (action === "REVISE") {
        router.push(
          `/create?submissionId=${encodeURIComponent(result.submission.id)}`,
        );
      } else if (!listing) {
        router.push(
          `/dashboard/listings/${encodeURIComponent(result.listing.id)}`,
        );
      } else {
        setMessage("Saved. Reloading the current listing…");
        router.refresh();
      }
    } catch (error) {
      const detail = error instanceof Error
        ? error.message
        : "The response was lost.";
      setMessage(
        safeToRetry
          ? detail
          : `${detail} Reload and check the saved state before retrying.`,
      );
    } finally {
      lock.current = !safeToRetry;
      setReloadRequired(!safeToRetry);
      setBusy(false);
    }
  }
  return (
    <div className="grid gap-8 lg:grid-cols-[2fr_1fr]">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void send("SAVE");
        }}
        className="card p-6"
      >
        <fieldset disabled={busy || disabled} className="space-y-5">
          <legend className="mb-5 font-serif text-2xl">Bookshop details</legend>
          <label className="block text-sm">
            Edition<select
              className="input mt-2"
              value={fields.versionId}
              onChange={(event) => {
                setFields((old) => ({
                  ...old,
                  versionId: event.target.value,
                  coverMediaId: null,
                  previewMediaId: null,
                }));
                setAccepted(false);
              }}
            >
              {editions.map((row) => (
                <option key={row.id} value={row.id}>
                  Edition {row.edition} — {row.titleSnapshot ?? "Untitled"}
                </option>
              ))}
            </select>
          </label>
          {!listing && (
            <label className="block text-sm">
              Shop address<input
                className="input mt-2"
                value={slug}
                onChange={(event) => setSlug(event.target.value)}
                pattern="[a-z0-9]+(-[a-z0-9]+)*"
                maxLength={160}
                required
                placeholder="your-book-title"
              />
              <span className="text-xs text-text-muted">
                Lowercase letters, numbers, and hyphens. This address cannot be
                changed.
              </span>
            </label>
          )}
          <label className="block text-sm">
            Public title<input
              className="input mt-2"
              value={fields.title}
              onChange={(event) => set("title", event.target.value)}
              maxLength={200}
              required
            />
          </label>
          <label className="block text-sm">
            Description<textarea
              className="input mt-2 min-h-36"
              value={fields.description}
              onChange={(event) => set("description", event.target.value)}
              maxLength={5000}
            />
          </label>
          <label className="block text-sm">
            Category<select
              className="input mt-2"
              value={fields.categoryId ?? ""}
              onChange={(event) =>
                set("categoryId", event.target.value || null)}
            >
              <option value="">Choose a category</option>
              {categories.map((row) => (
                <option key={row.id} value={row.id}>{row.name}</option>
              ))}
            </select>
          </label>
          <label className="block text-sm">
            Tags, separated by commas<input
              className="input mt-2"
              value={fields.tags.join(",")}
              onChange={(event) => set("tags", event.target.value.split(","))}
            />
            <span className="text-xs text-text-muted">
              Up to 10 tags, 40 characters each.
            </span>
          </label>
          <div className="flex flex-wrap gap-6">
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={fields.physicalEnabled}
                onChange={(event) =>
                  set("physicalEnabled", event.target.checked)}
              />Printed book
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={fields.digitalEnabled}
                onChange={(event) =>
                  set("digitalEnabled", event.target.checked)}
              />Personal PDF
            </label>
          </div>
          {(["COVER", "PREVIEW"] as const).map((kind) => {
            const key = kind === "COVER" ? "coverMediaId" : "previewMediaId";
            return (
              <div key={kind} className="text-sm">
                <label className="block">
                  {kind === "COVER"
                    ? "Public cover"
                    : "Limited preview (optional)"}
                  <select
                    className="input mt-2"
                    value={fields[key] ?? ""}
                    onChange={(event) => set(key, event.target.value || null)}
                  >
                    <option value="">Choose a prepared image</option>
                    {edition?.publicMedia.filter((media) => media.kind === kind)
                      .map((media, index) => (
                        <option key={media.id} value={media.id}>
                          {kind.toLowerCase()} {index + 1} ·{" "}
                          {media.id.slice(-6)}
                        </option>
                      ))}
                  </select>
                </label>
                {fields[key] && (
                  <Link
                    className="mt-2 inline-block text-primary-hover underline"
                    href={`/api/marketplace/media/${fields[key]}`}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Inspect selected image
                  </Link>
                )}
              </div>
            );
          })}
          <p className="text-xs text-text-muted">
            Public images must be prepared by an administrator. Prices are
            administrator-controlled and are separate from Studio self-print
            prices.
          </p>
          <button type="submit" className="btn btn-primary">
            {busy
              ? "Saving…"
              : listing
              ? "Save as a new draft revision"
              : "Create private listing"}
          </button>
        </fieldset>
      </form>
      <aside className="space-y-6">
        <section className="card p-6">
          <p className="section-label mb-3">Publication status</p>
          <h2 className="text-xl font-semibold">
            {listing?.status.replaceAll("_", " ") ?? "Private draft"}
          </h2>
          <p className="mt-3 text-sm leading-relaxed text-text-muted">
            Technical approval never lists a book. Saving changes removes it
            from the shop until you accept the rights policy and an
            administrator reviews the exact edition again.
          </p>
          {!enabled && (
            <p className="mt-4 text-sm">
              Listing changes are currently disabled. Existing listings can
              still be withdrawn.
            </p>
          )}
          {listing && (
            <button
              disabled={busy || reloadRequired ||
                listing.status === "DISABLED" || listing.status === "WITHDRAWN"}
              className="btn btn-outline mt-4"
              onClick={() => void send("WITHDRAW")}
            >
              Withdraw from the shop
            </button>
          )}
        </section>
        <section className="card p-6">
          <h2 className="font-serif text-2xl">Rights and permission</h2>
          {policy
            ? (
              <>
                <p className="my-3 text-xs text-text-muted">
                  Policy {policy.version}
                </p>
                <div className="max-h-72 overflow-y-auto whitespace-pre-wrap border-y border-border py-4 text-sm">
                  {policy.text}
                </div>
                <label className="my-5 flex items-start gap-3 text-sm">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={accepted}
                    disabled={busy || disabled || dirty ||
                      listing?.status !== "DRAFT"}
                    onChange={(event) => setAccepted(event.target.checked)}
                  />I have read and accept this policy for this exact edition
                  and saved listing.
                </label>
                <button
                  disabled={busy || disabled || dirty || !accepted ||
                    listing?.status !== "DRAFT"}
                  onClick={() => void send("SUBMIT")}
                  className="btn btn-secondary"
                >
                  Request commercial review
                </button>
                {dirty && (
                  <p className="mt-3 text-xs">
                    Save your changes before accepting the policy.
                  </p>
                )}
              </>
            )
            : (
              <p className="mt-4 text-sm text-text-muted">
                The rights policy has not been approved yet. Review requests are
                unavailable.
              </p>
            )}
        </section>
        {listing && (
          <button
            className="btn btn-outline"
            disabled={busy || disabled || !edition}
            onClick={() => void send("REVISE")}
          >
            Create a revised-edition draft
          </button>
        )}
        <p role="status" aria-live="polite" className="text-sm">{message}</p>
        <button
          className="text-sm text-primary-hover underline"
          disabled={busy}
          onClick={() => window.location.reload()}
        >
          Reload current state
        </button>
      </aside>
    </div>
  );
}
