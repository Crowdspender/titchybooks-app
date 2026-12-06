import { createHash, randomUUID } from 'node:crypto';
import { open, lstat, realpath } from 'node:fs/promises';
import { dirname, basename, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { z } from 'zod';

export const limits = Object.freeze({ lifetimeMs: 900_000, requestMs: 5_000,
  canonicalMs: 60_000, calls: 120, responseBytes: 2 * 1024 * 1024,
  totalBytes: 32 * 1024 * 1024, deliveries: 16, webhookBytes: 1024 * 1024, journalBytes: 256 * 1024 });
export class RehearsalRefused extends Error {
  constructor(readonly code: string) { super(code); this.name = 'RehearsalRefused'; }
}
export function refuse(code: string): never { throw new RehearsalRefused(code); }
export const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
/** Every custody check spawns a real powershell.exe and this journal path performs
 * fourteen of them. Idle, that costs about 0.4s per spawn (6.1s for the whole
 * journey), but under the unit lane's own parallel load - 121 files across workers -
 * a single spawn was observed exceeding the previous 5000ms cap and refusing a
 * custody file that was in fact correctly protected, with the failing call moving
 * between spawns from run to run. This cap absorbs spawn latency only: a genuinely
 * hung PowerShell still exits non-zero or trips the timeout and still refuses with
 * PRIVATE_ACL_REQUIRED / JOURNAL_RENAME_UNCONFIRMED, so the fail-closed property is
 * unchanged and no ACL assertion is relaxed. */
export const POWERSHELL_TIMEOUT_MS = 20_000;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const identity = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
const milliseconds = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const grantSchema = z.object({
  schema: z.literal(1), runId: z.uuid(), evidence: z.literal('SYNTHETIC_ONLY'),
  accountId: z.string().regex(/^acct_[A-Za-z0-9]+$/), livemode: z.literal(false),
  buildHash: hash, schemaHash: hash, storageHash: hash, policyHash: hash,
  buyerId: identity, authorId: identity, versionId: identity, amountMinor: z.literal(100), currency: z.literal('GBP'),
  stage: z.enum(['PREPARED', 'ARMED', 'BOUND', 'STOPPED']), armedAt: milliseconds.nullable(), expiresAt: milliseconds.nullable(),
  orderId: identity.nullable(), attemptId: identity.nullable(), idempotencyKey: z.string().max(255).nullable(),
  requestJson: z.string().max(64 * 1024).nullable(), requestHash: hash.nullable(), wire: z.string().max(64 * 1024).nullable(), wireHash: hash.nullable(),
  sessionId: z.string().regex(/^cs_test_[A-Za-z0-9]+$/).nullable(), intentId: z.string().regex(/^pi_[A-Za-z0-9]+$/).nullable(),
  chargeIds: z.array(z.string().regex(/^ch_[A-Za-z0-9]+$/)).max(10),
  creates: z.number().int().min(0).max(1), calls: z.number().int().min(0).max(limits.calls),
  responseBytes: z.number().int().min(0).max(limits.totalBytes), deliveries: z.number().int().min(0).max(limits.deliveries),
  pending: z.boolean(), errorCode: z.string().regex(/^[A-Z0-9_]{1,100}$/).nullable(),
}).strict().superRefine((g, ctx) => {
  const bad = () => ctx.addIssue({ code: 'custom', message: 'Grant identity or lifecycle mismatch' });
  if (g.buyerId === g.authorId || g.creates > g.calls) bad();
  if ((g.armedAt === null) !== (g.expiresAt === null) || (g.armedAt !== null && g.expiresAt !== g.armedAt + limits.lifetimeMs)) bad();
  if (['ARMED', 'BOUND'].includes(g.stage) && g.armedAt === null) bad();
  const frozen = [g.orderId, g.attemptId, g.idempotencyKey, g.requestJson, g.requestHash, g.wire, g.wireHash];
  if (frozen.some(v => v !== null) && frozen.some(v => v === null)) bad();
  if (g.creates && frozen.some(v => v === null)) bad();
  if (g.requestJson && sha256(g.requestJson) !== g.requestHash) bad();
  if (g.wire !== null && sha256(g.wire) !== g.wireHash) bad();
  if ((g.sessionId && !g.creates) || (g.stage === 'BOUND' && !g.sessionId) || (g.intentId && !g.sessionId) || (g.chargeIds.length && !g.intentId)) bad();
  if (g.stage === 'PREPARED' && (g.armedAt !== null || g.calls || g.deliveries || g.pending)) bad();
});
export type Grant = z.infer<typeof grantSchema>;
export function newSyntheticGrant(input: Pick<Grant, 'runId' | 'accountId' | 'buildHash' | 'schemaHash' | 'storageHash' | 'policyHash' | 'buyerId' | 'authorId' | 'versionId'>): Grant {
  return grantSchema.parse({ ...input, schema: 1, evidence: 'SYNTHETIC_ONLY', livemode: false, amountMinor: 100, currency: 'GBP',
    stage: 'PREPARED', armedAt: null, expiresAt: null, orderId: null, attemptId: null, idempotencyKey: null,
    requestJson: null, requestHash: null, wire: null, wireHash: null, sessionId: null, intentId: null, chargeIds: [],
    creates: 0, calls: 0, responseBytes: 0, deliveries: 0, pending: false, errorCode: null });
}
export function active(g: Grant, now: number) {
  grantSchema.parse(g);
  if (!Number.isSafeInteger(now) || !['ARMED', 'BOUND'].includes(g.stage) || g.armedAt === null || now < g.armedAt || now >= g.expiresAt!) refuse('GRANT_NOT_ACTIVE');
  if (g.pending) refuse('UNCONFIRMED_REQUEST');
}
export function armSyntheticGrant(g: Grant, now: number): Grant {
  if (grantSchema.parse(g).stage !== 'PREPARED' || !Number.isSafeInteger(now) || now < 0) refuse('GRANT_CANNOT_REARM');
  return grantSchema.parse({ ...g, stage: 'ARMED', armedAt: now, expiresAt: now + limits.lifetimeMs });
}
export interface GrantStore { load(): Promise<Grant>; save(value: Grant): Promise<void> }
export function assertGrantTransition(previous: Grant, next: Grant) {
  grantSchema.parse(previous); grantSchema.parse(next);
  const fixed = ['schema', 'runId', 'evidence', 'accountId', 'livemode', 'buildHash', 'schemaHash', 'storageHash', 'policyHash',
    'buyerId', 'authorId', 'versionId', 'amountMinor', 'currency'] as const;
  if (fixed.some(k => next[k] !== previous[k])) refuse('GRANT_IDENTITY_CHANGED');
  const bound = ['armedAt', 'expiresAt', 'orderId', 'attemptId', 'idempotencyKey', 'requestJson', 'requestHash', 'wire', 'wireHash', 'sessionId', 'intentId'] as const;
  if (bound.some(k => previous[k] !== null && next[k] !== previous[k])) refuse('GRANT_BINDING_CHANGED');
  const allowed: Record<Grant['stage'], Grant['stage'][]> = { PREPARED: ['PREPARED', 'ARMED', 'STOPPED'], ARMED: ['ARMED', 'BOUND', 'STOPPED'], BOUND: ['BOUND', 'STOPPED'], STOPPED: ['STOPPED'] };
  if (!allowed[previous.stage].includes(next.stage)) refuse('GRANT_STATE_REGRESSION');
  if (['creates', 'calls', 'responseBytes', 'deliveries'].some(k => next[k as 'calls'] < previous[k as 'calls']) ||
      previous.chargeIds.some(id => !next.chargeIds.includes(id)) || new Set(next.chargeIds).size !== next.chargeIds.length) refuse('GRANT_BUDGET_REGRESSION');
  if (previous.stage === 'STOPPED' && JSON.stringify(previous) !== JSON.stringify(next)) refuse('STOPPED_GRANT_IMMUTABLE');
}
/** The serial queue spans reservation, dispatch, and response persistence. A failed
 * save poisons this instance; subsequent requests cannot continue from stale memory. */
export class SerialGrant {
  private tail: Promise<void> = Promise.resolve();
  private poisoned = false;
  constructor(private readonly store: GrantStore) {}
  run<T>(work: (g: Grant, save: (next: Grant) => Promise<void>) => Promise<T>): Promise<T> {
    const result = this.tail.then(async () => {
      if (this.poisoned) refuse('JOURNAL_UNCONFIRMED');
      let current = grantSchema.parse(await this.store.load());
      return work(grantSchema.parse(current), async next => {
        if (this.poisoned) refuse('JOURNAL_UNCONFIRMED');
        assertGrantTransition(current, next);
        try { await this.store.save(grantSchema.parse(next)); current = grantSchema.parse(next); }
        catch { this.poisoned = true; refuse('JOURNAL_UNCONFIRMED'); }
      });
    });
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }
}
export function sameFile(a: { ino: number; dev: number; nlink: number }, b: { ino: number; dev: number; nlink: number }) {
  return a.ino !== 0 && a.ino === b.ino && a.nlink === 1 && b.nlink === 1 &&
    (a.dev === b.dev || (process.platform === 'win32' && (a.dev === 0 || b.dev === 0)));
}
/** Read-only ACL verification, never an ACL repair or inherited-permission change. */
export function assertOwnerOnlyAcl(path: string) {
  if (process.platform !== 'win32') refuse('WINDOWS_CUSTODY_NOT_VERIFIED');
  const quoted = path.replaceAll("'", "''");
  const script = `$ErrorActionPreference='Stop';$p='${quoted}';$s=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;$a=Get-Acl -LiteralPath $p;if(!$a.AreAccessRulesProtected){exit 2};$o=$a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value;if($o -ne $s){exit 3};foreach($r in $a.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])){if($r.IsInherited -or $r.AccessControlType -ne 'Allow' -or $r.IdentityReference.Value -notin @($s,'S-1-5-18','S-1-5-32-544')){exit 4}};exit 0`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { shell: false, windowsHide: true, timeout: POWERSHELL_TIMEOUT_MS, stdio: 'ignore' });
  if (result.status !== 0 || result.error) refuse('PRIVATE_ACL_REQUIRED');
}
/** Protect a newly created, still-empty custody file before writing any data. */
export function protectOwnerOnlyAcl(path: string) {
  if (process.platform !== 'win32') refuse('WINDOWS_CUSTODY_NOT_VERIFIED');
  const quoted = path.replaceAll("'", "''");
  const script = `$ErrorActionPreference='Stop';$p='${quoted}';$s=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;$a=Get-Acl -LiteralPath $p;$a.SetAccessRuleProtection($true,$false);$a.SetOwner([System.Security.Principal.SecurityIdentifier]::new($s));foreach($r in @($a.Access)){$a.RemoveAccessRule($r)};foreach($id in @($s,'S-1-5-18','S-1-5-32-544')){$a.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new([System.Security.Principal.SecurityIdentifier]::new($id),'FullControl','Allow'))};Set-Acl -LiteralPath $p -AclObject $a`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { shell: false, windowsHide: true, timeout: POWERSHELL_TIMEOUT_MS, stdio: 'ignore' });
  if (result.status !== 0 || result.error) refuse('PRIVATE_ACL_REQUIRED');
}
/** MoveFileEx(WRITE_THROUGH) is the supported Windows equivalent of syncing the
 * containing directory after an atomic replacement. A failure is reported by
 * the rename operation itself, never by a separate post-rename directory fsync. */
