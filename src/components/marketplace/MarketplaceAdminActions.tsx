"use client";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";

type Field = {
  name: string;
  label: string;
  multiline?: boolean;
  options?: { value: string; label: string }[];
};
export function MarketplaceAdminForm(
  { title, action, target = {}, fields, defaults = {}, disabled = false }: {
    title: string;
    action:
      | "RIGHTS_POLICY"
      | "CATEGORY"
      | "IMPORT"
      | "QUALIFY"
      | "REVIEW"
      | "SUSPENSION";
    target?: Record<string, string>;
    fields: Field[];
    defaults?: Record<string, string | number | boolean>;
    disabled?: boolean;
  },
) {
  const router = useRouter();
  const lock = useRef(false);
  const confirmedDefaults = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [message, setMessage] = useState("");
  const [reloadRequired, setReloadRequired] = useState(false);
  async function submit(form: HTMLFormElement) {
    if (lock.current || !confirmed) return;
    if (confirmedDefaults.current !== JSON.stringify(defaults)) {
      setConfirmed(false);
      setMessage(
        "The current state changed. Reload and review it before authorizing this action.",
      );
      setReloadRequired(true);
      return;
    }
    lock.current = true;
    setBusy(true);
    setMessage("");
    let safeToRetry = false;
    try {
      const data: Record<string, unknown> = {
        ...defaults,
        ...Object.fromEntries(new FormData(form)),
      };
      if ("suspended" in data) {
        data.suspended = data.suspended === true || data.suspended === "true";
      }
      if ("enabled" in data) {
        data.enabled = data.enabled === true || data.enabled === "true";
      }
      const body = action === "IMPORT"
        ? { action, submissionId: data.submissionId }
        : action === "QUALIFY" || action === "SUSPENSION"
        ? (() => {
          const { versionId, ...rest } = data;
          return { action, versionId, ...target, data: rest };
        })()
        : { action, ...target, data };
      const response = await fetch("/api/admin/marketplace", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      safeToRetry = [400, 401, 403, 404, 409, 413, 429].includes(
        response.status,
      );
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Operation failed");
      const versionId = result.result?.versionId ?? result.versionId;
      setMessage(
        versionId
          ? `Saved edition ${versionId}. Reload before another action.`
          : "Saved. The current state is being refreshed.",
      );
      setConfirmed(false);
      router.refresh();
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Response lost.";
      setMessage(
        safeToRetry
          ? detail
          : `${detail} Reload and reconcile before retrying.`,
      );
    } finally {
      lock.current = !safeToRetry;
      setReloadRequired(!safeToRetry);
      setBusy(false);
    }
  }
  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(event.currentTarget);
      }}
      onChange={() => setConfirmed(false)}
    >
      <h3 className="font-semibold">{title}</h3>
      <fieldset
        disabled={disabled || busy || reloadRequired}
        className="space-y-4"
      >
        {fields.map((field) => (
          <label key={field.name} className="block text-sm">
            {field.label}
            {field.multiline
              ? (
                <textarea
                  name={field.name}
                  className="input mt-2 min-h-28"
                  required
                  maxLength={field.name === "text" ? 30000 : 2000}
                />
              )
              : field.options
              ? (
                <select name={field.name} className="input mt-2">
                  {field.options.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              )
              : (
                <input
                  name={field.name}
                  className="input mt-2"
                  required
                  maxLength={2000}
                />
              )}
          </label>
        ))}
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(event) => {
              event.stopPropagation();
              confirmedDefaults.current = event.target.checked
                ? JSON.stringify(defaults)
                : null;
              setConfirmed(event.target.checked);
            }}
          />I have checked the details and authorize this recorded action.
        </label>
        <button
          className="btn btn-secondary"
          disabled={!confirmed}
          type="submit"
        >
          {busy ? "Saving…" : title}
        </button>
      </fieldset>
      <p role="status" className="text-sm">{message}</p>
      {reloadRequired && (
        <button
          type="button"
          className="text-sm underline"
          onClick={() => window.location.reload()}
        >
          Reload current state
        </button>
      )}
    </form>
  );
}

export function PublicMediaUpload() {
  const router = useRouter();
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [reloadRequired, setReloadRequired] = useState(false);
  async function upload(form: HTMLFormElement) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setMessage("");
    let safeToRetry = true;
    try {
      const data = new FormData(form);
      const file = data.get("file");
      if (
        !(file instanceof File) || !file.size || file.size > 8 * 1024 * 1024
      ) throw new Error("Choose an image smaller than 8 MiB");
      const versionId = String(data.get("versionId"));
      data.delete("versionId");
      safeToRetry = false;
      const response = await fetch(
        `/api/admin/marketplace/editions/${
          encodeURIComponent(versionId)
        }/media`,
        {
          method: "POST",
          body: data,
        },
      );
      safeToRetry = [400, 401, 403, 404, 409, 413, 429].includes(
        response.status,
      );
      const result = await response.json();
      if (!response.ok) {
        throw new Error(result.error ?? "Image preparation failed");
      }
      setMessage(
        `Prepared ${result.media.kind.toLowerCase()} ${result.media.id}. It remains private until selected in an approved listing.`,
      );
      router.refresh();
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Upload failed.";
      setMessage(
        safeToRetry
          ? detail
          : `${detail} Reload and check the edition before retrying.`,
      );
    } finally {
      lock.current = !safeToRetry;
      setReloadRequired(!safeToRetry);
      setBusy(false);
    }
  }
  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        void upload(event.currentTarget);
      }}
    >
      <h3 className="font-semibold">Prepare public image</h3>
      <fieldset disabled={busy || reloadRequired} className="space-y-4">
        <label className="block text-sm">
          Edition ID<input name="versionId" className="input mt-2" required />
        </label>
        <label className="block text-sm">
          Purpose<select name="kind" className="input mt-2">
            <option value="COVER">Front cover</option>
            <option value="PREVIEW">Limited preview</option>
          </select>
        </label>
        <label className="block text-sm">
          Review reference<input
            name="evidenceReference"
            className="input mt-2"
            required
            maxLength={2000}
          />
        </label>
        <label className="block text-sm">
          Deliberately selected public image<input
            type="file"
            name="file"
            accept="image/png,image/jpeg,image/webp"
            className="input mt-2"
            required
          />
        </label>
        <p className="text-xs text-text-muted">
          Never upload a full print sheet, private source artwork, or a complete
          book preview. The selected image will be re-encoded and reviewed
          before publication.
        </p>
        <button className="btn btn-secondary" type="submit">
          {busy ? "Preparing…" : "Prepare private derivative"}
        </button>
      </fieldset>
      <p role="status" className="text-sm">{message}</p>
      {reloadRequired && (
        <button
          type="button"
          className="text-sm underline"
          onClick={() => window.location.reload()}
        >
          Reload current state
        </button>
      )}
    </form>
  );
}
