-- CreateEnum
CREATE TYPE "AuthEnvironment" AS ENUM ('LOCAL', 'PREVIEW', 'PRODUCTION');

-- CreateEnum
CREATE TYPE "AuthChallengePurpose" AS ENUM ('ENROLLMENT', 'ELEVATION', 'PASSWORD_CHANGE', 'RECOVERY_SUBJECT_PROOF', 'RECOVERY_APPROVAL');

-- CreateEnum
CREATE TYPE "WebAuthnEnrollmentStatus" AS ENUM ('PENDING', 'ACTIVE', 'REVOKED');

-- CreateEnum
CREATE TYPE "AuthCapability" AS ENUM ('ACCOUNT_RECOVERY_APPROVAL', 'FACTOR_REPLACEMENT_APPROVAL', 'INCIDENT_OWNER_APPROVAL', 'INCIDENT_SECURITY_APPROVAL', 'FINANCIAL_APPROVAL', 'FINANCIAL_EXECUTION', 'PRICING_MANAGE', 'PRICING_APPROVE', 'ORDER_ADMINISTRATION', 'AUDIT_ACCESS');

-- CreateEnum
CREATE TYPE "AuthRecoveryOperation" AS ENUM ('PRIVILEGED_PASSWORD_RESET', 'FACTOR_REPLACEMENT', 'INCIDENT_RECOVERY');

