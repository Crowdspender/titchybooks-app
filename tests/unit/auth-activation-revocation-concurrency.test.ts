import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import {
  activateBootstrapManifest,
  bootstrapApprovalDigest,
  bootstrapManifestDigest,
  publicKeyDigest,
  type ActivatedBootstrapManifest,
  type BootstrapManifestContent,
} from "@/lib/auth/bootstrap";
import {
  revokePrincipalCapabilities,
  type RevokeGrantsInput,
  type RevokedGrant,
} from "@/lib/auth/grant-revocation";
import type { AuthCapability } from "@/lib/auth/capabilities";

// Activation versus revocation.
//
// The claim under test is the one the module comments make: a revocation cannot
// read a grant set, report success, and then have an activation insert a
// surviving active grant underneath it, and an activation cannot read a stale
// grant set and write grants a concurrent revocation has already withdrawn.
//
// Both halves are asserted against the real `activateBootstrapManifest` and the
// real `revokePrincipalCapabilities`. Neither is stubbed, and nothing here
// replaces the pricing-style comparison or the guarded update.
//
// What stands in for PostgreSQL is a small READ COMMITTED model: uncommitted
// writes are visible only to their own transaction, `FOR UPDATE` and
// `pg_advisory_xact_lock` block until the holder settles, and a lock cycle is
// reported as a deadlock rather than hanging the suite. That is the part of the
// contract the production code actually relies on, so it is the part that has
// to be modelled faithfully; everything above the storage layer is the shipped
// implementation.

const ACTIVATION = "activation";
const REVOCATION = "revocation";

const ENVIRONMENT = "LOCAL";
const RP_ID = "localhost";
const ORIGINS = ["http://localhost:3100"];
const ACCOUNT = "account-synthetic";
const PRINCIPAL = "principal-synthetic";
const CREDENTIAL_ID = "Y3JlZGVudGlhbC1zeW50aGV0aWM";
const PUBLIC_KEY = "cHVibGljLWtleS1zeW50aGV0aWM";
const MANIFEST_ID = "manifest-synthetic-1";
const CAPABILITY: AuthCapability = "AUDIT_ACCESS";
const NOW = new Date("2026-12-12T12:00:00.000Z");
const APPROVED_AT = new Date("2026-12-01T00:00:00.000Z");

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function rootFor(keyId: string) {
  const seed = createHash("sha256")
    .update("titchybooks:bootstrap-concurrency-test:v1")
    .update(keyId)
    .digest();
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  return {
    keyId,
    spki: createPublicKey(privateKey).export({ format: "der", type: "spki" }).toString("base64url"),
  };
}

const ROOT_ONE = rootFor("bootstrap-approver-one");
const ROOT_TWO = rootFor("bootstrap-approver-two");

// ---------------------------------------------------------------------------
// Storage model
// ---------------------------------------------------------------------------

const TABLES = [
  "User",
  "AuthPrincipal",
  "AuthPrincipalAccount",
  "AuthGrant",
  "AuthGrantEvent",
  "AuthBootstrapManifest",
  "WebAuthnCredential",
  "SecurityAuditEvent",
  "SecurityAuditChainHead",
] as const;

type TableName = (typeof TABLES)[number];
type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

/**
 * Columns a row carries even when the writer did not supply them. PostgreSQL
 * returns NULL for those, so a row created without `revokedAt` must read back as
 * `revokedAt: null` rather than as an absent key: a predicate that treats the
 * two differently would make every "no active grant survives" assertion below
 * vacuous.
 */
const NULLABLE_COLUMNS: Partial<Record<TableName, readonly string[]>> = {
  AuthGrant: ["revokedAt", "revokedReason", "expiresAt", "manifestId", "grantedAt"],
  AuthGrantEvent: ["actorId", "manifestId", "reason", "createdAt"],
  AuthPrincipalAccount: ["manifestId", "boundAt"],
  AuthPrincipal: ["displayName", "createdAt"],
  WebAuthnCredential: ["manifestId", "revokedAt", "activatedAt"],
  SecurityAuditEvent: [
    "scope",
    "actorUserId",
    "actorPrincipalId",
    "subjectUserId",
    "evidence",
    "previousDigest",
  ],
};

interface FindArgs {
  where?: Where;
  select?: Record<string, boolean>;
  orderBy?: { id?: "asc" | "desc" };
}

interface WriteArgs extends FindArgs {
  data?: Record<string, unknown>;
}

interface Db {
  shared: Record<TableName, Map<number, Row>>;
  locks: Map<string, string>;
  sequence: number;
  ids: Record<TableName, number>;
}

