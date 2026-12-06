import { Resend } from "resend";

import { contactTopicLabel, SUPPORT_EMAIL, type ContactTopic } from "./contact";
import { marketplaceDiagnostic } from "./marketplace/diagnostics";
import { requireApplicationOrigin } from "./deployment-environment";

// Initialize Resend with API key from environment
const resend = process.env.RESEND_API_KEY
  ? new Resend(process.env.RESEND_API_KEY)
  : null;

const EMAIL_FROM = process.env.EMAIL_FROM || "onboarding@resend.dev";

/**
 * Notification outcomes are correlated and redacted like every other
 * operational signal. The recipient is never passed: the diagnostic records
 * which notification failed, not whom it was for.
 */
function notificationDiagnostic(
  event: string,
  severity: "info" | "warn" | "error",
  kind: string,
  failure?: unknown,
) {
  marketplaceDiagnostic({
    event,
    severity,
    context: { kind, ...(failure === undefined ? {} : { failure }) },
  });
}

// Log initialization status
if (resend) {
  console.log("✅ Resend client initialized successfully");
} else {
  console.warn("⚠️ Resend client NOT initialized - missing RESEND_API_KEY");
}

interface SendPasswordResetEmailParams {
  to: string;
  resetUrl: string;
}

interface SendWelcomeEmailParams {
  to: string;
  name: string;
}

/**
 * Send password reset email
 * Returns true if email was sent successfully, false otherwise
 */
export async function sendPasswordResetEmail({
  to,
  resetUrl,
}: SendPasswordResetEmailParams): Promise<boolean> {
  if (!resend) {
    notificationDiagnostic("notification-email-unavailable", "warn", "password-reset");
    return false;
  }

  try {
    
    const { error } = await resend.emails.send({
      from: `Titchybooks <${EMAIL_FROM}>`,
      to,
      subject: "Reset your password",
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <h2 style="color: #333;">Reset Your Password</h2>
          <p style="color: #666; font-size: 16px;">
            You requested a password reset for your Titchybooks account.
          </p>
          <p style="color: #666; font-size: 16px;">
            Click the button below to reset your password. This link will expire in 1 hour.
          </p>
          <div style="margin: 30px 0;">
            <a href="${escapeHtml(resetUrl)}"
               style="background-color: #4F46E5; 
                      color: white; 
                      padding: 12px 24px; 
                      text-decoration: none; 
                      border-radius: 6px; 
                      display: inline-block;
                      font-size: 16px;">
              Reset Password
            </a>
          </div>
          <p style="color: #999; font-size: 14px;">
            If you didn't request this, you can safely ignore this email.
          </p>
          <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;" />
          <p style="color: #999; font-size: 12px;">
            If the button doesn't work, copy and paste this link into your browser:<br />
            <a href="${escapeHtml(resetUrl)}" style="color: #4F46E5; word-break: break-all;">${escapeHtml(resetUrl)}</a>
          </p>
        </div>
      `,
    });

    if (error) return false;
    notificationDiagnostic("notification-email-sent", "info", "password-reset");
    return true;
  } catch (failure) {
    notificationDiagnostic("notification-email-failed", "warn", "password-reset", failure);
    return false;
  }
}

/**
 * Send welcome/confirmation email after sign-up
 * Returns true if email was sent successfully, false otherwise
 */
export async function sendWelcomeEmail({
  to,
  name,
}: SendWelcomeEmailParams): Promise<boolean> {
  if (!resend) {
    notificationDiagnostic("notification-email-unavailable", "warn", "welcome");
    return false;
  }

  try {
    const origin = requireApplicationOrigin();
    const { error } = await resend.emails.send({
      from: `Titchybooks <${EMAIL_FROM}>`,
      to,
      subject: "Welcome to Titchybooks!",
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <h2 style="color: #333;">Welcome to Titchybooks, ${escapeHtml(name)}! 🎉</h2>
          <p style="color: #666; font-size: 16px;">
            Your account has been successfully created. You're now ready to start creating beautiful booklets!
          </p>
          <div style="margin: 30px 0;">
            <a href="${escapeHtml(origin)}/login"
               style="background-color: #4F46E5; 
                      color: white; 
                      padding: 12px 24px; 
                      text-decoration: none; 
                      border-radius: 6px; 
                      display: inline-block;
                      font-size: 16px;">
              Get Started
            </a>
          </div>
          <p style="color: #666; font-size: 16px;">
            Here's what you can do:
          </p>
          <ul style="color: #666; font-size: 16px;">
            <li>Create stunning booklets from templates</li>
            <li>Upload and organize your images</li>
            <li>Customize layouts and designs</li>
            <li>Order professional prints</li>
          </ul>
          <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;" />
          <p style="color: #999; font-size: 12px;">
            Need help? Contact us at <a href="mailto:${SUPPORT_EMAIL}" style="color: #4F46E5;">${SUPPORT_EMAIL}</a>
          </p>
        </div>
      `,
    });

    if (error) return false;
    notificationDiagnostic("notification-email-sent", "info", "welcome");
    return true;
  } catch (failure) {
    notificationDiagnostic("notification-email-failed", "warn", "welcome", failure);
    return false;
  }
}

