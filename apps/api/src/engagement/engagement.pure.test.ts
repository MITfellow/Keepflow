import { describe, expect, it } from "vitest";
import {
  containsForbiddenMarkup,
  redactRunForShare,
  signWebhookPayload,
  verifyWebhookSignature,
  webhookBackoffMs,
} from "./service.js";

/**
 * D11 engagement pure tests (no DB): shared-run redaction, webhook
 * backoff schedule, and webhook signing helpers.
 */

const CANARY_SK = "sk-canarydeadbeefcafe1234567890";
const CANARY_BEARER = "Bearer supercanarytokenvalue123";
const CANARY_JWT =
  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJjYW5hcnkta2V5LTEyMzQ1Njc4OTAifQ.signaturepart1234567890";

describe("redactRunForShare", () => {
  it("scrubs sk- / Bearer / JWT / api-key secrets from task, output and events", () => {
    const view = redactRunForShare({
      run: {
        id: "run-1",
        task: `summarize with ${CANARY_SK} and ${CANARY_BEARER}`,
        status: "completed",
        costMinor: 250,
        output: {
          note: `key is ${CANARY_SK}`,
          nested: [{ jwt: CANARY_JWT }, { auth: CANARY_BEARER }],
          apiKeyLine: "api_key=supersecretcanary99",
          plain: "keep this text",
          count: 3,
        },
      },
      events: [
        {
          seq: 1,
          type: "model.output",
          payload: { text: `done ${CANARY_SK}`, ok: true },
        },
        { seq: 2, type: "tool.result", payload: CANARY_JWT },
      ],
      scope: "summary",
    });

    expect(view.runId).toBe("run-1");
    expect(view.costMinor).toBe(250);
    expect(view.status).toBe("completed");
    expect(view.scope).toBe("summary");

    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain(CANARY_SK);
    expect(serialized).not.toContain("sk-canary");
    expect(serialized).not.toContain("supercanarytokenvalue123");
    expect(serialized).not.toContain(CANARY_JWT);
    expect(serialized).not.toContain("supersecretcanary99");
    expect(serialized).toContain("[REDACTED]");
    expect(serialized).toContain("keep this text");

    const output = view.output as Record<string, unknown>;
    expect(output.count).toBe(3);
    expect(view.events).toHaveLength(2);
    expect(view.events[0]?.seq).toBe(1);
    expect(view.events[0]?.type).toBe("model.output");
  });

  it("truncates the task to 500 characters", () => {
    const view = redactRunForShare({
      run: { id: "r", task: "x".repeat(900), status: "running", costMinor: 0 },
    });
    expect(view.task).toHaveLength(500);
  });

  it("handles missing output/events and string cost", () => {
    const view = redactRunForShare({
      run: { id: "r2", task: "t", status: "queued", costMinor: "42" },
    });
    expect(view.output).toBeNull();
    expect(view.events).toEqual([]);
    expect(view.costMinor).toBe(42);
    expect(view.scope).toBe("summary");
  });
});

describe("webhookBackoffMs", () => {
  const half = () => 0.5; // jitter factor exactly 1.0

  it("doubles every attempt: 2, 4, 8, 16 minutes at jitter 1.0", () => {
    expect(webhookBackoffMs(1, half)).toBe(2 * 60_000);
    expect(webhookBackoffMs(2, half)).toBe(4 * 60_000);
    expect(webhookBackoffMs(3, half)).toBe(8 * 60_000);
    expect(webhookBackoffMs(4, half)).toBe(16 * 60_000);
    expect(webhookBackoffMs(5, half)).toBe(32 * 60_000);
  });

  it("jitter stays within [0.8, 1.2) of the base", () => {
    expect(webhookBackoffMs(3, () => 0)).toBe(8 * 60_000 * 0.8);
    const hi = webhookBackoffMs(3, () => 1);
    expect(hi).toBeGreaterThan(8 * 60_000);
    expect(hi).toBeLessThanOrEqual(8 * 60_000 * 1.2);
  });

  it("caps the exponent so corrupt attempt counts cannot explode", () => {
    expect(webhookBackoffMs(50, half)).toBe(2 ** 10 * 60_000);
    expect(webhookBackoffMs(-3, half)).toBe(60_000);
  });
});

describe("webhook signing", () => {
  const secret = "test-secret-for-hmac-signing";
  const body = JSON.stringify({ event_type: "version.published", data: { v: 1 }, delivery_id: "d1" });

  it("signs as sha256=<hex hmac> and verifies", () => {
    const header = signWebhookPayload(secret, body);
    expect(header).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(verifyWebhookSignature(secret, body, header)).toBe(true);
  });

  it("rejects tampered bodies, wrong secrets and malformed headers", () => {
    const header = signWebhookPayload(secret, body);
    expect(verifyWebhookSignature(secret, `${body} `, header)).toBe(false);
    expect(verifyWebhookSignature("other-secret", body, header)).toBe(false);
    expect(verifyWebhookSignature(secret, body, "sha256=deadbeef")).toBe(false);
    expect(verifyWebhookSignature(secret, body, "")).toBe(false);
  });
});

describe("containsForbiddenMarkup (plain-text policy)", () => {
  it("flags script tags, handlers and javascript: URLs", () => {
    expect(containsForbiddenMarkup("hi <script>alert(1)</script>")).toBe(true);
    expect(containsForbiddenMarkup('<img src=x onerror=alert(1)>')).toBe(true);
    expect(containsForbiddenMarkup("open javascript:alert(1)")).toBe(true);
  });

  it("allows ordinary plain text", () => {
    expect(containsForbiddenMarkup("Thanks — we fixed the export bug in v1.2.3.")).toBe(false);
    expect(containsForbiddenMarkup("score < 3 of 5 stars")).toBe(false);
  });
});