interface Tx {
  name: string;
  own: Record<TableName, Map<number, Row>>;
  overlay: Record<TableName, Map<number, Row>>;
  locks: Set<string>;
  statements: string[];
  opLog: Array<{ label: string; locks: string[] }>;
}

function emptyTables(): Record<TableName, Map<number, Row>> {
  return Object.fromEntries(TABLES.map((table) => [table, new Map<number, Row>()])) as Record<
    TableName,
    Map<number, Row>
  >;
}

function createDb(): Db {
  return {
    shared: emptyTables(),
    locks: new Map<string, string>(),
    sequence: 1,
    ids: Object.fromEntries(TABLES.map((table) => [table, 0])) as Record<TableName, number>,
  };
}

function beginTx(name: string): Tx {
  return {
    name,
    own: emptyTables(),
    overlay: emptyTables(),
    locks: new Set<string>(),
    statements: [],
    opLog: [],
  };
}

function viewRows(db: Db, tx: Tx, table: TableName): Array<{ seq: number; row: Row }> {
  const out: Array<{ seq: number; row: Row }> = [];
  for (const [seq, row] of db.shared[table]) out.push({ seq, row: tx.overlay[table].get(seq) ?? row });
  for (const [seq, row] of tx.own[table]) out.push({ seq, row: tx.overlay[table].get(seq) ?? row });
  return out;
}

function nextId(db: Db, table: TableName): string {
  db.ids[table] += 1;
  return `${table}-${String(db.ids[table]).padStart(4, "0")}`;
}

function insertRow(db: Db, tx: Tx, table: TableName, row: Row): number {
  const seq = db.sequence;
  db.sequence += 1;
  tx.own[table].set(seq, row);
  return seq;
}

function writeRow(tx: Tx, table: TableName, seq: number, row: Row): void {
  tx.overlay[table].set(seq, row);
}

function commit(db: Db, tx: Tx): void {
  for (const table of TABLES) {
    for (const [seq, row] of tx.own[table]) db.shared[table].set(seq, row);
    for (const [seq, row] of tx.overlay[table]) db.shared[table].set(seq, row);
  }
}

function release(db: Db, tx: Tx, driver: Driver): void {
  for (const key of tx.locks) if (db.locks.get(key) === tx.name) db.locks.delete(key);
  tx.locks.clear();
  driver.unblockAll(tx.name);
}

// ---------------------------------------------------------------------------
// Deterministic interleaving
// ---------------------------------------------------------------------------

type Policy = (runnable: string[], tick: number) => string;

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

class Driver {
  private readonly waiting = new Map<string, () => void>();
  private readonly blocked = new Map<string, string>();
  readonly trace: string[] = [];

  constructor(private readonly policy: Policy) {}

  /** Every database operation is a scheduling point. */
  step(name: string): Promise<void> {
    return new Promise<void>((resolve) => {
      this.waiting.set(name, resolve);
    });
  }

  block(name: string, holder: string): void {
    this.blocked.set(name, holder);
  }

  unblock(name: string): void {
    this.blocked.delete(name);
  }

  unblockAll(holder: string): void {
    for (const [name, waitingOn] of [...this.blocked]) {
      if (waitingOn === holder) this.blocked.delete(name);
    }
  }

  async run(): Promise<void> {
    for (let tick = 0; ; tick += 1) {
      const runnable = [...this.waiting.keys()].filter((name) => !this.blocked.has(name));
      if (runnable.length === 0) {
        if (this.waiting.size === 0) return;
        const detail = [...this.blocked.entries()]
          .map(([name, holder]) => `${name} waits for ${holder}`)
          .join("; ");
        throw new Error(`Deadlock detected: ${detail}`);
      }
      const pick = this.policy(runnable, tick);
      const resolve = this.waiting.get(pick);
      if (!resolve) throw new Error(`Scheduler picked ${pick}, which is not waiting.`);
      this.waiting.delete(pick);
      this.trace.push(pick);
      resolve();
      await flush();
    }
  }
}

// ---------------------------------------------------------------------------
// Query engine
// ---------------------------------------------------------------------------

function same(left: unknown, right: unknown): boolean {
  if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
  return left === right;
}

