"use client";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type {
  MarketplaceCalculation,
  PricingInput,
} from "@/lib/marketplace/pricing/engine";
import {
  presetLines,
  type ReviewedPricingFormat,
  SIMULATION_PRESETS,
} from "@/lib/marketplace/pricing/simulation";
import type {
  SimulationRequest,
  SimulationResponse,
} from "@/lib/marketplace/pricing/simulation-worker";

export type PricingWorkbenchProfile = {
  id: string;
  revision: number;
  name: string;
  draft: unknown;
};
/** Current scoped decision for one sales format of the selected profile. The
 * server rechecks every generation; this only lets an operator act on facts
 * they can actually see. */
export type PricingWorkbenchScopedState = {
  format: "DIGITAL" | "PHYSICAL";
  generation: number;
  action: "ACTIVATE" | "DEACTIVATE";
  versionId: string;
};
export type PricingWorkbenchVersion = {
  id: string;
  number: number;
  name: string;
  kind: string;
  configuration: unknown;
  code: string | null;
  startsAt: string | null;
  endsAt: string | null;
};
export type SavedPricingScenario = {
  id: string;
  name: string;
  input: unknown;
  configuration: unknown;
};
const money = (value: number | null) =>
  value === null
    ? "N/A"
    : new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" })
      .format(value / 100);
const percent = (value: number | null) =>
  value === null ? "N/A" : `${(value / 100).toFixed(2)}%`;
const text = (value: unknown) => JSON.stringify(value, null, 2);
function emptyDraft() {
  // Only the two amounts supplied in the brief are suggestions. Everything else
  // is explicitly missing, so this scaffold cannot be published or activated.
  return {
    kind: "STANDARD",
    code: null,
    startsAt: null,
    endsAt: null,
    configuration: {
      version: 1,
      currency: "GBP",
      maxPhysicalCopies: null,
      minimumChargePence: null,
      physical: {
        basePence: null,
        tiersEnabled: null,
        tiers: [],
        tax: { treatment: null, rateBps: null },
        commission: { kind: null },
        productionPence: 25,
        setupPence: null,
        weightGrams: null,
      },
      digital: {
        basePence: 199,
        promotionBps: null,
        tax: { treatment: null, rateBps: null },
        commission: { kind: null },
      },
      overrides: [],
      basketDiscount: { enabled: null, tiers: [] },
      shipping: {
        packagingGrams: null,
        packagingCostPence: null,
        tax: { kind: null },
        services: [],
      },
      processing: { fixedPence: null, rateBps: null },
      variable: {
        perOrderPence: null,
        perTitlePence: null,
        perCopyPence: null,
        perDigitalLicensePence: null,
      },
      profitability: {
        warning: { contributionPence: null, marginBps: null },
        hard: { contributionPence: null, marginBps: null },
      },
    },
  };
}