function durableRename(source: string, destination: string) {
  const script = `$ErrorActionPreference='Stop';Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class JournalMove {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool MoveFileEx(string existing, string replacement, uint flags);
}
'@;if(![JournalMove]::MoveFileEx($env:JOURNAL_SOURCE,$env:JOURNAL_DESTINATION,0x1 -bor 0x8)){throw [System.ComponentModel.Win32Exception]::new([Runtime.InteropServices.Marshal]::GetLastWin32Error())}`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    shell: false, windowsHide: true, timeout: POWERSHELL_TIMEOUT_MS, stdio: 'ignore',
    env: { ...process.env, JOURNAL_SOURCE: source, JOURNAL_DESTINATION: destination },
  });
  if (result.status !== 0 || result.error) refuse('JOURNAL_RENAME_UNCONFIRMED');
}
/** The lifetime lock is deliberately retained on disk. Restart/stale-lock recovery
 * requires a separate operator decision; opening never clears a prior lock. */
export async function openPrivateJournal(path: string) {
  const absolute = resolve(path), parent = dirname(absolute);
  if (basename(absolute) !== 'grant.json' || (await realpath(parent)).toLowerCase() !== parent.toLowerCase()) refuse('UNSAFE_JOURNAL_PATH');
  assertOwnerOnlyAcl(parent); assertOwnerOnlyAcl(absolute);
  const lockPath = `${absolute}.lock`;
  const lock = await open(lockPath, 'wx', 0o600);
  protectOwnerOnlyAcl(lockPath);
  await lock.writeFile(JSON.stringify({ pid: process.pid, nonce: randomUUID() })); await lock.sync();
  let identity = await lstat(absolute);
  if (!identity.isFile() || identity.isSymbolicLink() || identity.nlink !== 1) refuse('UNSAFE_JOURNAL_FILE');
  const store: GrantStore = {
    async load() {
      assertOwnerOnlyAcl(parent); assertOwnerOnlyAcl(absolute);
      const before = await lstat(absolute);
      if (!sameFile(identity, before) || before.size > limits.journalBytes) refuse('JOURNAL_CHANGED');
      const file = await open(absolute, 'r');
      try {
        if (!sameFile(before, await file.stat())) refuse('JOURNAL_CHANGED');
        const data = await file.readFile('utf8');
        if (Buffer.byteLength(data) > limits.journalBytes) refuse('JOURNAL_TOO_LARGE');
        return grantSchema.parse(JSON.parse(data));
      } finally { await file.close(); }
    },
    async save(value) {
      const bytes = JSON.stringify(grantSchema.parse(value));
      if (Buffer.byteLength(bytes) > limits.journalBytes) refuse('JOURNAL_TOO_LARGE');
      if (!sameFile(identity, await lstat(absolute))) refuse('JOURNAL_CHANGED');
      assertOwnerOnlyAcl(parent); assertOwnerOnlyAcl(absolute);
      const temporary = `${absolute}.${randomUUID()}.pending`;
      const file = await open(temporary, 'wx', 0o600);
      try {
        protectOwnerOnlyAcl(temporary);
        assertOwnerOnlyAcl(temporary);
        await file.writeFile(bytes); await file.sync();
      } finally { await file.close(); }
      assertOwnerOnlyAcl(temporary);
      if (!sameFile(identity, await lstat(absolute))) refuse('JOURNAL_CHANGED');
      durableRename(temporary, absolute);
      identity = await lstat(absolute); assertOwnerOnlyAcl(absolute);
    },
  };
  return { store, close: () => lock.close() };
}
