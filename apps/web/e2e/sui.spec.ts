import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test, expect, type Page } from "@playwright/test";

/**
 * Run Console S-UI e2e (SDK M4).
 *
 * Mock mode (default harness): seeds a deterministic approval-gated
 * run through the mock API (POST /v1/runs with the mock-only
 * `scenario:"approval"` fixture hook — see mocks/handlers.ts), opens
 * the Run Console, asserts the host ApprovalCard at the top, approves,
 * and checks the agent-UI panel, step tree and budget meter. Captures
 * screenshots at 375/768/1280 (dir: $SUI_SCREENSHOT_DIR or
 * test-results/sui) and asserts no horizontal overflow.
 *
 * Real mode: gated exactly like real-catalog.spec.ts
 * (E2E_REAL_API=1 against a real-mode dev server). Seeding a real
 * waiting_approval run from this harness is currently BLOCKED:
 * POST /v1/workspaces/:id/runs needs an authenticated session +
 * workspaceId, the web client has no workspace id to send
 * (RunSummary/RunOut carry none), and executeRun only parks in
 * waiting_approval for specific seeded agents/tools. Until a
 * workspace fixture exists, set E2E_RUN_ID to a pre-seeded real run
 * id to exercise the real-mode console; without it this describe
 * skips with the blocker instead of faking a pass.
 */
const REAL = process.env.E2E_REAL_API === "1";

async function expectNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    overflow.scrollWidth,
    `no horizontal overflow at ${overflow.innerWidth}px (scrollWidth=${overflow.scrollWidth})`,
  ).toBeLessThanOrEqual(overflow.innerWidth + 1);
}

async function screenshotAt(page: Page, width: number) {
  const dir = process.env.SUI_SCREENSHOT_DIR ?? join(process.cwd(), "test-results", "sui");
  mkdirSync(dir, { recursive: true });
  await page.setViewportSize({ width, height: 900 });
  await page.screenshot({ path: join(dir, `sui-console-${width}.png`), fullPage: true });
}

test.describe("run console S-UI (mock mode)", () => {
  test.setTimeout(240_000);

  test("approval-gated run: host card at top, approve, panel + steps + budget", async ({ page }) => {
    await page.goto("/");
    await page.waitForLoadState("networkidle");

    // Seed via the mock API from the browser context (MSW worker must
    // be up; retry briefly while it initializes).
    const runId = await page.evaluate(async () => {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        try {
          const res = await fetch("/v1/runs", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              agentSlug: "harbor-calendar",
              task: "Summarize my week and draft the replies (S-UI e2e)",
              scenario: "approval",
            }),
          });
          if (res.ok) {
            const body = (await res.json()) as { runId: string };
            return body.runId;
          }
        } catch {
          // worker not ready yet; retry
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      throw new Error("mock API did not accept the seeded run");
    });

    // Navigate SPA-side (no full reload): a full goto would restart
    // the MSW service worker and lose its in-memory run script.
    // Mobile shell hides the sidebar behind the workspace drawer button.
    const runsLink = page.locator('a[href="/workspace/runs"]').first();
    if (await runsLink.isVisible().catch(() => false)) {
      await runsLink.click();
    } else {
      await page.getByRole("button", { name: /Open workspace/ }).click();
      await page
        .getByRole("dialog", { name: "Workspace" })
        .getByRole("button", { name: "Runs" })
        .click();
    }
    await expect(page.getByText("Summarize my week and draft the replies (S-UI e2e)")).toBeVisible({
      timeout: 30_000,
    });
    await page.locator(`a[href="/runs/${runId}"]`).click();
    // Cold dev-server compile of the dynamic route can be slow (see journeys.spec.ts).
    await expect(page).toHaveURL(new RegExp(`/runs/${runId}$`), { timeout: 90_000 });

    // Host ApprovalCard (agent-ui) inline at the top of the console.
    const approvalGroup = page.getByRole("group", { name: /Approval needed/ });
    await expect(page.getByRole("heading", { name: "Waiting for your approval" })).toBeVisible({
      timeout: 90_000,
    });
    await expect(approvalGroup).toBeVisible();
    await expect(approvalGroup.getByRole("button", { name: "Approve" })).toBeVisible();
    await expect(approvalGroup.getByRole("button", { name: "Deny" })).toBeVisible();

    // Step tree + budget meter are present while waiting.
    await expect(page.getByRole("heading", { name: "Steps" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Budget" })).toBeVisible();
    await expect(page.getByText("Planning").first()).toBeVisible();

    for (const width of [375, 768, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await expectNoHorizontalOverflow(page);
      await screenshotAt(page, width);
    }

    await approvalGroup.getByRole("button", { name: "Approve" }).click();

    // Agent-authored panel (mock demo ui.render ops) + completion.
    await expect(page.getByRole("heading", { name: "Agent interface" })).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByText(/Demo agent interface \(mock data\)/)).toBeVisible();
    await expect(page.getByText(/Demo sources read \(mock\)/)).toBeVisible();
    await expect(page.getByRole("heading", { name: "Result" })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("heading", { name: "Steps" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Budget" })).toBeVisible();

    await page.setViewportSize({ width: 375, height: 900 });
    await expectNoHorizontalOverflow(page);
  });
});

test.describe("run console S-UI (real mode, gated)", () => {
  test.skip(
    !REAL,
    "Requires E2E_REAL_API=1 against a real-mode dev server (see real-catalog.spec.ts harness)",
  );

  test("renders S-UI for a pre-seeded real waiting run", async ({ page }) => {
    const runId = process.env.E2E_RUN_ID;
    test.skip(
      !runId,
      "Blocker: harness cannot seed a real waiting_approval run (workspace-scoped create needs auth + workspaceId the web client does not carry). Set E2E_RUN_ID to a pre-seeded real run id.",
    );
    await page.goto(`/runs/${runId}`);
    await expect(page.getByRole("heading", { name: "Steps" })).toBeVisible({ timeout: 20_000 });
    await expectNoHorizontalOverflow(page);
  });
});
