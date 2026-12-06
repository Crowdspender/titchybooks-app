import type { Prisma } from "@prisma/client";

// Coordinated-write handshake.
//
// New code and schema must never independently serve mismatched writes. The
// application declares the protocol it implements inside the transaction that
// performs a protected write; the database refuses a protected write that does
// not declare a matching protocol (see
// 20270104100000_auth_recovery_verification_continuity_enforcement).
//
// An application that predates this contract declares nothing and is therefore
// refused by SQL, which is what makes a partially deployed candidate fail
// closed instead of silently accepting writes it cannot validate.

/**
 * The commerce protocol version this build implements. It must equal the
 * "SchemaProtocol"."version" row installed by the enforcement migration.
 */
export const REQUIRED_COMMERCE_PROTOCOL = 2;

export class CommerceProtocolMismatchError extends Error {
  readonly code = "COMMERCE_PROTOCOL_MISMATCH";
  readonly status = 503;

  constructor(
    readonly required: number,
    readonly installed: number | null,
  ) {
    super(
      installed === null
        ? "The commerce schema protocol row is missing; protected writes are refused."
        : `Application commerce protocol ${required} does not match installed schema protocol ${installed}.`,
    );
    this.name = "CommerceProtocolMismatchError";
  }
}

/**
 * Reads the installed protocol version. Returns null when the row is absent,
 * which is itself a refusal condition rather than a default.
 */
export async function readInstalledCommerceProtocol(
  tx: Prisma.TransactionClient,
): Promise<number | null> {
  const rows = await tx.$queryRaw<Array<{ version: number }>>`
    SELECT "version" FROM "SchemaProtocol" WHERE "id" = 'commerce'
  `;
  const row = rows[0];
  return row && Number.isInteger(row.version) ? row.version : null;
}

/**
 * Refuses to continue when the schema does not implement the protocol this
 * build requires. Call before any protected side effect, not after.
 */
export async function assertCommerceProtocol(tx: Prisma.TransactionClient): Promise<void> {
  const installed = await readInstalledCommerceProtocol(tx);
  if (installed !== REQUIRED_COMMERCE_PROTOCOL) {
    throw new CommerceProtocolMismatchError(REQUIRED_COMMERCE_PROTOCOL, installed);
  }
}

/**
 * Declares this build's protocol to the database for the remainder of the
 * current transaction, so SQL-side guards can reject a mismatched writer.
 *
 * `set_config(..., true)` is transaction-local: it never leaks into a pooled
 * connection's next borrower.
 */
export async function declareCommerceProtocol(tx: Prisma.TransactionClient): Promise<void> {
  await assertCommerceProtocol(tx);
  await tx.$executeRaw`SELECT set_config('app.commerce_protocol', ${String(
    REQUIRED_COMMERCE_PROTOCOL,
  )}, true)`;
}
