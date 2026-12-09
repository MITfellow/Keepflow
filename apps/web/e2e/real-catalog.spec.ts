import { test, expect } from "@playwright/test";

/**
 * Real-catalog journeys (M3): run against a dev server started with
 * NEXT_PUBLIC_API_BASE_URL pointing at the real API (default suites use
 * the mock server on their own port and skip this file).
 *
 *   $env:NEXT_PUBLIC_API_BASE_URL="http://127.0.0.1:8080"; pnpm dev --port 3100
 *   $env:E2E_REAL_API="1"; $env:E2E_BASE_URL="http://127.0.0.1:3100"
 *   pnpm exec playwright test e2e/real-catalog.spec.ts --project=chromium-desktop
 */
const REAL = process.env.E2E_REAL_API === "1";

test.describe("real catalog (M3)", () => {
  test.skip(!REAL, "Requires E2E_REAL_API=1 against a real-mode dev server");

  test("discover shows the real seeded catalog", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByText("Harbor Calendar").first()).toBeVisible({ timeout: 20_000 });
  });

  test("agents tab lists real agents incl. Trip Forge", async ({ page }) => {
    await page.goto("/agents");
    await expect(page.getByText("Trip Forge").first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("Expense Scout").first()).toBeVisible();
  });

  test("agent detail shows real permissions and pinned version", async ({ page }) => {
    await page.goto("/agents/harbor-calendar");
    await expect(page.getByText("Harbor Calendar").first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("calendar.read").first()).toBeVisible();
    await expect(page.getByText("1.0.0").first()).toBeVisible();
  });

  test("publisher page lists the publisher's real agents", async ({ page }) => {
    await page.goto("/publishers/harbor-labs");
    await expect(page.getByText("Harbor Labs").first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("Harbor Calendar").first()).toBeVisible();
  });

  test("charts rank the real catalog", async ({ page }) => {
    await page.goto("/charts");
    await expect(page.getByText("Harbor Calendar").first()).toBeVisible({ timeout: 20_000 });
  });

  test("search tab ranks real catalog results (M4)", async ({ page }) => {
    await page.goto("/search?q=calendar");
    await expect(page.getByText("Harbor Calendar").first()).toBeVisible({ timeout: 20_000 });
    await page.goto("/search?q=harber%20calender");
    await expect(page.getByText("Harbor Calendar").first()).toBeVisible({ timeout: 20_000 });
  });
});