export function MarketplacePricingWorkbench(
  { profile, versions, scenarios, evaluatedAt, scopedStates, scopedAvailable }:
    {
      profile: PricingWorkbenchProfile | null;
      versions: PricingWorkbenchVersion[];
      scenarios: SavedPricingScenario[];
      evaluatedAt: string;
      scopedStates: PricingWorkbenchScopedState[];
      scopedAvailable: boolean;
    },
) {
  const router = useRouter();
  const requestLock = useRef(false);
  const worker = useRef<Worker | null>(null);
  const [draftText, setDraftText] = useState(() =>
    text(profile?.draft ?? emptyDraft())
  );
  const [name, setName] = useState(profile?.name ?? "");
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(false);
  const [message, setMessage] = useState("");
  const [versionId, setVersionId] = useState(versions[0]?.id ?? "");
  const [postcodes, setPostcodes] = useState("");
  const [reviewedFormats, setReviewedFormats] = useState<
    ReviewedPricingFormat[]
  >([]);
  const [presetFormat, setPresetFormat] = useState<ReviewedPricingFormat>(
    "PHYSICAL",
  );
  const [warnings, setWarnings] = useState(false);
  const [manual, setManual] = useState(false);
  const [overrideReason, setOverrideReason] = useState("");
  const [inputText, setInputText] = useState(() =>
    text({
      buyerId: "simulation-buyer",
      profileVersionId: "draft-simulation",
      evaluatedAt,
      destination: {
        billingCountry: "GB",
        shippingCountry: "GB",
        postcode: "",
      },
      lines: presetLines("one-copy"),
    })
  );
  const [scenarioName, setScenarioName] = useState("");
  const [simulation, setSimulation] = useState<SimulationResponse | null>(null);
  const [simulating, setSimulating] = useState(false);
  const saved = Boolean(
    profile && draftText === text(profile.draft) && name === profile.name,
  );
  const disabled = busy || reload;
  const scoped = (format: PricingWorkbenchScopedState["format"]) =>
    scopedStates.find((state) => state.format === format);
  const activeFormats = (["DIGITAL", "PHYSICAL"] as const).filter(
    (format) => scoped(format)?.action === "ACTIVATE",
  );
  const expectedGenerations = (
    formats: readonly PricingWorkbenchScopedState["format"][],
  ) =>
    Object.fromEntries(
      formats.map((format) => [format, scoped(format)?.generation ?? 0]),
    );
  const alreadyActive = reviewedFormats.length > 0 && reviewedFormats.every(
    (format) =>
      scoped(format)?.action === "ACTIVATE" &&
      scoped(format)?.versionId === versionId,
  );
  useEffect(() => () => worker.current?.terminate(), []);
  function invalidate() {
    setConfirmed(false);
    worker.current?.terminate();
    worker.current = null;
    setSimulating(false);
    setSimulation(null);
  }
  function simulate(mode: SimulationRequest["mode"]) {
    worker.current?.terminate();
    setSimulation(null);
    try {
      const draft = JSON.parse(draftText);
      const input = JSON.parse(inputText) as PricingInput;
      const next = new Worker(
        new URL(
          "../../lib/marketplace/pricing/simulation-worker.ts",
          import.meta.url,
        ),
      );
      worker.current = next;
      setSimulating(true);
      next.onmessage = (event: MessageEvent<SimulationResponse>) => {
        if (worker.current !== next) return;
        setSimulation(event.data);
        setSimulating(false);
        next.terminate();
        worker.current = null;
      };
      next.onerror = () => {
        if (worker.current === next) {
          setSimulation({
            error:
              "The simulation worker could not finish. Your draft is unchanged.",
          });
          setSimulating(false);
          worker.current = null;
        }
        next.terminate();
      };
      next.postMessage(
        {
          mode,
          configuration: draft.configuration,
          input,
          ...(mode === "PRESETS" ? { format: presetFormat } : {}),
        } satisfies SimulationRequest,
      );
    } catch (error) {
      worker.current?.terminate();
      worker.current = null;
      setSimulating(false);
      setSimulation({
        error: error instanceof Error
          ? error.message
          : "Invalid simulation input",
      });
    }
  }
  async function mutate(
    action: "DRAFT" | "PUBLISH" | "ACTIVATE" | "DEACTIVATE" | "SCENARIO",
  ) {
    if (requestLock.current || !confirmed) return;
    requestLock.current = true;
    setBusy(true);
    setMessage("");
    let safeToRetry = true;
    try {
      if (!reason.trim()) {
        throw new Error("Supply an audit explanation or approval reference.");
      }
      if (action !== "DRAFT" && !saved) {
        throw new Error(
          "Save and reload the current draft before this action.",
        );
      }
      const data = action === "DRAFT"
        ? {
          profileId: profile?.id ?? null,
          expectedRevision: profile?.revision ?? null,
          name,
          draft: JSON.parse(draftText),
          reason,
        }
        : action === "PUBLISH"
        ? {
          expectedRevision: profile!.revision,
          approved: true,
          evidenceReference: reason,
        }
        : action === "DEACTIVATE"
        ? {
          formats: activeFormats,
          expectedGenerations: expectedGenerations(activeFormats),
          reason,
        }
        : action === "SCENARIO"
        ? {
          expectedRevision: profile!.revision,
          name: scenarioName,
          input: JSON.parse(inputText),
        }
        : {
          expectedRevision: profile!.revision,
          versionId,
          reason,
          formats: [...reviewedFormats].sort(),
          expectedGenerations: expectedGenerations(reviewedFormats),
          destinations: reviewedFormats.includes("PHYSICAL")
            ? postcodes.split("\n").map((p) => p.trim()).filter(Boolean).map(
              (postcode) => ({
                billingCountry: "GB",
                shippingCountry: "GB",
                postcode,
              }),
            )
            : [],
          acknowledgeWarnings: warnings,
          acknowledgeManualQuotes: manual,
          hardLimitOverrideReason: overrideReason.trim() || null,
        };
      safeToRetry = false;
      const controller = new AbortController();
      const deadline = setTimeout(() => controller.abort(), 30_000);
      let result: { error?: string; profile?: { id?: string } };
      try {
        const response = await fetch("/api/admin/marketplace/pricing", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            action === "DRAFT"
              ? { action, data }
              : { action, profileId: profile!.id, data },
          ),
          signal: controller.signal,
        });
        safeToRetry = [400, 401, 403, 404, 409, 413, 429].includes(
          response.status,
        );
        result = await response.json();
        if (!response.ok) {
          throw new Error(result.error ?? "Pricing operation failed");
        }
      } catch (error) {
        // Abort covers both headers and body; neither outcome proves rollback.
        if (controller.signal.aborted) {
          throw new Error("Pricing response timed out.");
        }
        throw error;
      } finally {
        clearTimeout(deadline);
      }
      setMessage(
        "Saved. Reloading the retained state; no marketplace release gate was changed.",
      );
      setConfirmed(false);
      if (!profile && result.profile?.id) {
        router.replace(
          `/admin/marketplace/pricing?profile=${
            encodeURIComponent(result.profile.id)
          }`,
        );
      } else router.refresh();
    } catch (error) {
      setMessage(
        `${error instanceof Error ? error.message : "Response lost."}${
          safeToRetry ? "" : " Reload and reconcile before retrying."
        }`,
      );
    } finally {
      requestLock.current = !safeToRetry;
      setReload(!safeToRetry);
      setBusy(false);
    }
  }
  return (
    <div className="grid min-w-0 gap-10 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <section
        className="min-w-0 space-y-6"
        aria-labelledby="profile-editor-title"
      >
        <div>
          <p className="section-label mb-2">01 / Configuration</p>
          <h2 id="profile-editor-title" className="font-serif text-3xl">
            {profile ? "Edit the next draft" : "Prepare a pricing profile"}
          </h2>
          <p className="mt-3 text-sm text-text-muted">
            Draft → approved immutable version → explicit activation. Draft
            edits never change accepted prices. The £1.99 PDF and £0.25
            production suggestions are not approved live settings.
          </p>
        </div>
        <fieldset
          disabled={disabled}
          className="space-y-5"
          onChange={() => setConfirmed(false)}
        >
          <label className="block text-sm">
            Profile name<input
              className="input mt-2"
              value={name}
              maxLength={100}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <details className="rounded-lg border border-border p-4 text-sm">
            <summary className="cursor-pointer font-medium">
              Configuration format and units
            </summary>
            <ul className="mt-3 list-disc space-y-2 pl-5">
              <li>
                All amounts are integer GBP pence; 199 means £1.99. Percentages
                use basis points; 100 means 1%.
              </li>
              <li>
                Choose STANDARD, AUTOMATIC, or CODE. Codes use uppercase
                letters, digits, underscores, or hyphens. Schedules use ISO UTC
                timestamps and end exclusively.
              </li>
              <li>
                Physical tiers: min, max (null for open-ended), unitPence.
                Basket tiers: min, max, rateBps. Ranges must cover the supported
                quantities without gaps.
              </li>
              <li>
                Tax: treatment VAT with a positive rateBps, or ZERO_RATED,
                EXEMPT, NOT_REGISTERED with rateBps 0. These are distinct
                approvals, not interchangeable defaults.
              </li>
              <li>
                Commission: kind FIXED with pencePerUnit, or PERCENTAGE with
                rateBps. No commission is earned on an author’s own line.
              </li>
              <li>
                Shipping: tax kind FIXED with a category, or PROPORTIONAL.
                Services need id, label, allowedOutwardPrefixes,
                excludedOutwardPrefixes, and bands of maxWeightGrams,
                pricePence, costPence.
              </li>
              <li>
                Overrides: rootId plus a complete physical and/or digital rule.
                Never mix a title’s base override with unrelated default tiers.
              </li>
              <li>
                Set every required cost, tax, and shipping value explicitly.
                Target null means no limit; a saved zero is an explicit zero.
                This tool does not determine tax or legal obligations.
              </li>
            </ul>
          </details>
          <label className="block text-sm">
            Advanced profile configuration (JSON)<textarea
              className="input mt-2 min-h-96 font-mono text-xs"
              spellCheck={false}
              value={draftText}
              maxLength={131072}
              onChange={(e) => {
                invalidate();
                setDraftText(e.target.value);
              }}
            />
          </label>
          <label className="block text-sm">
            Audit explanation / commercial approval reference<textarea
              className="input mt-2"
              value={reason}
              maxLength={2000}
              onChange={(e) => setReason(e.target.value)}
            />
          </label>
          <div className="rounded-lg border border-border p-4">
            <p className="mb-3 text-sm font-semibold">Immutable versions</p>
            <label className="block text-sm">
              Version to inspect or activate<select
                className="input mt-2"
                value={versionId}
                onChange={(e) => setVersionId(e.target.value)}
              >
                <option value="">Choose a published version</option>
                {versions.map((v) => (
                  <option key={v.id} value={v.id}>
                    v{v.number} · {v.name} · {v.kind}
                    {(["DIGITAL", "PHYSICAL"] as const)
                      .filter((format) =>
                        scoped(format)?.action === "ACTIVATE" &&
                        scoped(format)?.versionId === v.id
                      )
                      .map((format) => ` · ${format} ACTIVE`)
                      .join("")}
                  </option>
                ))}
              </select>
            </label>
            {versions.find((v) => v.id === versionId) && (
              <details className="mt-3 text-xs">
                <summary className="cursor-pointer">
                  Exact retained configuration and schedule
                </summary>
                <pre className="mt-3 max-h-80 overflow-auto whitespace-pre-wrap break-all">{text(versions.find(v => v.id === versionId))}</pre>
              </details>
            )}
            <div className="mt-4 rounded border border-border p-3 text-xs">
              <p className="font-semibold">Current scoped pricing state</p>
              {scopedAvailable
                ? (
                  <ul className="mt-2 space-y-1">
                    {(["DIGITAL", "PHYSICAL"] as const).map((format) => {
                      const state = scoped(format);
                      return (
                        <li key={format}>
                          {format}: {state
                            ? `${
                              state.action === "ACTIVATE"
                                ? "active"
                                : "withdrawn"
                            } · generation ${state.generation}`
                            : "never activated"}
                        </li>
                      );
                    })}
                  </ul>
                )
                : (
                  <p className="mt-2" role="status">
                    Scoped pricing state could not be read. Activation and
                    withdrawal stay unavailable until it reconciles.
                  </p>
                )}
              <p className="mt-2 text-text-muted">
                Only scoped, generation-aware decisions price the catalog and
                buyer quotes. Whole-profile legacy activation grants no sales
                authority.
              </p>
            </div>
            <div
              className="mt-4 space-y-3"
              role="group"
              aria-label="Reviewed activation formats"
            >
              <p className="text-sm font-semibold">
                Choose the formats reviewed for this activation
              </p>
              {(["DIGITAL", "PHYSICAL"] as const).map((format) => (
                <label key={format} className="flex gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={reviewedFormats.includes(format)}
                    onChange={(e) =>
                      setReviewedFormats((current) =>
                        e.target.checked
                          ? [...current, format]
                          : current.filter((value) =>
                            value !== format
                          )
                      )}
                  />
                  {format === "DIGITAL"
                    ? "Digital pricing reviewed"
                    : "Physical pricing and shipping reviewed"}
                </label>
              ))}
              <p className="text-xs text-text-muted">
                Unselected formats remain unreviewed. Pricing activation does
                not grant sales or production authority.
              </p>
            </div>
            <label className="mt-4 block text-sm">
              Activation test postcodes (one per line)<textarea
                className="input mt-2"
                value={postcodes}
                disabled={!reviewedFormats.includes("PHYSICAL")}
                maxLength={1700}
                onChange={(e) => setPostcodes(e.target.value)}
              />
            </label>
            <p className="mt-2 text-xs text-text-muted">
              Physical review must cover every configured service. Digital-only
              review sends no shipping destinations. Selected-format presets and
              rule boundaries are recalculated server-side.
            </p>
            <label className="mt-4 flex gap-2 text-sm">
              <input
                type="checkbox"
                checked={warnings}
                onChange={(e) => setWarnings(e.target.checked)}
              />I acknowledge calculated profitability warnings.
            </label>
            <label className="mt-3 flex gap-2 text-sm">
              <input
                type="checkbox"
                checked={manual}
                onChange={(e) => setManual(e.target.checked)}
              />I acknowledge unsupported scenarios requiring manual quotes.
            </label>
            <label className="mt-4 block text-sm">
              Hard-limit exception explanation (optional)<textarea
                className="input mt-2"
                value={overrideReason}
                maxLength={2000}
                onChange={(e) => setOverrideReason(e.target.value)}
              />
            </label>
            <p className="mt-2 text-xs text-text-muted">
              An exception applies only to activation evidence for the selected
              version. Actual buyer quotes still enforce their hard limits.
            </p>
          </div>
        </fieldset>
        <label className="flex items-start gap-3 text-sm">
          <input
            disabled={disabled}
            type="checkbox"
            checked={confirmed}
            onChange={(e) => setConfirmed(e.target.checked)}
          />I have reviewed these exact inputs and authorize the selected
          recorded action. Publishing confirms commercial approval.
        </label>
        <div className="flex flex-wrap gap-3">
          <button
            className="btn btn-secondary"
            disabled={disabled || !confirmed}
            onClick={() => void mutate("DRAFT")}
          >
            Save draft
          </button>
          <button
            className="btn btn-outline"
            disabled={disabled || !confirmed || !saved}
            onClick={() => void mutate("PUBLISH")}
          >
            Publish immutable version
          </button>
          <button
            className="btn btn-outline"
            disabled={disabled || !confirmed || !saved || !versionId ||
              !reviewedFormats.length || !scopedAvailable || alreadyActive}
            onClick={() => void mutate("ACTIVATE")}
          >
            Activate selected scopes
          </button>
          <button
            className="btn btn-outline"
            disabled={disabled || !confirmed || !saved || !scopedAvailable ||
              !activeFormats.length}
            onClick={() => void mutate("DEACTIVATE")}
          >
            Withdraw active scopes
          </button>
        </div>
        <p role="status" className="break-words text-sm">
          {busy ? "Recording pricing decision…" : message}
        </p>
        {reload && (
          <button
            className="text-sm underline"
            onClick={() => window.location.reload()}
          >
            Reload current state
          </button>
        )}
      </section>
      <section className="min-w-0 space-y-6" aria-labelledby="simulator-title">
        <div>
          <p className="section-label mb-2">02 / Economics laboratory</p>
          <h2 id="simulator-title" className="font-serif text-3xl">
            Test the whole basket
          </h2>
          <p className="mt-3 text-sm text-text-muted">
            Estimated gross contribution, not net profit. The simulator uses the
            same deterministic engine as server pricing. Results are not a
            checkout quote.
          </p>
        </div>
        <label className="block text-sm">
          Preset format<select
            className="input mt-2"
            value={presetFormat}
            onChange={(e) => {
              const format = e.target.value as ReviewedPricingFormat;
              invalidate();
              setPresetFormat(format);
              try {
                const input = JSON.parse(inputText);
                setInputText(
                  text({
                    ...input,
                    lines: presetLines("one-copy", [], format),
                    destination: format === "DIGITAL"
                      ? { billingCountry: input.destination.billingCountry }
                      : {
                        billingCountry: input.destination.billingCountry,
                        shippingCountry: "GB",
                        postcode: "",
                      },
                  }),
                );
              } catch {
                setSimulation({
                  error:
                    "Correct the simulation JSON before choosing a format.",
                });
              }
            }}
          >
            <option value="PHYSICAL">Physical copies</option>
            <option value="DIGITAL">Digital licenses</option>
          </select>
        </label>
        <div className="flex flex-wrap gap-2">
          {SIMULATION_PRESETS.map((p) => (
            <button
              key={p.id}
              className="btn btn-outline btn-sm"
              onClick={() => {
                try {
                  const input = JSON.parse(inputText);
                  invalidate();
                  setInputText(
                    text({
                      ...input,
                      lines: presetLines(p.id, [], presetFormat),
                    }),
                  );
                } catch {
                  setSimulation({
                    error:
                      "Correct the simulation JSON before choosing a preset.",
                  });
                }
              }}
            >
              {presetFormat === "DIGITAL"
                ? `${p.titles} titles · 1 digital license each`
                : p.label}
            </button>
          ))}
        </div>
        <p className="text-xs text-text-muted">
          Preset identities are synthetic. For publication-specific overrides,
          replace rootId, versionId, and authorId in the custom mix. For a
          digital-only basket, keep only billingCountry in destination. Matching
          buyerId and authorId simulates a self-purchase.
        </p>
        <label className="block text-sm">
          Custom title / format mix and destination (JSON)<textarea
            className="input mt-2 min-h-72 font-mono text-xs"
            spellCheck={false}
            value={inputText}
            maxLength={131072}
            onChange={(e) => {
              invalidate();
              setInputText(e.target.value);
            }}
          />
        </label>
        <div className="flex flex-wrap gap-3">
          <button
            className="btn btn-primary"
            onClick={() => simulate("CUSTOM")}
          >
            Calculate custom basket
          </button>
          <button
            className="btn btn-outline"
            onClick={() => simulate("PRESETS")}
          >
            Run all seven presets
          </button>
          <button
            className="btn btn-outline"
            disabled={presetFormat === "DIGITAL"}
            onClick={() => simulate("RANGES")}
          >
            Calculate quantity ranges
          </button>
          <button
            className="btn btn-outline"
            disabled={presetFormat === "DIGITAL"}
            onClick={() => simulate("MAXIMUM")}
          >
            Maximum additional discount
          </button>
        </div>
        {simulating && (
          <div role="status" className="text-sm">
            Calculating exact scenarios…{" "}
            <button className="underline" onClick={invalidate}>
              Cancel calculation
            </button>
          </div>
        )}
        {simulation && <SimulationOutput response={simulation} />}
        <div className="rounded-lg border border-border p-5">
          <h3 className="font-semibold">Saved draft scenarios</h3>
          <label className="mt-3 block text-sm">
            Scenario name<input
              className="input mt-2"
              maxLength={100}
              value={scenarioName}
              onChange={(e) => {
                setConfirmed(false);
                setScenarioName(e.target.value);
              }}
            />
          </label>
          <button
            className="btn btn-outline mt-3"
            disabled={disabled || !confirmed || !saved || !scenarioName.trim()}
            onClick={() => void mutate("SCENARIO")}
          >
            Save exact scenario
          </button>
          <p className="mt-3 text-xs text-text-muted">
            Saving retains the current draft configuration and input together.
            Loading a historical scenario changes this unsaved draft, never an
            active version.
          </p>
          <ul className="mt-3 space-y-2">
            {scenarios.map((s) => (
              <li key={s.id}>
                <button
                  className="text-sm underline"
                  disabled={disabled}
                  onClick={() => {
                    try {
                      const draft = JSON.parse(draftText);
                      invalidate();
                      setDraftText(
                        text({ ...draft, configuration: s.configuration }),
                      );
                      setInputText(text(s.input));
                    } catch {
                      setSimulation({
                        error:
                          "Correct the draft JSON before loading a saved scenario.",
                      });
                    }
                  }}
                >
                  Load {s.name}
                </button>
              </li>
            ))}
          </ul>
        </div>
      </section>
    </div>
  );
}

