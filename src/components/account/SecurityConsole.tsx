"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  startAuthentication,
  startRegistration,
} from "@simplewebauthn/browser";

type RegistrationOptions = Parameters<typeof startRegistration>[0];
type AuthenticationOptions = Parameters<typeof startAuthentication>[0];

/**
 * Protected account security console.
 *
 * This is the interface a nonfinancial custodian uses, so nothing here requires
 * the ADMIN role: every capability is read from the server's own overview rather
 * than from the role. Each control performs a real ceremony or a real revocation
 * and reports exactly what the server answered. Nothing here can grant authority,
 * extend an elevation window, or replay a mutation after authentication.
 */

export interface SecurityRequirement {
  capability: string;
  distinctApprovers: number;
  recordedApprovers: number;
  satisfied: boolean;
}

export interface SecurityRecoveryRequest {
  id: string;
  operation: string;
  status: string;
  revision: number;
  requestDigest: string;
  requiresIncidentAuthority: boolean;
  candidateCredentialId: string | null;
  expiresAt: string;
  createdAt: string;
  requirements: SecurityRequirement[];
}

export interface SecurityCredential {
  id: string;
  deviceType: string;
  backedUp: boolean;
  transports: string[];
  rpId: string;
  environment: string;
  status: string;
  enrolledAt: string;
  activatedAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  revokedReason: string | null;
}

export interface SecuritySession {
  id: string;
  authenticatedAt: string;
  expiresAt: string;
  privileged: boolean;
  revokedAt: string | null;
  revokedReason: string | null;
  current: boolean;
}

export interface SecurityOverview {
  configuration: {
    environment: string;
    configured: boolean;
    rpId: string | null;
    origins: string[];
  };
  currentSessionId: string;
  sessionExpiresAt: string;
  elevation: { id: string; issuedAt: string; expiresAt: string } | null;
  principalId: string | null;
  capabilities: string[];
  emailVerified: boolean;
  credentials: SecurityCredential[];
  sessions: SecuritySession[];
  recovery: {
    subjectRequests: SecurityRecoveryRequest[];
    approvable: SecurityRecoveryRequest[];
  };
}

interface Notice {
  tone: "info" | "error";
  text: string;
}

const RECOVERY_OPERATIONS = [
  {
    value: "PRIVILEGED_PASSWORD_RESET",
    label: "Privileged password reset",
    needsCandidate: false,
  },
  {
    value: "FACTOR_REPLACEMENT",
    label: "Lost passkey replacement",
    needsCandidate: true,
  },
  {
    value: "INCIDENT_RECOVERY",
    label: "Incident recovery",
    needsCandidate: true,
  },
] as const;

async function postJson(path: string, body: unknown) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => ({}))) as Record<
    string,
    unknown
  >;
  return { ok: response.ok, status: response.status, data };
}

