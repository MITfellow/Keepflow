import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Payment provider abstraction (M8). Only the honest test-mode adapter
 * is implemented: deterministic sessions, HMAC-signed webhooks. A real
 * provider (Stripe etc.) plugs in behind the same interface when
 * PAYMENT_PROVIDER_KEY is configured — /v1/meta reports payments as
 * not_configured until then, and every test-mode artifact is labeled.
 */

export interface CheckoutInput {
  workspaceId: string;
  amountMinor: number;
  currency: string;
  kind: "topup" | "subscription";
  planId?: string;
  invoiceId: string;
}

export interface CheckoutSession {
  provider: "test-mode";
  sessionId: string;
  status: "test_mode";
}

export interface PaymentProvider {
  kind: string;
  createCheckout(input: CheckoutInput): Promise<CheckoutSession>;
  signWebhook(payload: string): string;
  verifyWebhook(payload: string, signature: string): boolean;
}

function webhookSecret(): string {
  const secret = process.env.PAYMENT_WEBHOOK_SECRET?.trim();
  if (secret) return secret;
  if (process.env.NODE_ENV === "production") {
    throw new Error("PAYMENT_WEBHOOK_SECRET is not configured (required in production).");
  }
  // Dev-only fallback (labeled; never used in production).
  return "dev-webhook-secret-change-me";
}

export function isWebhookSecretConfigured(): boolean {
  return Boolean(process.env.PAYMENT_WEBHOOK_SECRET?.trim()) || process.env.NODE_ENV !== "production";
}

export class TestModeProvider implements PaymentProvider {
  readonly kind = "test-mode";

  async createCheckout(input: CheckoutInput): Promise<CheckoutSession> {
    return {
      provider: "test-mode",
      sessionId: `test_${input.kind}_${randomBytes(9).toString("hex")}`,
      status: "test_mode",
    };
  }

  signWebhook(payload: string): string {
    return createHmac("sha256", webhookSecret()).update(payload).digest("hex");
  }

  verifyWebhook(payload: string, signature: string): boolean {
    let expected: string;
    try {
      expected = this.signWebhook(payload);
    } catch {
      return false;
    }
    const a = Buffer.from(expected);
    const b = Buffer.from(signature);
    return a.length === b.length && timingSafeEqual(a, b);
  }
}

export function getPaymentProvider(): PaymentProvider {
  return new TestModeProvider();
}