function Economics({ result: r }: { result: MarketplaceCalculation }) {
  const rows: [string, string][] = [
    ["Distinct publications", String(r.counts.publications)],
    [
      "Physical titles / copies",
      `${r.counts.physicalTitles} / ${r.counts.physicalCopies}`,
    ],
    ["PDF licenses", String(r.counts.digitalLicenses)],
    ["Original item retail", money(r.originalPence)],
    ["Title-tier discounts", money(r.tierDiscountPence)],
    ["Physical basket discount", money(r.basketDiscountPence)],
    ["Digital promotions", money(r.digitalPromotionPence)],
    ["Physical revenue incl. tax", money(r.physicalRevenuePence)],
    ["Digital revenue incl. tax", money(r.digitalRevenuePence)],
    ["Shipping revenue incl. tax", money(r.shipping.grossPence)],
    ["Shipping tax", money(r.shipping.taxPence)],
    ["Total extracted tax", money(r.taxPence)],
    ["Total charge", money(r.chargePence)],
    ["Tax-exclusive revenue", money(r.netRevenuePence)],
    ...Object.entries(r.costs).map((
      [key, value],
    ): [string, string] => [
      `Cost: ${
        key.replace("Pence", "").replace(/([A-Z])/g, " $1").toLowerCase()
      }`,
      money(value),
    ]),
    ["Physical contribution", money(r.physicalContributionPence)],
    ["Digital contribution", money(r.digitalContributionPence)],
    [
      "Contribution per physical copy",
      money(r.contributionPerPhysicalCopyPence),
    ],
  ];
  return (
    <div className="space-y-4">
      <div className="rounded-xl bg-primary p-6 text-white">
        <p className="text-xs uppercase tracking-widest">
          Estimated gross contribution
        </p>
        <p className="mt-2 font-serif text-4xl">{money(r.contributionPence)}</p>
        <p className="mt-2 text-sm">
          Margin {percent(r.marginBps)} · tax-exclusive revenue basis
        </p>
      </div>
      {(r.warnings.length > 0 || r.hardBreaches.length > 0 || !r.chargeValid) &&
        (
          <p role="status" className="rounded border border-border p-4 text-sm">
            Warnings: {r.warnings.join(", ") || "none"}. Hard limits:{" "}
            {r.hardBreaches.join(", ") || "none"}. Provider minimum:{" "}
            {r.chargeValid ? "met" : "not met"}.
          </p>
        )}
      <dl className="divide-y divide-border text-sm">
        {rows.map(([label, value]) => (
          <div key={label} className="flex justify-between gap-4 py-2">
            <dt>{label}</dt>
            <dd className="shrink-0 font-mono">{value}</dd>
          </div>
        ))}
      </dl>
      <details className="text-sm">
        <summary className="cursor-pointer">
          Exact line allocations, tax, and commission evidence
        </summary>
        <pre className="mt-3 max-h-96 overflow-auto whitespace-pre-wrap break-all text-xs">{text(r.lines)}</pre>
      </details>
    </div>
  );
}
function SimulationOutput({ response }: { response: SimulationResponse }) {
  if ("error" in response) {
    return (
      <p role="alert" className="rounded border border-border p-4 text-sm">
        {response.error}
      </p>
    );
  }
  if (response.mode === "CUSTOM") return <Economics result={response.value} />;
  if (response.mode === "MAXIMUM") {
    return (
      <div className="space-y-4">
        <p className="text-sm">
          {response.value
            ? `Maximum additional discount: ${
              (response.value.additionalBps / 100).toFixed(2)
            } percentage points; total physical basket rate ${
              percent(response.value.totalBasketBps)
            }.`
            : "No qualifying additional physical discount was found, or this is a digital-only basket."}
        </p>
        {response.value && <Economics result={response.value.result} />}
      </div>
    );
  }
  if (response.mode === "PRESETS") {
    return (
      <div className="space-y-4">
        {response.value.map((s) => (
          <details key={s.id} className="rounded border border-border p-4">
            <summary className="cursor-pointer text-sm">
              {s.label} ·{" "}
              {s.result ? money(s.result.contributionPence) : s.error?.code}
            </summary>
            <div className="mt-4">
              {s.result
                ? <Economics result={s.result} />
                : <p className="text-sm">{s.error?.message}</p>}
            </div>
          </details>
        ))}
      </div>
    );
  }
  return (
    <div className="space-y-4">
      <p className="text-sm">
        Calculated mixes, not guaranteed margin bands. Every copy count is
        evaluated; unsupported counts are excluded from extrema.
      </p>
      {response.value.map((r) => (
        <details
          key={`${r.min}:${r.mix}`}
          className="rounded border border-border p-4"
        >
          <summary className="cursor-pointer text-sm">
            {r.min}–{r.max} copies · {r.mix.replaceAll("_", " ").toLowerCase()}
          </summary>
          <p className="mt-3 text-sm">
            Contribution{" "}
            {r.contributionRangePence?.map(money).join(" to ") ?? "N/A"}{" "}
            · margin {r.marginRangeBps?.map(percent).join(" to ") ?? "N/A"} ·
            {" "}
            {r.unsupported.length} unsupported counts
          </p>
          <pre className="mt-3 max-h-72 overflow-auto whitespace-pre-wrap break-all text-xs">{text({ points: r.points, unsupported: r.unsupported })}</pre>
        </details>
      ))}
    </div>
  );
}