function text(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

function moment(value: string | null): string {
  if (!value) return "—";
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
}

function ceremonyRefusal(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  if (name === "NotAllowedError" || name === "AbortError") {
    return "The passkey prompt was cancelled. Nothing was changed.";
  }
  return "The passkey ceremony could not be completed. Nothing was changed.";
}

interface LoadedOverview {
  overview: SecurityOverview | null;
  error: string | null;
}

/**
 * Reads the server's own view of this account's authority. Nothing in the console
 * decides what the caller may do; it only renders what the server reports.
 */
async function fetchOverview(): Promise<LoadedOverview> {
  const response = await fetch("/api/account/security", { cache: "no-store" });
  const data = (await response.json().catch(() => null)) as
    | (SecurityOverview & { error?: string })
    | null;
  if (!response.ok || !data) {
    return {
      overview: null,
      error: text(
        data?.error,
        "Your account security details could not be loaded.",
      ),
    };
  }
  return { overview: data, error: null };
}

export default function SecurityConsole() {
  const router = useRouter();
  const [overview, setOverview] = useState<SecurityOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  // Captured when the overview is read, so expiry is decided by a stable value
  // instead of an impure read during render.
  const [loadedAt, setLoadedAt] = useState(0);

  // Entered values survive a refused or cancelled ceremony, so an operator never
  // has to retype evidence or a password because a prompt was dismissed.
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [operation, setOperation] = useState<string>(
    RECOVERY_OPERATIONS[0].value,
  );
  const [candidateId, setCandidateId] = useState("");
  const [executionPasswords, setExecutionPasswords] = useState<
    Record<string, string>
  >({});
  const [evidence, setEvidence] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    try {
      const result = await fetchOverview();
      setOverview(result.overview);
      if (result.error) setNotice({ tone: "error", text: result.error });
    } catch {
      setNotice({
        tone: "error",
        text: "We could not reach the server. Please try again.",
      });
    }
    setLoadedAt(Date.now());
  }, []);

  useEffect(() => {
    let active = true;
    fetchOverview()
      .then((result) => {
        if (!active) return;
        setOverview(result.overview);
        if (result.error) setNotice({ tone: "error", text: result.error });
      })
      .catch(() => {
        if (!active) return;
        setNotice({
          tone: "error",
          text: "We could not reach the server. Please try again.",
        });
      })
      .finally(() => {
        if (!active) return;
        setLoadedAt(Date.now());
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const run = useCallback(
    async (key: string, work: () => Promise<void>) => {
      if (busy) return;
      setBusy(key);
      setNotice(null);
      try {
        await work();
      } catch (error) {
        setNotice({ tone: "error", text: ceremonyRefusal(error) });
      } finally {
        setBusy(null);
      }
    },
    [busy],
  );

  const finish = useCallback(
    async (
      result: { ok: boolean; data: Record<string, unknown> },
      success: string,
    ) => {
      if (result.data.reauthenticationRequired === true) {
        router.replace("/login");
        return;
      }
      setNotice(
        result.ok
          ? { tone: "info", text: success }
          : {
            tone: "error",
            text: text(result.data.error, "That request was refused."),
          },
      );
      if (result.ok) await load();
    },
    [load, router],
  );

  const supported = typeof window !== "undefined" &&
    typeof window.PublicKeyCredential !== "undefined";
  const configured = overview?.configuration.configured === true;

  async function enrolPasskey() {
    await run("enrol", async () => {
      const options = await postJson("/api/account/security/factors", {
        action: "REGISTER_OPTIONS",
      });
      if (!options.ok || !options.data.options) {
        await finish(options, "");
        return;
      }
      const attestation = await startRegistration(
        options.data.options as RegistrationOptions,
      );
      const verified = await postJson("/api/account/security/factors", {
        action: "REGISTER_VERIFY",
        response: attestation,
      });
      await finish(
        verified,
        "Passkey added. It is pending and holds no authority until a governed activation approves it.",
      );
    });
  }

  async function revokeCredential(credentialRecordId: string) {
    await run(`revoke-credential:${credentialRecordId}`, async () => {
      await finish(
        await postJson("/api/account/security/factors", {
          action: "REVOKE",
          credentialRecordId,
        }),
        "That passkey was revoked. Any window it opened has ended.",
      );
    });
  }

  async function revokeSession(sessionId: string) {
    await run(`revoke-session:${sessionId}`, async () => {
      await finish(
        await postJson("/api/account/security/sessions", {
          action: "REVOKE_ONE",
          sessionId,
        }),
        "That session was revoked.",
      );
    });
  }

  async function revokeEverySession() {
    await run("revoke-all", async () => {
      await finish(
        await postJson("/api/account/security/sessions", {
          action: "REVOKE_ALL",
        }),
        "Every session was revoked.",
      );
    });
  }

  async function endElevation() {
    await run("end-elevation", async () => {
      await finish(
        await postJson("/api/account/security/elevation", { action: "REVOKE" }),
        "Your privileged window has ended. The next privileged action needs a new confirmation.",
      );
    });
  }

  async function changePassword() {
    await run("change-password", async () => {
      const options = await postJson("/api/account/security/password", {
        action: "OPTIONS",
      });
      if (!options.ok || !options.data.options) {
        await finish(options, "");
        return;
      }
      const assertion = await startAuthentication(
        options.data.options as AuthenticationOptions,
      );
      const changed = await postJson("/api/account/security/password", {
        action: "CHANGE",
        currentPassword,
        newPassword,
        response: assertion,
      });
      await finish(changed, "Your password was changed.");
    });
  }

  async function requestRecovery() {
    await run("request-recovery", async () => {
      const selected = RECOVERY_OPERATIONS.find((entry) =>
        entry.value === operation
      );
      const body: Record<string, unknown> = { action: "REQUEST", operation };
      if (selected?.needsCandidate) {
        body.candidateCredentialRecordId = candidateId;
      }
      await finish(
        await postJson("/api/account/security/recovery", body),
        "Recovery requested. Prove control of this request, then two independent approvers must authorise it.",
      );
    });
  }

  async function proveRequest(requestId: string) {
    await run(`prove:${requestId}`, async () => {
      const options = await postJson("/api/account/security/recovery", {
        action: "SUBJECT_PROOF_OPTIONS",
        requestId,
      });
      if (!options.ok || !options.data.options) {
        await finish(options, "");
        return;
      }
      const assertion = await startAuthentication(
        options.data.options as AuthenticationOptions,
      );
      await finish(
        await postJson("/api/account/security/recovery", {
          action: "SUBJECT_PROOF",
          requestId,
          response: assertion,
        }),
        "Control of this request was proved. Approvals are still required.",
      );
    });
  }

  async function approve(requestId: string, capability: string) {
    await run(`approve:${requestId}:${capability}`, async () => {
      const options = await postJson("/api/account/security/recovery", {
        action: "APPROVAL_OPTIONS",
        requestId,
        capability,
      });
      if (!options.ok || !options.data.options) {
        await finish(options, "");
        return;
      }
      const assertion = await startAuthentication(
        options.data.options as AuthenticationOptions,
      );
      await finish(
        await postJson("/api/account/security/recovery", {
          action: "APPROVE",
          requestId,
          capability,
          evidenceReference: evidence[`${requestId}:${capability}`] ?? "",
          response: assertion,
        }),
        "Your approval was recorded.",
      );
    });
  }

  async function execute(requestId: string, needsPassword: boolean) {
    await run(`execute:${requestId}`, async () => {
      const body: Record<string, unknown> = { action: "EXECUTE", requestId };
      const supplied = executionPasswords[requestId];
      if (needsPassword) body.newPassword = supplied ?? "";
      await finish(
        await postJson("/api/account/security/recovery", body),
        "Recovery executed. Sign in again with your new credentials.",
      );
    });
  }

  async function close(requestId: string, status: "CANCELLED" | "REJECTED") {
    await run(`close:${requestId}:${status}`, async () => {
      await finish(
        await postJson("/api/account/security/recovery", {
          action: "CLOSE",
          requestId,
          status,
        }),
        status === "CANCELLED"
          ? "Your request was cancelled."
          : "That request was rejected.",
      );
    });
  }

  if (loading) {
    return (
      <p role="status" className="text-sm text-gray-700">
        Loading your account security details…
      </p>
    );
  }
  if (!overview) {
    return notice
      ? (
        <p role="alert" className="text-sm text-red-700">
          {notice.text}
        </p>
      )
      : null;
  }

  const pendingCredentials = overview.credentials.filter(
    (credential) =>
      credential.status === "PENDING" && credential.revokedAt === null,
  );
  const selectedOperation = RECOVERY_OPERATIONS.find((entry) =>
    entry.value === operation
  );
  const heldCapabilities = new Set(overview.capabilities);

  return (
    <div className="space-y-8">
      {notice && (
        <p
          role={notice.tone === "error" ? "alert" : "status"}
          className={`text-sm ${
            notice.tone === "error" ? "text-red-700" : "text-gray-700"
          }`}
        >
          {notice.text}
        </p>
      )}

      <section
        aria-labelledby="authority-heading"
        className="rounded-lg border p-6"
      >
        <h2 id="authority-heading" className="mb-2 text-lg font-medium">
          Authority
        </h2>
        {!configured && (
          <p role="alert" className="mb-3 text-sm text-red-700">
            This environment has not declared its authentication configuration,
            so passkey enrollment, elevation and recovery are disabled. Nothing
            here can be completed until an operator supplies it.
          </p>
        )}
        <dl className="space-y-1 text-sm text-gray-700">
          <div>
            <dt className="font-medium">Environment</dt>
            <dd>{overview.configuration.environment}</dd>
          </div>
          <div>
            <dt className="font-medium">Relying party</dt>
            <dd className="break-words">
              {overview.configuration.rpId ?? "Not configured"}
            </dd>
          </div>
          <div>
            <dt className="font-medium">Allowed origins</dt>
            <dd className="break-words">
              {overview.configuration.origins.length > 0
                ? overview.configuration.origins.join(", ")
                : "Not configured"}
            </dd>
          </div>
          <div>
            <dt className="font-medium">Governed identity</dt>
            <dd className="break-words">
              {overview.principalId ??
                "This account is not bound to a governed human identity."}
            </dd>
          </div>
          <div>
            <dt className="font-medium">Granted capabilities</dt>
            <dd className="break-words">
              {overview.capabilities.length > 0
                ? overview.capabilities.join(", ")
                : "None. This account holds no privileged capability, so every privileged action stays refused."}
            </dd>
          </div>
        </dl>
      </section>

      <section
        aria-labelledby="passkeys-heading"
        className="rounded-lg border p-6"
      >
        <h2 id="passkeys-heading" className="mb-2 text-lg font-medium">
          Passkeys
        </h2>
        <p className="mb-4 text-sm text-gray-700">
          A passkey you add here is pending and powerless. It becomes usable
          only after a governed activation or a dual-control factor replacement
          approves that exact key.
        </p>
        {!supported && (
          <p role="alert" className="mb-3 text-sm text-red-700">
            This browser cannot use a passkey, so enrollment stays unavailable
            here.
          </p>
        )}
        <button
          type="button"
          onClick={enrolPasskey}
          disabled={!configured || !supported || busy !== null}
          className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
        >
          {busy === "enrol" ? "Waiting for your passkey…" : "Add a passkey"}
        </button>
        {overview.credentials.length === 0
          ? (
            <p className="mt-4 text-sm text-gray-700">
              No passkeys are enrolled on this account.
            </p>
          )
          : (
            <ul className="mt-4 space-y-4">
              {overview.credentials.map((credential) => (
                <li key={credential.id} className="rounded border p-3">
                  <p className="text-sm font-medium">
                    {credential.status}
                    {credential.revokedAt ? " — revoked" : ""}
                  </p>
                  <p className="text-sm text-gray-700">
                    {credential.deviceType}
                    {credential.backedUp ? ", synced" : ", device-bound"}
                    {credential.transports.length > 0
                      ? `, ${credential.transports.join(", ")}`
                      : ""}
                  </p>
                  <p className="text-sm text-gray-700">
                    Relying party {credential.rpId} in {credential.environment}
                  </p>
                  <p className="text-sm text-gray-700">
                    Added {moment(credential.enrolledAt)}
                  </p>
                  {credential.activatedAt && (
                    <p className="text-sm text-gray-700">
                      Activated {moment(credential.activatedAt)}
                    </p>
                  )}
                  <p className="text-sm text-gray-700">
                    Last used {moment(credential.lastUsedAt)}
                  </p>
                  {credential.revokedAt && (
                    <p className="text-sm text-gray-700">
                      Revoked {moment(credential.revokedAt)}
                      {credential.revokedReason
                        ? ` (${credential.revokedReason})`
                        : ""}
                    </p>
                  )}
                  {credential.revokedAt === null && (
                    <button
                      type="button"
                      onClick={() => revokeCredential(credential.id)}
                      disabled={busy !== null}
                      className="mt-2 rounded-md border border-red-300 px-3 py-1 text-sm font-medium text-red-800 hover:bg-red-50 disabled:opacity-60"
                    >
                      {busy === `revoke-credential:${credential.id}`
                        ? "Revoking…"
                        : "Revoke this passkey"}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
      </section>

      <section
        aria-labelledby="sessions-heading"
        className="rounded-lg border p-6"
      >
        <h2 id="sessions-heading" className="mb-2 text-lg font-medium">
          Signed-in sessions
        </h2>
        <p className="mb-4 text-sm text-gray-700">
          Revoking a session ends its authority at once and cannot restore it.
          Revoking every session also ends this one, so you will be asked to
          sign in again.
        </p>
        <ul className="space-y-4">
          {overview.sessions.map((session) => (
            <li key={session.id} className="rounded border p-3">
              <p className="text-sm font-medium">
                {session.current ? "This session" : "Another session"}
                {session.privileged ? " — privileged" : ""}
                {session.revokedAt ? " — revoked" : ""}
              </p>
              <p className="text-sm text-gray-700">
                Signed in {moment(session.authenticatedAt)}
              </p>
              <p className="text-sm text-gray-700">
                Expires {moment(session.expiresAt)}
              </p>
              {session.revokedAt && (
                <p className="text-sm text-gray-700">
                  Revoked {moment(session.revokedAt)}
                  {session.revokedReason ? ` (${session.revokedReason})` : ""}
                </p>
              )}
              {session.revokedAt === null && (
                <button
                  type="button"
                  onClick={() => revokeSession(session.id)}
                  disabled={busy !== null}
                  className="mt-2 rounded-md border border-red-300 px-3 py-1 text-sm font-medium text-red-800 hover:bg-red-50 disabled:opacity-60"
                >
                  {busy === `revoke-session:${session.id}`
                    ? "Revoking…"
                    : "Revoke this session"}
                </button>
              )}
            </li>
          ))}
        </ul>
        <button
          type="button"
          onClick={revokeEverySession}
          disabled={busy !== null}
          className="mt-4 rounded-md border border-red-300 px-4 py-2 text-sm font-medium text-red-800 hover:bg-red-50 disabled:opacity-60"
        >
          {busy === "revoke-all" ? "Revoking…" : "Revoke every session"}
        </button>
      </section>

      <section
        aria-labelledby="elevation-heading"
        className="rounded-lg border p-6"
      >
        <h2 id="elevation-heading" className="mb-2 text-lg font-medium">
          Privileged window
        </h2>
        {overview.elevation
          ? (
            <>
              <p className="text-sm text-gray-700">
                Opened {moment(overview.elevation.issuedAt)} and ends{" "}
                {moment(overview.elevation.expiresAt)}. Activity never extends
                it.
              </p>
              <button
                type="button"
                onClick={endElevation}
                disabled={busy !== null}
                className="mt-3 rounded-md border border-red-300 px-4 py-2 text-sm font-medium text-red-800 hover:bg-red-50 disabled:opacity-60"
              >
                {busy === "end-elevation" ? "Ending…" : "End this window now"}
              </button>
            </>
          )
          : (
            <p className="text-sm text-gray-700">
              No privileged window is open. Confirm with a passkey where a
              privileged action needs it.
            </p>
          )}
      </section>

      <section
        aria-labelledby="password-heading"
        className="rounded-lg border p-6"
      >
        <h2 id="password-heading" className="mb-2 text-lg font-medium">
          Change your password
        </h2>
        <p className="mb-4 text-sm text-gray-700">
          This is not recovery: it needs your current password and a fresh
          passkey confirmation, and it ends every signed-in session afterwards.
        </p>
        <form
          className="space-y-4"
          aria-label="Change your password"
          onSubmit={(event) => {
            event.preventDefault();
            void changePassword();
          }}
        >
          <div>
            <label
              className="block text-sm font-medium"
              htmlFor="current-password"
            >
              Current password
            </label>
            <input
              id="current-password"
              className="mt-1 w-full rounded-md border px-3 py-2 text-sm"
              type="password"
              autoComplete="current-password"
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
            />
          </div>
          <div>
            <label className="block text-sm font-medium" htmlFor="new-password">
              New password (at least 12 characters)
            </label>
            <input
              id="new-password"
              className="mt-1 w-full rounded-md border px-3 py-2 text-sm"
              type="password"
              autoComplete="new-password"
              value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)}
            />
          </div>
          <button
            type="submit"
            disabled={!configured || !supported || busy !== null}
            className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
          >
            {busy === "change-password"
              ? "Waiting for your passkey…"
              : "Confirm and change password"}
          </button>
        </form>
      </section>

      <section
        aria-labelledby="recovery-heading"
        className="rounded-lg border p-6"
      >
        <h2 id="recovery-heading" className="mb-2 text-lg font-medium">
          Privileged recovery
        </h2>
        <p className="mb-4 text-sm text-gray-700">
          Privileged password resets and lost-passkey replacement need two
          distinct, currently authorised people who are not you. No
          administrator, support agent, email link or automated assistant can
          supply a missing approval.
        </p>

        <form
          className="space-y-4"
          aria-label="Request privileged recovery"
          onSubmit={(event) => {
            event.preventDefault();
            void requestRecovery();
          }}
        >
          <div>
            <label
              className="block text-sm font-medium"
              htmlFor="recovery-operation"
            >
              What do you need?
            </label>
            <select
              id="recovery-operation"
              className="mt-1 w-full rounded-md border px-3 py-2 text-sm"
              value={operation}
              onChange={(event) => setOperation(event.target.value)}
            >
              {RECOVERY_OPERATIONS.map((entry) => (
                <option key={entry.value} value={entry.value}>
                  {entry.label}
                </option>
              ))}
            </select>
          </div>
          {selectedOperation?.needsCandidate && (
            <div>
              <label
                className="block text-sm font-medium"
                htmlFor="recovery-candidate"
              >
                Proposed replacement passkey
              </label>
              {pendingCredentials.length === 0
                ? (
                  <p className="mt-1 text-sm text-red-700">
                    Add a passkey first. A replacement can only be approved for
                    a specific key you already enrolled.
                  </p>
                )
                : (
                  <select
                    id="recovery-candidate"
                    className="mt-1 w-full rounded-md border px-3 py-2 text-sm"
                    value={candidateId}
                    onChange={(event) => setCandidateId(event.target.value)}
                  >
                    <option value="">Choose a pending passkey</option>
                    {pendingCredentials.map((credential) => (
                      <option key={credential.id} value={credential.id}>
                        {credential.deviceType} added{" "}
                        {moment(credential.enrolledAt)}
                      </option>
                    ))}
                  </select>
                )}
            </div>
          )}
          <button
            type="submit"
            disabled={!configured || busy !== null ||
              (selectedOperation?.needsCandidate === true &&
                pendingCredentials.length === 0)}
            className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
          >
            {busy === "request-recovery" ? "Requesting…" : "Request recovery"}
          </button>
        </form>

        <h3 className="mt-8 mb-2 text-base font-medium">Your requests</h3>
        {overview.recovery.subjectRequests.length === 0
          ? (
            <p className="text-sm text-gray-700">
              You have no open recovery request.
            </p>
          )
          : (
            <ul className="space-y-4">
              {overview.recovery.subjectRequests.map((request) => {
                const expired =
                  new Date(request.expiresAt).getTime() <= loadedAt;
                const outstanding = request.requirements.filter(
                  (requirement) => !requirement.satisfied,
                );
                const needsPassword =
                  request.operation !== "FACTOR_REPLACEMENT";
                return (
                  <li key={request.id} className="rounded border p-3">
                    <p className="text-sm font-medium">
                      {request.operation} — {request.status}
                    </p>
                    <p className="text-sm text-gray-700">
                      Revision {request.revision}
                    </p>
                    <p className="break-all text-sm text-gray-700">
                      Digest {request.requestDigest}
                    </p>
                    <p className="text-sm text-gray-700">
                      Expires {moment(request.expiresAt)}
                    </p>
                    {request.requiresIncidentAuthority && (
                      <p className="text-sm text-gray-700">
                        This needs the Marketplace Owner and an independent
                        Security Custodian.
                      </p>
                    )}
                    <ul className="mt-2 space-y-1">
                      {request.requirements.map((requirement) => (
                        <li
                          key={requirement.capability}
                          className="text-sm text-gray-700"
                        >
                          {requirement.capability}:{" "}
                          {requirement.recordedApprovers} of{" "}
                          {requirement.distinctApprovers}{" "}
                          distinct approvers recorded
                          {requirement.satisfied
                            ? " — satisfied"
                            : " — outstanding"}
                        </li>
                      ))}
                    </ul>
                    {expired && (
                      <p role="alert" className="mt-2 text-sm text-red-700">
                        This request has expired. Start a new one; an expired
                        request cannot be revived.
                      </p>
                    )}
                    {!expired && outstanding.length > 0 && (
                      <p className="mt-2 text-sm text-gray-700">
                        Locked until {outstanding.length} outstanding approval
                        {outstanding.length === 1 ? "" : "s"}{" "}
                        arrive. You cannot approve your own request, including
                        from another account you hold.
                      </p>
                    )}
                    {request.status === "REQUESTED" && (
                      <button
                        type="button"
                        onClick={() => proveRequest(request.id)}
                        disabled={!configured || !supported || busy !== null ||
                          expired}
                        className="mt-2 rounded-md bg-indigo-600 px-3 py-1 text-sm font-medium text-white disabled:opacity-50"
                      >
                        {busy === `prove:${request.id}`
                          ? "Waiting for your passkey…"
                          : "Prove control of this request"}
                      </button>
                    )}
                    {request.status === "READY" && !expired && (
                      <div className="mt-3 space-y-2">
                        {needsPassword && (
                          <div>
                            <label
                              className="block text-sm font-medium"
                              htmlFor={`execute-password-${request.id}`}
                            >
                              New password (at least 12 characters)
                            </label>
                            <input
                              id={`execute-password-${request.id}`}
                              className="mt-1 w-full rounded-md border px-3 py-2 text-sm"
                              type="password"
                              autoComplete="new-password"
                              value={executionPasswords[request.id] ?? ""}
                              onChange={(event) =>
                                setExecutionPasswords((current) => ({
                                  ...current,
                                  [request.id]: event.target.value,
                                }))}
                            />
                          </div>
                        )}
                        <button
                          type="button"
                          onClick={() => execute(request.id, needsPassword)}
                          disabled={busy !== null}
                          className="rounded-md bg-indigo-600 px-3 py-1 text-sm font-medium text-white disabled:opacity-50"
                        >
                          {busy === `execute:${request.id}`
                            ? "Executing…"
                            : "Execute this recovery"}
                        </button>
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={() => close(request.id, "CANCELLED")}
                      disabled={busy !== null}
                      className="mt-2 ml-2 rounded-md border border-red-300 px-3 py-1 text-sm font-medium text-red-800 hover:bg-red-50 disabled:opacity-60"
                    >
                      Cancel this request
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

        <h3 className="mt-8 mb-2 text-base font-medium">
          Requests you may approve
        </h3>
        {overview.recovery.approvable.length === 0
          ? (
            <p className="text-sm text-gray-700">
              No open request currently needs an authority you hold.
            </p>
          )
          : (
            <ul className="space-y-4">
              {overview.recovery.approvable.map((request) => {
                const expired =
                  new Date(request.expiresAt).getTime() <= loadedAt;
                return (
                  <li key={request.id} className="rounded border p-3">
                    <p className="text-sm font-medium">
                      {request.operation} — {request.status}
                    </p>
                    <p className="text-sm text-gray-700">
                      Revision {request.revision}
                    </p>
                    <p className="break-all text-sm text-gray-700">
                      Digest {request.requestDigest}
                    </p>
                    <p className="text-sm text-gray-700">
                      Expires {moment(request.expiresAt)}
                    </p>
                    <ul className="mt-2 space-y-3">
                      {request.requirements
                        .filter((requirement) =>
                          heldCapabilities.has(requirement.capability)
                        )
                        .map((requirement) => {
                          const key = `${request.id}:${requirement.capability}`;
                          return (
                            <li key={requirement.capability}>
                              <p className="text-sm text-gray-700">
                                {requirement.capability}:{" "}
                                {requirement.recordedApprovers} of{" "}
                                {requirement.distinctApprovers}{" "}
                                distinct approvers recorded
                                {requirement.satisfied
                                  ? " — satisfied"
                                  : " — outstanding"}
                              </p>
                              {!requirement.satisfied && !expired && (
                                <div className="mt-1 space-y-2">
                                  <label
                                    className="block text-sm font-medium"
                                    htmlFor={`evidence-${key}`}
                                  >
                                    Evidence you verified (at least 8
                                    characters)
                                  </label>
                                  <input
                                    id={`evidence-${key}`}
                                    className="w-full rounded-md border px-3 py-2 text-sm"
                                    value={evidence[key] ?? ""}
                                    onChange={(event) =>
                                      setEvidence((current) => ({
                                        ...current,
                                        [key]: event.target.value,
                                      }))}
                                  />
                                  <button
                                    type="button"
                                    onClick={() =>
                                      approve(
                                        request.id,
                                        requirement.capability,
                                      )}
                                    disabled={!configured || !supported ||
                                      busy !== null}
                                    className="rounded-md bg-indigo-600 px-3 py-1 text-sm font-medium text-white disabled:opacity-50"
                                  >
                                    {busy ===
                                        `approve:${request.id}:${requirement.capability}`
                                      ? "Waiting for your passkey…"
                                      : "Approve with my passkey"}
                                  </button>
                                </div>
                              )}
                            </li>
                          );
                        })}
                    </ul>
                    <button
                      type="button"
                      onClick={() => close(request.id, "REJECTED")}
                      disabled={busy !== null}
                      className="mt-3 rounded-md border border-red-300 px-3 py-1 text-sm font-medium text-red-800 hover:bg-red-50 disabled:opacity-60"
                    >
                      Reject this request
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
      </section>
    </div>
  );
}