interface SendEmailVerificationParams {
  to: string;
  verifyUrl: string;
  expiresInMinutes: number;
}

/**
 * Sends the address-ownership link for the address the account holds right now.
 *
 * The caller has already committed the token, so this only transports it. A
 * transport failure returns false and never invalidates the committed token: the
 * account holder can request another link, and no address is ever verified by a
 * send, a resend, a login or any other path that does not consume the token.
 */
export async function sendEmailVerificationEmail({
  to,
  verifyUrl,
  expiresInMinutes,
}: SendEmailVerificationParams): Promise<boolean> {
  if (!resend) {
    notificationDiagnostic("notification-email-unavailable", "warn", "email-verification");
    return false;
  }

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
      <h2 style="color: #333;">Confirm your email address</h2>
      <p style="color: #666; font-size: 16px;">
        Confirm that this address belongs to your Titchybooks account.
      </p>
      <p style="color: #666; font-size: 16px;">
        This link expires in ${Number(expiresInMinutes)} minutes and can be used once.
      </p>
      <div style="margin: 30px 0;">
        <a href="${escapeHtml(verifyUrl)}"
           style="background-color: #4F46E5;
                  color: white;
                  padding: 12px 24px;
                  text-decoration: none;
                  border-radius: 6px;
                  display: inline-block;
                  font-size: 16px;">
          Confirm email address
        </a>
      </div>
      <p style="color: #999; font-size: 14px;">
        If you did not request this, you can safely ignore this email. Nothing changes
        on your account unless the link is opened and confirmed.
      </p>
      <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;" />
      <p style="color: #999; font-size: 12px;">
        If the button doesn't work, copy and paste this link into your browser:<br />
        <a href="${escapeHtml(verifyUrl)}" style="color: #4F46E5; word-break: break-all;">${escapeHtml(verifyUrl)}</a>
      </p>
    </div>
  `;

  try {
    const { error } = await resend.emails.send({
      from: `Titchybooks <${EMAIL_FROM}>`,
      to,
      subject: "Confirm your email address",
      html,
      text: [
        "Confirm your email address",
        "",
        `This link expires in ${Number(expiresInMinutes)} minutes and can be used once.`,
        "",
        verifyUrl,
        "",
        "If you did not request this, you can safely ignore this email.",
      ].join("\n"),
    });

    if (error) {
      notificationDiagnostic("notification-email-rejected", "warn", "email-verification");
      return false;
    }
    notificationDiagnostic("notification-email-sent", "info", "email-verification");
    return true;
  } catch (failure) {
    notificationDiagnostic("notification-email-failed", "warn", "email-verification", failure);
    return false;
  }
}

interface SendContactEmailParams {
  name: string;
  email: string;
  topic: ContactTopic | string;
  message: string;
  reference?: string;
  zone?: string;
  quantity?: number;
  weightGrams?: number;
}

/**
 * A bounded classification the outbox can record. The provider's free text is
 * never kept: it can embed the recipient address or a key.
 */
function transportFailure(name: string): Error {
  const error = new Error(name);
  error.name = name;
  return error;
}

export interface CommerceNotificationMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** The outbox dedupe key, so a duplicate claim is a provider-side no-op. */
  idempotencyKey: string;
}

/**
 * Outbox transport. It throws instead of returning a boolean so the dispatcher
 * can classify the failure, retain the committed intent and retry. Nothing here
 * runs inside the financial transaction that produced the intent.
 */
export async function sendCommerceNotification(
  message: CommerceNotificationMessage,
): Promise<{ messageId: string | null }> {
  if (!resend) throw transportFailure("EmailTransportUnavailable");
  const { data, error } = await resend.emails.send(
    {
      from: `Titchybooks <${EMAIL_FROM}>`,
      to: message.to,
      subject: message.subject,
      html: message.html,
      text: message.text,
    },
    { idempotencyKey: message.idempotencyKey },
  );
  if (error) throw transportFailure("EmailTransportRejected");
  return { messageId: data?.id ?? null };
}

/** Escapes interpolated values before they reach the HTML body. */
function escapeHtml(value: string): string {
  const entities: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  };
  return value.replace(/[&<>"']/g, (char) => entities[char] ?? char);
}

/**
 * Sends a quote/contact request to the support inbox. The customer's address
 * goes into `replyTo` so support can answer straight from the mail client.
 * Returns false when email is not configured or the provider rejects it — the
 * caller then points the customer at SUPPORT_EMAIL directly.
 */
export async function sendContactEmail({
  name,
  email,
  topic,
  message,
  reference,
  zone,
  quantity,
  weightGrams,
}: SendContactEmailParams): Promise<boolean> {
  if (!resend) {
    notificationDiagnostic("notification-email-unavailable", "warn", "contact");
    return false;
  }

  const inbox = process.env.CONTACT_INBOX_EMAIL || SUPPORT_EMAIL;
  const topicLabel = contactTopicLabel(topic as ContactTopic);
  const facts = [
    zone ? `Destination: ${zone}` : null,
    quantity ? `Copies: ${quantity}` : null,
    weightGrams ? `Weight: ${weightGrams} g` : null,
    reference ? `Reference: ${reference}` : null,
  ].filter((line): line is string => Boolean(line));

  const text = [
    `Name: ${name}`,
    `Email: ${email}`,
    `Topic: ${topicLabel}`,
    ...facts,
    "",
    message,
  ].join("\n");

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
      <h2 style="color: #333;">Contact request: ${escapeHtml(topicLabel)}</h2>
      <p style="color: #666; font-size: 14px; margin: 4px 0;">
        <strong>${escapeHtml(name)}</strong> &lt;${escapeHtml(email)}&gt;
      </p>
      ${
        facts.length
          ? `<ul style="color: #666; font-size: 14px;">${facts
              .map((line) => `<li>${escapeHtml(line)}</li>`)
              .join("")}</ul>`
          : ""
      }
      <div style="white-space: pre-wrap; color: #333; font-size: 15px; border-left: 3px solid #4F46E5; padding-left: 12px;">
${escapeHtml(message)}
      </div>
      <hr style="border: none; border-top: 1px solid #eee; margin: 24px 0;" />
      <p style="color: #999; font-size: 12px;">
        Reply to this email to answer the customer directly.
      </p>
    </div>
  `;

  try {
    const { error } = await resend.emails.send({
      from: `Titchybooks <${EMAIL_FROM}>`,
      to: inbox,
      replyTo: email,
      subject: `[Contact] ${topicLabel} — ${name}`,
      text,
      html,
    });

    if (error) {
      notificationDiagnostic("notification-email-rejected", "warn", "contact");
      return false;
    }
    notificationDiagnostic("notification-email-sent", "info", "contact");
    return true;
  } catch (failure) {
    notificationDiagnostic("notification-email-failed", "warn", "contact", failure);
    return false;
  }
}