-- CreateEnum
CREATE TYPE "AuthRecoveryStatus" AS ENUM ('REQUESTED', 'SUBJECT_PROVED', 'AWAITING_APPROVALS', 'READY', 'EXECUTED', 'REAUTH_REQUIRED', 'CLOSED', 'REJECTED', 'CANCELLED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "SecurityAuditCategory" AS ENUM ('AUTHENTICATION', 'ENROLLMENT', 'GRANT', 'RECOVERY', 'APPROVAL', 'REVOCATION', 'PRIVILEGED_ADMISSION', 'PRIVILEGED_DENIAL', 'DISPATCH_OUTCOME', 'EMAIL_VERIFICATION');

-- CreateEnum
CREATE TYPE "SecurityAuditOutcome" AS ENUM ('ALLOWED', 'DENIED', 'FAILED');

-- AlterTable
ALTER TABLE "CheckoutQuote" ADD COLUMN     "evidenceSchemaVersion" INTEGER;

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "authRecoveryEpoch" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "emailRevision" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "emailVerifiedAt" TIMESTAMPTZ(3),
ADD COLUMN     "emailVerifiedRevision" INTEGER;

-- CreateTable
CREATE TABLE "AuthPrincipal" (
    "id" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AuthPrincipal_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuthPrincipalAccount" (
    "principalId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "manifestId" TEXT,
    "boundAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuthPrincipalAccount_pkey" PRIMARY KEY ("principalId","accountId")
);

-- CreateTable
CREATE TABLE "AuthSession" (
    "id" TEXT NOT NULL,
    "identityHash" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "authenticatedAt" TIMESTAMPTZ(3) NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "passwordEpoch" INTEGER NOT NULL,
    "sessionEpoch" INTEGER NOT NULL,
    "recoveryEpoch" INTEGER NOT NULL,
    "privileged" BOOLEAN NOT NULL DEFAULT false,
    "revokedAt" TIMESTAMPTZ(3),
    "revokedReason" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuthSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WebAuthnCredential" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "credentialId" TEXT NOT NULL,
    "publicKey" TEXT NOT NULL,
    "counter" INTEGER NOT NULL DEFAULT 0,
    "deviceType" TEXT NOT NULL,
    "backedUp" BOOLEAN NOT NULL DEFAULT false,
    "transports" TEXT[],
    "rpId" TEXT NOT NULL,
    "environment" "AuthEnvironment" NOT NULL,
    "userHandle" TEXT NOT NULL,
    "aaguid" TEXT,
    "attestationFormat" TEXT,
    "status" "WebAuthnEnrollmentStatus" NOT NULL DEFAULT 'PENDING',
    "manifestId" TEXT,
    "enrolledAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "activatedAt" TIMESTAMPTZ(3),
    "lastUsedAt" TIMESTAMPTZ(3),
    "revokedAt" TIMESTAMPTZ(3),
    "revokedReason" TEXT,

    CONSTRAINT "WebAuthnCredential_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WebAuthnChallenge" (
    "id" TEXT NOT NULL,
    "challenge" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "sessionId" TEXT,
    "purpose" "AuthChallengePurpose" NOT NULL,
    "environment" "AuthEnvironment" NOT NULL,
    "rpId" TEXT NOT NULL,
    "actionDigest" TEXT,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "consumedAt" TIMESTAMPTZ(3),
    "supersededAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WebAuthnChallenge_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuthElevation" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "credentialId" TEXT NOT NULL,
    "issuedAt" TIMESTAMPTZ(3) NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "passwordEpoch" INTEGER NOT NULL,
    "sessionEpoch" INTEGER NOT NULL,
    "recoveryEpoch" INTEGER NOT NULL,
    "revokedAt" TIMESTAMPTZ(3),
    "revokedReason" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuthElevation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuthBootstrapManifest" (
    "id" TEXT NOT NULL,
    "environment" "AuthEnvironment" NOT NULL,
    "revision" INTEGER NOT NULL,
    "manifestDigest" TEXT NOT NULL,
    "content" JSONB NOT NULL,
    "approvalOneDigest" TEXT NOT NULL,
    "approvalOneRoot" TEXT,
    "approvalTwoDigest" TEXT NOT NULL,
    "approvalTwoRoot" TEXT,
    "approvedAt" TIMESTAMPTZ(3),
    "activatedAt" TIMESTAMPTZ(3),
    "supersededAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuthBootstrapManifest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuthGrant" (
    "id" TEXT NOT NULL,
    "principalId" TEXT NOT NULL,
    "capability" "AuthCapability" NOT NULL,
    "manifestId" TEXT,
    "grantedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3),
    "revokedAt" TIMESTAMPTZ(3),
    "revokedReason" TEXT,

    CONSTRAINT "AuthGrant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuthGrantEvent" (
    "id" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "actorId" TEXT,
    "manifestId" TEXT,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuthGrantEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuthRecoveryRequest" (
    "id" TEXT NOT NULL,
    "subjectUserId" TEXT NOT NULL,
    "subjectPrincipalId" TEXT,
    "operation" "AuthRecoveryOperation" NOT NULL,
    "status" "AuthRecoveryStatus" NOT NULL DEFAULT 'REQUESTED',
    "requestDigest" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "requiresIncidentAuthority" BOOLEAN NOT NULL DEFAULT false,
    "candidateCredentialId" TEXT,
    "candidatePublicKey" TEXT,
    "candidateRpId" TEXT,
    "candidateEnvironment" "AuthEnvironment",
    "subjectProofChallengeId" TEXT,
    "subjectProvedAt" TIMESTAMPTZ(3),
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "executedAt" TIMESTAMPTZ(3),
    "closedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AuthRecoveryRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuthRecoveryApproval" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "requestRevision" INTEGER NOT NULL,
    "requestDigest" TEXT NOT NULL,
    "approverPrincipalId" TEXT NOT NULL,
    "approverUserId" TEXT NOT NULL,
    "capability" "AuthCapability" NOT NULL,
    "proofChallengeId" TEXT NOT NULL,
    "proofExpiresAt" TIMESTAMPTZ(3) NOT NULL,
    "evidenceReference" TEXT NOT NULL,
    "consumedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuthRecoveryApproval_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SecurityAuditEvent" (
    "id" TEXT NOT NULL,
    "environment" "AuthEnvironment" NOT NULL,
    "category" "SecurityAuditCategory" NOT NULL,
    "outcome" "SecurityAuditOutcome" NOT NULL,
    "action" TEXT NOT NULL,
    "scope" TEXT,
    "actorUserId" TEXT,
    "actorPrincipalId" TEXT,
    "subjectUserId" TEXT,
    "correlationId" TEXT NOT NULL,
    "resultCode" TEXT NOT NULL,
    "evidence" JSONB,
    "previousDigest" TEXT,
    "digest" TEXT NOT NULL,
    "occurredAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SecurityAuditEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SecurityAuditChainHead" (
    "environment" "AuthEnvironment" NOT NULL,
    "headEventId" TEXT,
    "headDigest" TEXT,
    "eventCount" BIGINT NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "SecurityAuditChainHead_pkey" PRIMARY KEY ("environment")
);

-- CreateTable
CREATE TABLE "EmailVerificationToken" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "emailRevision" INTEGER NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "consumedAt" TIMESTAMPTZ(3),
    "invalidatedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailVerificationToken_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PricingDependencyEvent" (
    "id" TEXT NOT NULL,
    "dependencyKey" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "previousEventId" TEXT,
    "contentDigest" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "profileId" TEXT,
    "versionId" TEXT,
    "actorId" TEXT,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PricingDependencyEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PricingDependencyState" (
    "dependencyKey" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "eventId" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PricingDependencyState_pkey" PRIMARY KEY ("dependencyKey","scope")
);

-- CreateTable
CREATE TABLE "CheckoutQuoteDependency" (
    "id" TEXT NOT NULL,
    "quoteId" TEXT NOT NULL,
    "dependencyKey" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "contentDigest" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CheckoutQuoteDependency_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SchemaProtocol" (
    "id" TEXT NOT NULL DEFAULT 'commerce',
    "version" INTEGER NOT NULL,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "SchemaProtocol_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AuthPrincipal_displayName_idx" ON "AuthPrincipal"("displayName");

-- CreateIndex
CREATE UNIQUE INDEX "AuthPrincipalAccount_accountId_key" ON "AuthPrincipalAccount"("accountId");

-- CreateIndex
CREATE INDEX "AuthPrincipalAccount_manifestId_idx" ON "AuthPrincipalAccount"("manifestId");

-- CreateIndex
CREATE UNIQUE INDEX "AuthSession_identityHash_key" ON "AuthSession"("identityHash");

-- CreateIndex
CREATE INDEX "AuthSession_userId_revokedAt_idx" ON "AuthSession"("userId", "revokedAt");

-- CreateIndex
CREATE INDEX "AuthSession_expiresAt_idx" ON "AuthSession"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "WebAuthnCredential_credentialId_key" ON "WebAuthnCredential"("credentialId");

-- CreateIndex
CREATE INDEX "WebAuthnCredential_userId_status_idx" ON "WebAuthnCredential"("userId", "status");

-- CreateIndex
CREATE INDEX "WebAuthnCredential_userId_environment_idx" ON "WebAuthnCredential"("userId", "environment");

-- CreateIndex
CREATE INDEX "WebAuthnCredential_manifestId_idx" ON "WebAuthnCredential"("manifestId");

-- CreateIndex
CREATE UNIQUE INDEX "WebAuthnChallenge_challenge_key" ON "WebAuthnChallenge"("challenge");

-- CreateIndex
CREATE INDEX "WebAuthnChallenge_userId_purpose_expiresAt_idx" ON "WebAuthnChallenge"("userId", "purpose", "expiresAt");

-- CreateIndex
CREATE INDEX "WebAuthnChallenge_sessionId_purpose_idx" ON "WebAuthnChallenge"("sessionId", "purpose");

-- CreateIndex
CREATE INDEX "AuthElevation_userId_sessionId_expiresAt_idx" ON "AuthElevation"("userId", "sessionId", "expiresAt");

-- CreateIndex
CREATE INDEX "AuthElevation_credentialId_idx" ON "AuthElevation"("credentialId");

-- CreateIndex
CREATE INDEX "AuthBootstrapManifest_environment_activatedAt_idx" ON "AuthBootstrapManifest"("environment", "activatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "AuthBootstrapManifest_environment_revision_key" ON "AuthBootstrapManifest"("environment", "revision");

-- CreateIndex
CREATE INDEX "AuthGrant_principalId_capability_idx" ON "AuthGrant"("principalId", "capability");

-- CreateIndex
CREATE INDEX "AuthGrant_capability_revokedAt_idx" ON "AuthGrant"("capability", "revokedAt");

-- CreateIndex
CREATE INDEX "AuthGrantEvent_grantId_createdAt_idx" ON "AuthGrantEvent"("grantId", "createdAt");

-- CreateIndex
CREATE INDEX "AuthGrantEvent_actorId_createdAt_idx" ON "AuthGrantEvent"("actorId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AuthRecoveryRequest_subjectProofChallengeId_key" ON "AuthRecoveryRequest"("subjectProofChallengeId");

-- CreateIndex
CREATE INDEX "AuthRecoveryRequest_subjectUserId_status_idx" ON "AuthRecoveryRequest"("subjectUserId", "status");

-- CreateIndex
CREATE INDEX "AuthRecoveryRequest_status_expiresAt_idx" ON "AuthRecoveryRequest"("status", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "AuthRecoveryApproval_proofChallengeId_key" ON "AuthRecoveryApproval"("proofChallengeId");

-- CreateIndex
CREATE INDEX "AuthRecoveryApproval_requestId_consumedAt_idx" ON "AuthRecoveryApproval"("requestId", "consumedAt");

-- CreateIndex
CREATE INDEX "AuthRecoveryApproval_approverUserId_createdAt_idx" ON "AuthRecoveryApproval"("approverUserId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AuthRecoveryApproval_requestId_approverPrincipalId_capabili_key" ON "AuthRecoveryApproval"("requestId", "approverPrincipalId", "capability");

-- CreateIndex
CREATE INDEX "SecurityAuditEvent_category_occurredAt_idx" ON "SecurityAuditEvent"("category", "occurredAt");

-- CreateIndex
CREATE INDEX "SecurityAuditEvent_correlationId_idx" ON "SecurityAuditEvent"("correlationId");

-- CreateIndex
CREATE INDEX "SecurityAuditEvent_actorUserId_occurredAt_idx" ON "SecurityAuditEvent"("actorUserId", "occurredAt");

-- CreateIndex
CREATE INDEX "SecurityAuditEvent_subjectUserId_occurredAt_idx" ON "SecurityAuditEvent"("subjectUserId", "occurredAt");

-- CreateIndex
CREATE UNIQUE INDEX "EmailVerificationToken_tokenHash_key" ON "EmailVerificationToken"("tokenHash");

-- CreateIndex
CREATE INDEX "EmailVerificationToken_userId_emailRevision_idx" ON "EmailVerificationToken"("userId", "emailRevision");

-- CreateIndex
CREATE INDEX "EmailVerificationToken_expiresAt_idx" ON "EmailVerificationToken"("expiresAt");

-- CreateIndex
CREATE INDEX "PricingDependencyEvent_dependencyKey_scope_createdAt_idx" ON "PricingDependencyEvent"("dependencyKey", "scope", "createdAt");

-- CreateIndex
CREATE INDEX "PricingDependencyEvent_previousEventId_idx" ON "PricingDependencyEvent"("previousEventId");

-- CreateIndex
CREATE UNIQUE INDEX "PricingDependencyEvent_dependencyKey_scope_generation_key" ON "PricingDependencyEvent"("dependencyKey", "scope", "generation");

-- CreateIndex
CREATE UNIQUE INDEX "PricingDependencyState_eventId_key" ON "PricingDependencyState"("eventId");

-- CreateIndex
CREATE INDEX "PricingDependencyState_scope_dependencyKey_idx" ON "PricingDependencyState"("scope", "dependencyKey");

-- CreateIndex
CREATE INDEX "CheckoutQuoteDependency_dependencyKey_scope_idx" ON "CheckoutQuoteDependency"("dependencyKey", "scope");

-- CreateIndex
CREATE UNIQUE INDEX "CheckoutQuoteDependency_quoteId_dependencyKey_scope_key" ON "CheckoutQuoteDependency"("quoteId", "dependencyKey", "scope");

-- AddForeignKey
ALTER TABLE "AuthPrincipalAccount" ADD CONSTRAINT "AuthPrincipalAccount_principalId_fkey" FOREIGN KEY ("principalId") REFERENCES "AuthPrincipal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthPrincipalAccount" ADD CONSTRAINT "AuthPrincipalAccount_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthPrincipalAccount" ADD CONSTRAINT "AuthPrincipalAccount_manifestId_fkey" FOREIGN KEY ("manifestId") REFERENCES "AuthBootstrapManifest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthSession" ADD CONSTRAINT "AuthSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WebAuthnCredential" ADD CONSTRAINT "WebAuthnCredential_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WebAuthnCredential" ADD CONSTRAINT "WebAuthnCredential_manifestId_fkey" FOREIGN KEY ("manifestId") REFERENCES "AuthBootstrapManifest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WebAuthnChallenge" ADD CONSTRAINT "WebAuthnChallenge_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WebAuthnChallenge" ADD CONSTRAINT "WebAuthnChallenge_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "AuthSession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthElevation" ADD CONSTRAINT "AuthElevation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthElevation" ADD CONSTRAINT "AuthElevation_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "AuthSession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthElevation" ADD CONSTRAINT "AuthElevation_credentialId_fkey" FOREIGN KEY ("credentialId") REFERENCES "WebAuthnCredential"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthGrant" ADD CONSTRAINT "AuthGrant_principalId_fkey" FOREIGN KEY ("principalId") REFERENCES "AuthPrincipal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthGrant" ADD CONSTRAINT "AuthGrant_manifestId_fkey" FOREIGN KEY ("manifestId") REFERENCES "AuthBootstrapManifest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthGrantEvent" ADD CONSTRAINT "AuthGrantEvent_grantId_fkey" FOREIGN KEY ("grantId") REFERENCES "AuthGrant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthGrantEvent" ADD CONSTRAINT "AuthGrantEvent_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthRecoveryRequest" ADD CONSTRAINT "AuthRecoveryRequest_subjectUserId_fkey" FOREIGN KEY ("subjectUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthRecoveryRequest" ADD CONSTRAINT "AuthRecoveryRequest_subjectProofChallengeId_fkey" FOREIGN KEY ("subjectProofChallengeId") REFERENCES "WebAuthnChallenge"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthRecoveryApproval" ADD CONSTRAINT "AuthRecoveryApproval_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "AuthRecoveryRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthRecoveryApproval" ADD CONSTRAINT "AuthRecoveryApproval_approverPrincipalId_fkey" FOREIGN KEY ("approverPrincipalId") REFERENCES "AuthPrincipal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthRecoveryApproval" ADD CONSTRAINT "AuthRecoveryApproval_approverUserId_fkey" FOREIGN KEY ("approverUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthRecoveryApproval" ADD CONSTRAINT "AuthRecoveryApproval_proofChallengeId_fkey" FOREIGN KEY ("proofChallengeId") REFERENCES "WebAuthnChallenge"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SecurityAuditEvent" ADD CONSTRAINT "SecurityAuditEvent_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SecurityAuditEvent" ADD CONSTRAINT "SecurityAuditEvent_subjectUserId_fkey" FOREIGN KEY ("subjectUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmailVerificationToken" ADD CONSTRAINT "EmailVerificationToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PricingDependencyEvent" ADD CONSTRAINT "PricingDependencyEvent_previousEventId_fkey" FOREIGN KEY ("previousEventId") REFERENCES "PricingDependencyEvent"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PricingDependencyEvent" ADD CONSTRAINT "PricingDependencyEvent_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PricingDependencyState" ADD CONSTRAINT "PricingDependencyState_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "PricingDependencyEvent"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CheckoutQuoteDependency" ADD CONSTRAINT "CheckoutQuoteDependency_quoteId_fkey" FOREIGN KEY ("quoteId") REFERENCES "CheckoutQuote"("id") ON DELETE CASCADE ON UPDATE CASCADE;
