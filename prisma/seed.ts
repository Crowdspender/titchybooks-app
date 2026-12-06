import "dotenv/config";
import { randomUUID } from "crypto";
import { resolve } from "path";
import { pathToFileURL } from "url";
import { PrismaClient } from "@prisma/client";
import { hashSync } from "bcryptjs";
import { recordSecurityAuditEvent } from "../src/lib/auth/audit";
import { resolveAuthEnvironment } from "../src/lib/auth/environment";
import {
  DEFAULT_CURRENCY_RATES,
  DEFAULT_PRICE_TIERS,
  DEFAULT_SHIPPING_TABLE,
  DEFAULT_WEIGHT_PER_BOOK_GRAMS,
  ZONES,
  type ShippingBand,
  type Zone,
} from "../src/lib/pricing/constants";
import { configuredWeightCaps } from "../src/lib/pricing/shipping";
import { seedTemplates } from "./seed-templates";

export const prisma = new PrismaClient();

/**
 * The seed creates one ordinary account and nothing else.
 *
 * `role: "ADMIN"` is necessary for the existing administrative routes and is
 * never sufficient for a governed one. Governed authority needs all of: an
 * `AuthPrincipalAccount` binding, `AuthGrant` rows for the action's
 * capabilities, an ACTIVE `WebAuthnCredential`, and a fresh `AuthElevation` —
 * and every one of those is reachable only through the bootstrap manifest
 * ceremony, which requires two independent approvals under externally governed
 * public roots that neither ADMIN nor a request payload can choose.
 *
 * So this function writes none of them, and then asserts that the account it
 * just created holds none of them either. A future change that starts writing
 * governed authority from a seeded password therefore fails here instead of
 * silently granting privilege. The assertion deliberately covers only the row
 * this run created: an account that already exists may legitimately hold
 * authority granted through the ceremony, and the seed must neither create nor
 * disturb it.
 *
 * The environment must be declared because this is an email writer and every
 * email writer is audited. `resolveAuthEnvironment` returns null rather than
 * guessing, and a seed is an operator action that no customer is waiting on, so
 * refusing is safe where it would not be for registration.
 */
export async function seedAdmin() {
  const environment = resolveAuthEnvironment();
  if (!environment) {
    throw new Error(
      "AUTH_ENVIRONMENT is not set to LOCAL, PREVIEW or PRODUCTION. Refusing to seed: " +
        "this run writes an email address, every email writer is audited, and an " +
        "undeclared environment may not borrow another environment's configuration.",
    );
  }

  const email = process.env.ADMIN_EMAIL || "admin@titchybooks.com";

  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    console.log(`Admin user already exists: ${email}`);
    return;
  }

  // No default password: an accidentally-seeded admin with a known password
  // is a full compromise. Set ADMIN_PASSWORD before seeding a NEW admin;
  // re-runs with an existing admin stay password-free.
  const password = process.env.ADMIN_PASSWORD;
  if (!password) {
    throw new Error(
      "ADMIN_PASSWORD is not set. Refusing to seed an admin account with a default password.",
    );
  }

  const passwordHash = hashSync(password, 12);
  const correlationId = randomUUID();

  await prisma.$transaction(async (tx) => {
    const created = await tx.user.create({
      data: {
        email,
        passwordHash,
        name: "Admin",
        role: "ADMIN",
      },
      select: { id: true, emailRevision: true },
    });

    const bindings = await tx.authPrincipalAccount.count({
      where: { accountId: created.id },
    });
    const credentials = await tx.webAuthnCredential.count({
      where: { userId: created.id },
    });
    const elevations = await tx.authElevation.count({
      where: { userId: created.id },
    });
    const sessions = await tx.authSession.count({
      where: { userId: created.id },
    });
    if (bindings !== 0 || credentials !== 0 || elevations !== 0 || sessions !== 0) {
      // Thrown inside the transaction, so the account is rolled back too.
      throw new Error(
        "Refusing to seed: the created account unexpectedly holds governed authority " +
          `(bindings=${bindings}, credentials=${credentials}, elevations=${elevations}, ` +
          `sessions=${sessions}). A seeded password or ADMIN role must never establish it.`,
      );
    }

    // Committed with the write it describes. `emailVerifiedAt` stays null: no
    // seeding path verifies an address, and the audit records that the address
    // was set and remains unverified. The address itself is never evidence —
    // the minimiser drops such keys anyway, so it is not offered.
    await recordSecurityAuditEvent(tx, {
      environment,
      category: "EMAIL_VERIFICATION",
      outcome: "ALLOWED",
      action: "EMAIL_ADDRESS_SET",
      scope: "prisma/seed",
      subjectUserId: created.id,
      correlationId,
      resultCode: "SEEDED_UNVERIFIED",
      evidence: { revision: created.emailRevision, verified: false, writer: "seed" },
    });
  });

  console.log(`Admin user created: ${email}`);
  console.log(
    "This account holds no governed capability. Privileged authority is granted only " +
      "through the bootstrap manifest ceremony.",
  );
}

async function seedPricingConfig() {
  const existing = await prisma.pricingConfig.findUnique({
    where: { id: "default" },
  });
  if (existing) {
    console.log("Pricing config already exists (version " + existing.version + ")");
    return;
  }

  const shippingTable = Object.fromEntries(
    ZONES.map((zone) => [
      zone,
      DEFAULT_SHIPPING_TABLE[zone].map((band) => ({ ...band })),
    ])
  ) as Record<Zone, ShippingBand[]>;

  await prisma.pricingConfig.create({
    data: {
      id: "default",
      version: 1,
      weightPerBookGrams: DEFAULT_WEIGHT_PER_BOOK_GRAMS,
      handlingFixedHuf: 0,
      handlingPercent: 0,
      enabledZones: JSON.stringify([...ZONES]),
      weightBands: JSON.stringify(configuredWeightCaps(shippingTable)),
      shippingTable: JSON.stringify(shippingTable),
      priceTiers: JSON.stringify(DEFAULT_PRICE_TIERS.map((t) => ({ ...t }))),
      currencyRates: JSON.stringify({ ...DEFAULT_CURRENCY_RATES }),
    },
  });
  console.log("Default pricing config created");
}

async function main() {
  await seedAdmin();
  await seedPricingConfig();

  // Starter templates need an owner. They are matched by `managedKey`, so this
  // re-seeds only the recipes the seed owns and leaves admin-authored
  // templates untouched.
  const admin = await prisma.user.findFirst({
    where: { role: "ADMIN" },
    select: { id: true },
  });
  if (!admin) {
    console.log("No admin user found – skipping template seeding");
    return;
  }

  await seedTemplates(prisma, admin.id);
}

// `prisma db seed` runs `npx tsx prisma/seed.ts`, so argv[1] is this file. The
// guard keeps the module importable — the governed-authority invariant in
// seedAdmin is covered by an integration test that must be able to call it
// without also seeding pricing configuration and starter templates.
const invokedDirectly =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  main()
    .catch((e) => {
      console.error(e);
      process.exit(1);
    })
    .finally(() => prisma.$disconnect());
}