function order(left: unknown, right: unknown): number {
  const a = left instanceof Date ? left.getTime() : (left as number);
  const b = right instanceof Date ? right.getTime() : (right as number);
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function matchField(value: unknown, condition: unknown): boolean {
  if (condition === null) return value === null || value === undefined;
  if (condition instanceof Date) return same(value, condition);
  if (typeof condition === "object" && condition !== null && !Array.isArray(condition)) {
    const shape = condition as Record<string, unknown>;
    if ("in" in shape) return (shape.in as unknown[]).some((entry) => same(value, entry));
    if ("not" in shape) {
      if (shape.not === null) return value !== null && value !== undefined;
      return !same(value, shape.not);
    }
    // SQL comparison operators never match NULL, so an absent value must not
    // satisfy a range predicate that a null column would not satisfy either.
    for (const key of ["gt", "gte", "lt", "lte"] as const) {
      if (!(key in shape)) continue;
      if (value === null || value === undefined) return false;
      const delta = order(value, shape[key]);
      if (key === "gt") return delta > 0;
      if (key === "gte") return delta >= 0;
      if (key === "lt") return delta < 0;
      return delta <= 0;
    }
    throw new Error(`Unsupported condition ${JSON.stringify(condition)}`);
  }
  return same(value, condition);
}

function matches(row: Row, where: Where | undefined): boolean {
  if (!where) return true;
  for (const [key, condition] of Object.entries(where)) {
    if (key === "OR") {
      if (!(condition as Where[]).some((branch) => matches(row, branch))) return false;
      continue;
    }
    if (key === "AND") {
      if (!(condition as Where[]).every((branch) => matches(row, branch))) return false;
      continue;
    }
    if (!matchField(row[key], condition)) return false;
  }
  return true;
}

function pick(row: Row, select: Record<string, boolean>): Row {
  const out: Row = {};
  for (const [key, wanted] of Object.entries(select)) if (wanted) out[key] = row[key];
  return out;
}

function cmp(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function tableApi(db: Db, tx: Tx, driver: Driver, table: TableName) {
  const read = () => viewRows(db, tx, table);
  const log = (label: string) => tx.opLog.push({ label: `${table}.${label}`, locks: [...tx.locks] });

  return {
    findMany: async (args: FindArgs = {}) => {
      await driver.step(tx.name);
      log("findMany");
      let rows = read().filter(({ row }) => matches(row, args.where));
      if (args.orderBy?.id) {
        const direction = args.orderBy.id === "asc" ? 1 : -1;
        rows = rows.slice().sort((a, b) => direction * cmp(String(a.row.id), String(b.row.id)));
      }
      return rows.map(({ row }) => (args.select ? pick(row, args.select) : { ...row }));
    },
    findFirst: async (args: FindArgs = {}) => {
      await driver.step(tx.name);
      log("findFirst");
      const found = read().find(({ row }) => matches(row, args.where));
      if (!found) return null;
      return args.select ? pick(found.row, args.select) : { ...found.row };
    },
    findUnique: async (args: FindArgs = {}) => {
      await driver.step(tx.name);
      log("findUnique");
      const found = read().find(({ row }) => matches(row, args.where));
      if (!found) return null;
      return args.select ? pick(found.row, args.select) : { ...found.row };
    },
    count: async (args: FindArgs = {}) => {
      await driver.step(tx.name);
      log("count");
      return read().filter(({ row }) => matches(row, args.where)).length;
    },
    create: async (args: WriteArgs) => {
      await driver.step(tx.name);
      log("create");
      const row: Row = { ...args.data, id: args.data?.id ?? nextId(db, table) };
      const columns = new Set<string>(NULLABLE_COLUMNS[table] ?? []);
      for (const { row: existing } of read()) for (const key of Object.keys(existing)) columns.add(key);
      for (const key of columns) if (!(key in row)) row[key] = null;
      insertRow(db, tx, table, row);
      return args.select ? pick(row, args.select) : { ...row };
    },
    update: async (args: WriteArgs) => {
      await driver.step(tx.name);
      log("update");
      const found = read().find(({ row }) => matches(row, args.where));
      if (!found) throw new Error(`${table}.update matched no row.`);
      const next = { ...found.row, ...args.data };
      writeRow(tx, table, found.seq, next);
      return args.select ? pick(next, args.select) : { ...next };
    },
    updateMany: async (args: WriteArgs) => {
      await driver.step(tx.name);
      log("updateMany");
      const targets = read().filter(({ row }) => matches(row, args.where));
      for (const { seq, row } of targets) writeRow(tx, table, seq, { ...row, ...args.data });
      return { count: targets.length };
    },
  };
}

// ---------------------------------------------------------------------------
// Raw statements
// ---------------------------------------------------------------------------

async function acquire(db: Db, tx: Tx, driver: Driver, key: string): Promise<void> {
  if (tx.locks.has(key)) return;
  for (;;) {
    const holder = db.locks.get(key);
    if (!holder || holder === tx.name) {
      db.locks.set(key, tx.name);
      tx.locks.add(key);
      return;
    }
    driver.block(tx.name, holder);
    await driver.step(tx.name);
    driver.unblock(tx.name);
  }
}

async function rawStatement(
  db: Db,
  tx: Tx,
  driver: Driver,
  parts: TemplateStringsArray,
  values: unknown[],
): Promise<unknown> {
  await driver.step(tx.name);
  const text = parts.join("?");
  tx.statements.push(text);

  const advisory = /pg_advisory_xact_lock\((\d+)/.exec(text);
  if (advisory) {
    await acquire(db, tx, driver, `advisory#${advisory[1]}#${String(values[0])}`);
    return 1;
  }

  const into = /INSERT INTO\s+"(\w+)"/i.exec(text);
  if (into) {
    const table = into[1] as TableName;
    if (table !== "SecurityAuditChainHead") throw new Error(`Unhandled INSERT: ${text}`);
    const environment = String(values[0]);
    const exists = viewRows(db, tx, table).some(({ row }) => row.environment === environment);
    if (!exists) {
      insertRow(db, tx, table, {
        id: `chain-${environment}`,
        environment,
        eventCount: 0,
        headDigest: null,
        headEventId: null,
        updatedAt: new Date(),
      });
    }
    return 0;
  }

  const updating = /UPDATE\s+"(\w+)"/i.exec(text);
  if (updating) {
    const table = updating[1] as TableName;
    if (table !== "SecurityAuditChainHead") throw new Error(`Unhandled UPDATE: ${text}`);
    const [headEventId, headDigest, environment] = values;
    const found = viewRows(db, tx, table).find(({ row }) => row.environment === environment);
    if (!found) throw new Error("Security audit chain head is unavailable");
    writeRow(tx, table, found.seq, {
      ...found.row,
      headEventId,
      headDigest,
      eventCount: Number(found.row.eventCount ?? 0) + 1,
      updatedAt: new Date(),
    });
    return 1;
  }

  const from = /FROM\s+"(\w+)"/i.exec(text);
  if (!from) throw new Error(`Unhandled raw statement: ${text}`);
  const table = from[1] as TableName;
  const column = /WHERE\s+"(\w+)"\s*=/i.exec(text)?.[1];
  const value = values[0];
  const targets = Array.isArray(value) ? value : [value];
  const rows = viewRows(db, tx, table).filter(({ row }) =>
    column ? targets.some((entry) => same(row[column], entry)) : true,
  );
  rows.sort((a, b) => cmp(String(a.row.id), String(b.row.id)));
  // `FOR UPDATE` locks the rows that exist right now. A row another transaction
  // has inserted but not committed is invisible, so it is not locked, exactly as
  // it would not be under READ COMMITTED.
  if (/FOR UPDATE/i.test(text)) {
    for (const { seq } of rows) await acquire(db, tx, driver, `${table}#${seq}`);
  }
  return rows.map(({ row }) => ({ ...row }));
}

function clientFor(db: Db, tx: Tx, driver: Driver): Prisma.TransactionClient {
  const raw = (parts: TemplateStringsArray, ...values: unknown[]) =>
    rawStatement(db, tx, driver, parts, values);
  return {
    $executeRaw: raw,
    $queryRaw: raw,
    authGrant: tableApi(db, tx, driver, "AuthGrant"),
    authGrantEvent: tableApi(db, tx, driver, "AuthGrantEvent"),
    authPrincipal: tableApi(db, tx, driver, "AuthPrincipal"),
    authPrincipalAccount: tableApi(db, tx, driver, "AuthPrincipalAccount"),
    authBootstrapManifest: tableApi(db, tx, driver, "AuthBootstrapManifest"),
    webAuthnCredential: tableApi(db, tx, driver, "WebAuthnCredential"),
    securityAuditEvent: tableApi(db, tx, driver, "SecurityAuditEvent"),
  } as unknown as Prisma.TransactionClient;
}

async function runTx<T>(
  db: Db,
  driver: Driver,
  tx: Tx,
  body: (client: Prisma.TransactionClient) => Promise<T>,
  onSettle?: () => void,
): Promise<T> {
  try {
    const value = await body(clientFor(db, tx, driver));
    commit(db, tx);
    return value;
  } catch (error) {
    // A rolled-back transaction leaves the committed tables untouched.
    throw error;
  } finally {
    release(db, tx, driver);
    onSettle?.();
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function manifestRow(content: BootstrapManifestContent): Row {
  const manifestDigest = bootstrapManifestDigest(content);
  const approvalDigest = bootstrapApprovalDigest({
    environment: content.environment,
    revision: content.revision,
    manifestDigest,
  });
  return {
    id: MANIFEST_ID,
    environment: content.environment,
    revision: content.revision,
    manifestDigest,
    // The column is JSON, so the stored value is what a round trip returns.
    content: JSON.parse(JSON.stringify(content)),
    approvalOneDigest: approvalDigest,
    approvalOneRoot: ROOT_ONE.keyId,
    approvalTwoDigest: approvalDigest,
    approvalTwoRoot: ROOT_TWO.keyId,
    approvedAt: APPROVED_AT,
    activatedAt: null,
    supersededAt: null,
  };
}

/** One governed identity that the manifest adds a brand new capability to. */
function racingContent(): BootstrapManifestContent {
  return {
    environment: ENVIRONMENT,
    revision: 1,
    rpId: RP_ID,
    origins: ORIGINS,
    principals: [
      {
        displayName: "Synthetic operator",
        accounts: [ACCOUNT],
        credentials: [
          {
            accountId: ACCOUNT,
            credentialId: CREDENTIAL_ID,
            publicKeyDigest: publicKeyDigest(PUBLIC_KEY),
            rpId: RP_ID,
            environment: ENVIRONMENT,
          },
        ],
        capabilities: [{ capability: CAPABILITY, expiresAt: null }],
      },
    ],
  };
}

/**
 * Two identities where the second one's credential was revoked between proposal
 * and activation, so activation fails only after it has already written a grant
 * for the first.
 */
function failingContent(): BootstrapManifestContent {
  return {
    environment: ENVIRONMENT,
    revision: 1,
    rpId: RP_ID,
    origins: ORIGINS,
    principals: [
      {
        displayName: "Synthetic operator",
        accounts: [ACCOUNT],
        credentials: [
          {
            accountId: ACCOUNT,
            credentialId: CREDENTIAL_ID,
            publicKeyDigest: publicKeyDigest(PUBLIC_KEY),
            rpId: RP_ID,
            environment: ENVIRONMENT,
          },
        ],
        capabilities: [{ capability: CAPABILITY, expiresAt: null }],
      },
      {
        displayName: "Synthetic second operator",
        accounts: ["account-synthetic-two"],
        credentials: [
          {
            accountId: "account-synthetic-two",
            credentialId: "Y3JlZGVudGlhbC1yZXZva2Vk",
            publicKeyDigest: publicKeyDigest("cmV2b2tlZC1wdWJsaWMta2V5"),
            rpId: RP_ID,
            environment: ENVIRONMENT,
          },
        ],
        capabilities: [{ capability: "ORDER_ADMINISTRATION", expiresAt: null }],
      },
    ],
  };
}

function seed(
  db: Db,
  content: BootstrapManifestContent,
  revokedSecondCredential = false,
  seededGrant = false,
): void {
  const insert = (table: TableName, row: Row) => {
    const seq = db.sequence;
    db.sequence += 1;
    db.shared[table].set(seq, row);
  };

  insert("User", { id: ACCOUNT });
  insert("User", { id: "account-synthetic-two" });
  insert("AuthPrincipal", { id: PRINCIPAL, displayName: "Synthetic operator", createdAt: APPROVED_AT });
  insert("AuthPrincipalAccount", {
    id: "binding-synthetic",
    principalId: PRINCIPAL,
    accountId: ACCOUNT,
    manifestId: "manifest-synthetic-0",
    boundAt: APPROVED_AT,
  });
  insert("WebAuthnCredential", {
    id: "credential-record-synthetic",
    credentialId: CREDENTIAL_ID,
    userId: ACCOUNT,
    publicKey: PUBLIC_KEY,
    rpId: RP_ID,
    environment: ENVIRONMENT,
    status: "ACTIVE",
    revokedAt: null,
    manifestId: null,
    activatedAt: APPROVED_AT,
  });
  insert("WebAuthnCredential", {
    id: "credential-record-revoked",
    credentialId: "Y3JlZGVudGlhbC1yZXZva2Vk",
    userId: "account-synthetic-two",
    publicKey: "cmV2b2tlZC1wdWJsaWMta2V5",
    rpId: RP_ID,
    environment: ENVIRONMENT,
    status: "ACTIVE",
    revokedAt: revokedSecondCredential ? APPROVED_AT : null,
    manifestId: null,
    activatedAt: APPROVED_AT,
  });
  insert("AuthBootstrapManifest", manifestRow(content));
  // An earlier revision already granted this capability, so activation has to
  // decide whether the capability is held rather than always writing a grant.
  if (seededGrant) {
    insert("AuthGrant", {
      id: "grant-seed-0001",
      principalId: PRINCIPAL,
      capability: CAPABILITY,
      manifestId: "manifest-synthetic-0",
      grantedAt: APPROVED_AT,
      expiresAt: null,
      revokedAt: null,
      revokedReason: null,
    });
  }
  insert("SecurityAuditChainHead", {
    id: `chain-${ENVIRONMENT}`,
    environment: ENVIRONMENT,
    eventCount: 0,
    headDigest: null,
    headEventId: null,
    updatedAt: APPROVED_AT,
  });
}

function revokeInput(): RevokeGrantsInput {
  return {
    environment: ENVIRONMENT,
    principalId: PRINCIPAL,
    capabilities: [CAPABILITY],
    reason: "APPOINTMENT_WITHDRAWN",
    detail: "Synthetic concurrency rehearsal",
    correlationId: "correlation-revocation",
    actorUserId: "operator-synthetic",
    now: NOW,
  };
}

function activeFor(db: Db, capability: AuthCapability): string[] {
  return [...db.shared.AuthGrant.values()]
    .filter(
      (row) =>
        row.principalId === PRINCIPAL && row.capability === capability && row.revokedAt === null,
    )
    .map((row) => String(row.id))
    .sort();
}

function committedRows(db: Db, table: TableName): Row[] {
  return [...db.shared[table].values()];
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

interface Outcome {
  db: Db;
  trace: string[];
  activation: Settled<ActivatedBootstrapManifest>;
  revocation: Settled<RevokedGrant[]>;
  afterRevocation: string[];
  afterActivation: string[];
  final: string[];
  activationTx: Tx;
  revocationTx: Tx;
}

async function runSchedule(
  policy: Policy,
  options: {
    content?: BootstrapManifestContent;
    revokedSecondCredential?: boolean;
    seededGrant?: boolean;
  } = {},
): Promise<Outcome> {
  const content = options.content ?? racingContent();
  const db = createDb();
  seed(db, content, options.revokedSecondCredential ?? false, options.seededGrant ?? false);

  const driver = new Driver(policy);
  const activationTx = beginTx(ACTIVATION);
  const revocationTx = beginTx(REVOCATION);
  const afterRevocation: string[] = [];
  const afterActivation: string[] = [];

  const activationRun = runTx(
    db,
    driver,
    activationTx,
    (client) =>
      activateBootstrapManifest(client, {
        manifestId: MANIFEST_ID,
        correlationId: "correlation-activation",
        now: NOW,
      }),
    () => afterActivation.push(...activeFor(db, CAPABILITY)),
  );
  const revocationRun = runTx(db, driver, revocationTx, (client) =>
    revokePrincipalCapabilities(client, revokeInput()),
  );
  const revocationWatched = revocationRun.then(
    (value) => {
      afterRevocation.push(...activeFor(db, CAPABILITY));
      return value;
    },
    (error: unknown) => {
      afterRevocation.push(...activeFor(db, CAPABILITY));
      throw error;
    },
  );

  const settled = Promise.allSettled([activationRun, revocationWatched]);
  await flush();
  await driver.run();
  const [activationResult, revocationResult] = await settled;

  return {
    db,
    trace: driver.trace,
    activation:
      activationResult.status === "fulfilled"
        ? { ok: true, value: activationResult.value }
        : { ok: false, error: activationResult.reason },
    revocation:
      revocationResult.status === "fulfilled"
        ? { ok: true, value: revocationResult.value }
        : { ok: false, error: revocationResult.reason },
    afterRevocation: afterRevocation.slice(),
    afterActivation: afterActivation.slice(),
    final: activeFor(db, CAPABILITY),
    activationTx,
    revocationTx,
  };
}

function leader(name: string, steps: number): Policy {
  const other = name === ACTIVATION ? REVOCATION : ACTIVATION;
  return (runnable, tick) => {
    if (tick < steps && runnable.includes(name)) return name;
    if (runnable.includes(other)) return other;
    return runnable[0] as string;
  };
}

const POLICIES: Array<{ label: string; policy: Policy }> = [
  { label: "activation always preferred", policy: leader(ACTIVATION, Number.MAX_SAFE_INTEGER) },
  { label: "revocation always preferred", policy: leader(REVOCATION, Number.MAX_SAFE_INTEGER) },
  { label: "strict alternation", policy: (runnable, tick) => runnable[tick % runnable.length] as string },
  ...Array.from({ length: 46 }, (_, index) => ({
    label: `activation leads for ${index} steps`,
    policy: leader(ACTIVATION, index),
  })),
  ...Array.from({ length: 16 }, (_, index) => ({
    label: `revocation leads for ${index} steps`,
    policy: leader(REVOCATION, index),
  })),
];

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code;
}

// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.stubEnv("AUTH_BOOTSTRAP_ROOTS_LOCAL", `${ROOT_ONE.keyId}:${ROOT_ONE.spki},${ROOT_TWO.keyId}:${ROOT_TWO.spki}`);
  vi.stubEnv("WEBAUTHN_RP_ID_LOCAL", RP_ID);
  vi.stubEnv("WEBAUTHN_ORIGINS_LOCAL", ORIGINS.join(","));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("activation versus revocation", () => {
  it("withdraws the grant an activation committed first", async () => {
    const outcome = await runSchedule(leader(ACTIVATION, Number.MAX_SAFE_INTEGER));

    expect(outcome.activation.ok).toBe(true);
    expect(outcome.revocation.ok).toBe(true);
    if (!outcome.activation.ok || !outcome.revocation.ok) return;

    // Activation created exactly one grant and reported it.
    expect(outcome.activation.value.grantedCapabilities).toEqual([
      { principalId: PRINCIPAL, capability: CAPABILITY },
    ]);
    const created = outcome.activation.value.grantedCapabilities.length;
    expect(created).toBe(1);

    // The revocation saw that grant and withdrew it, rather than reporting a
    // success that left it standing.
    expect(outcome.revocation.value).toHaveLength(1);
    expect(outcome.revocation.value[0]?.capability).toBe(CAPABILITY);
    expect(outcome.afterRevocation).toEqual([]);
    expect(outcome.final).toEqual([]);
  });

  it("fails closed when the revocation runs before the activation has granted anything", async () => {
    const outcome = await runSchedule(leader(REVOCATION, Number.MAX_SAFE_INTEGER));

    expect(outcome.revocation.ok).toBe(false);
    if (outcome.revocation.ok) return;
    expect(errorCode(outcome.revocation.error)).toBe("GRANT_NOT_ACTIVE");
    expect((outcome.revocation.error as { status?: number }).status).toBe(409);

    // A revocation that would do nothing must not be recorded as a success: no
    // REVOKED history row and no REVOCATION audit event may be committed. The
    // activation's own GRANTED row is a different operation and is expected.
    expect(
      committedRows(outcome.db, "AuthGrantEvent").filter((row) => row.action === "REVOKED"),
    ).toHaveLength(0);
    expect(
      committedRows(outcome.db, "SecurityAuditEvent").filter(
        (row) => row.category === "REVOCATION",
      ),
    ).toHaveLength(0);
    expect(
      committedRows(outcome.db, "AuthGrant").filter((row) => row.revokedAt !== null),
    ).toHaveLength(0);

    // The activation then proceeds against the post-revocation state and grants
    // the capability deliberately, which is a separate authority-bearing act.
    expect(outcome.activation.ok).toBe(true);
    expect(outcome.final).toHaveLength(1);
  });

  it("never reports success while an active grant survives, under any interleaving", async () => {
    const problems: string[] = [];

    for (const seededGrant of [false, true]) {
      const scenario = seededGrant ? "pre-existing grant" : "fresh grant";
      for (const { label, policy } of POLICIES) {
        const outcome = await runSchedule(policy, { seededGrant });

        if (outcome.revocation.ok) {
          if (outcome.afterRevocation.length !== 0) {
            problems.push(
              `${scenario} / ${label}: revocation reported success while ${outcome.afterRevocation.join(", ")} was still active`,
            );
          }
          for (const entry of outcome.revocation.value) {
            const row = committedRows(outcome.db, "AuthGrant").find(
              (candidate) => candidate.id === entry.grantId,
            );
            if (!row || row.revokedAt === null) {
              problems.push(
                `${scenario} / ${label}: revocation claimed ${entry.grantId} but it is still active`,
              );
            }
          }
        } else if (errorCode(outcome.revocation.error) !== "GRANT_NOT_ACTIVE") {
          problems.push(
            `${scenario} / ${label}: unexpected revocation failure ${String(outcome.revocation.error)}`,
          );
        }

        // The single active slot per (principal, capability) must survive the race.
        if (outcome.final.length > 1) {
          problems.push(`${scenario} / ${label}: ${outcome.final.length} active grants for one capability`);
        }
      }
    }

    expect(problems).toEqual([]);
  });

  it("never activates a manifest whose declared capability it does not hold at its own commit", async () => {
    // The second half of the same claim. Activation reads the grant set under the
    // principal lock and then decides whether to write a grant. Without that lock
    // a concurrent revocation can withdraw the capability between the read and
    // the commit, leaving a manifest that reports itself activated while the
    // authority it declares is not held.
    const problems: string[] = [];

    for (const { label, policy } of POLICIES) {
      const outcome = await runSchedule(policy, { seededGrant: true });

      if (!outcome.activation.ok) {
        problems.push(`${label}: activation failed with ${String(outcome.activation.error)}`);
        continue;
      }
      if (outcome.afterActivation.length === 0) {
        problems.push(
          `${label}: activation reported success but the declared capability was not held at its commit`,
        );
      }
      // Whatever it decided, it must not have created a second grant for a
      // capability that was already active when it read the grant set.
      const created = outcome.activation.value.grantedCapabilities.length;
      if (created > 0 && outcome.afterActivation.length !== 1) {
        problems.push(`${label}: activation created ${created} grants but ${outcome.afterActivation.length} are active`);
      }
    }

    expect(problems).toEqual([]);
  });

  it("holds the principal row lock across every grant read and write on both sides", async () => {
    const problems: string[] = [];

    for (const seededGrant of [false, true]) {
      const scenario = seededGrant ? "pre-existing grant" : "fresh grant";
      for (const { label, policy } of POLICIES) {
        const outcome = await runSchedule(policy, { seededGrant });
        const holdsPrincipal = (locks: string[]) =>
          locks.some((key) => key.startsWith("AuthPrincipal#"));

        for (const entry of outcome.revocationTx.opLog) {
          if (!/^AuthGrant\.(findMany|updateMany)$/.test(entry.label)) continue;
          if (!holdsPrincipal(entry.locks)) {
            problems.push(`${scenario} / ${label}: revocation ${entry.label} ran without the principal lock`);
          }
        }
        for (const entry of outcome.activationTx.opLog) {
          if (!/^AuthGrant\.(create|findFirst|findMany)$/.test(entry.label)) continue;
          if (!holdsPrincipal(entry.locks)) {
            problems.push(`${scenario} / ${label}: activation ${entry.label} ran without the principal lock`);
          }
        }
      }
    }

    expect(problems).toEqual([]);
  });

  it("serializes on the supported proposal key and never on the pinned ceremony key", async () => {
    const outcome = await runSchedule(leader(ACTIVATION, Number.MAX_SAFE_INTEGER));

    const statements = [...outcome.activationTx.statements, ...outcome.revocationTx.statements];
    expect(statements.join("\n")).not.toContain("741022");
    expect(outcome.revocationTx.statements.join("\n")).toContain("pg_advisory_xact_lock(741021");
    // Activation does not take that key at all; the row locks are what serialize
    // the two paths against each other.
    expect(outcome.activationTx.statements.join("\n")).not.toContain("pg_advisory_xact_lock(741021");
    expect(
      outcome.activationTx.statements.some(
        (statement) => statement.includes('"AuthPrincipal"') && statement.includes("FOR UPDATE"),
      ),
    ).toBe(true);
  });

  it("rolls an activation back completely when a later binding fails", async () => {
    const outcome = await runSchedule(leader(ACTIVATION, Number.MAX_SAFE_INTEGER), {
      content: failingContent(),
      revokedSecondCredential: true,
    });

    expect(outcome.activation.ok).toBe(false);
    if (outcome.activation.ok) return;
    expect(errorCode(outcome.activation.error)).toBe("CREDENTIAL_REVOKED");

    // The grant the first binding had already written must not survive.
    expect(outcome.final).toEqual([]);
    expect(committedRows(outcome.db, "AuthGrant")).toHaveLength(0);
    expect(committedRows(outcome.db, "AuthGrantEvent")).toHaveLength(0);
    // Nor may any of its evidence survive.
    expect(committedRows(outcome.db, "SecurityAuditEvent")).toHaveLength(0);
    // Nor may the manifest be marked activated.
    const manifest = committedRows(outcome.db, "AuthBootstrapManifest")[0];
    expect(manifest?.activatedAt).toBeNull();

    // The revocation then finds nothing and refuses rather than reporting success.
    expect(outcome.revocation.ok).toBe(false);
    expect(errorCode((outcome.revocation as { error: unknown }).error)).toBe("GRANT_NOT_ACTIVE");
  });

  it("reaches both serial orders and an interleaved order", async () => {
    const activationFirst = await runSchedule(leader(ACTIVATION, Number.MAX_SAFE_INTEGER));
    const revocationFirst = await runSchedule(leader(REVOCATION, Number.MAX_SAFE_INTEGER));
    const interleaved = await runSchedule((runnable, tick) => runnable[tick % runnable.length] as string);

    expect(activationFirst.revocation.ok).toBe(true);
    expect(revocationFirst.revocation.ok).toBe(false);
    // The alternating schedule genuinely interleaves the two transactions.
    const switches = interleaved.trace.filter((name, index) => index > 0 && name !== interleaved.trace[index - 1]).length;
    expect(switches).toBeGreaterThan(2);
  });
});
