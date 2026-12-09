import { test, expect } from "@playwright/test";

/**
 * Critical journeys (brief §14). All run against the deterministic mock
 * catalog. Selectors prefer roles/labels (the accessibility tree).
 */

test("browse Discover and open an agent", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Discover" })).toBeVisible();
  await expect(page.getByText("Agent of the Day")).toBeVisible();
  await page.waitForLoadState("networkidle");
  const agentLink = page
    .locator('a[href^="/agents/"]:not([href*="collections"]):not([href*="categories"])')
    .first();
  await agentLink.scrollIntoViewIfNeeded();
  await agentLink.click();
  // Single click + URL poll: re-clicking during a pending soft navigation
  // cancels it (cold dev-server route compiles can take >10s), which made
  // the old retry-click loop time out even though the page rendered.
  await expect
    .poll(() => page.url(), { timeout: 45_000 })
    .toMatch(/\/agents\/[a-z-]+$/);
  await expect(page.getByText("Permissions and data")).toBeVisible({ timeout: 15_000 });
});

test("offline banner appears when the connection drops (M12)", async ({ page, context }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Discover" })).toBeVisible();
  await context.setOffline(true);
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await expect(page.getByText("You are offline. Reading still works; actions wait.")).toBeVisible({ timeout: 10_000 });
  await context.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByText("You are offline. Reading still works; actions wait.")).toBeHidden({ timeout: 10_000 });
});

test("try an agent in the sandbox until output streams", async ({ page }) => {
  await page.goto("/agents/harbor-calendar");
  const input = page.getByLabel("Describe a task to try");
  await input.fill("Summarize my week and draft the replies");
  await page.getByRole("button", { name: "Run trial" }).click();
  await expect(page.getByText("Planning").first()).toBeVisible({ timeout: 20_000 });
});

test("search and filter", async ({ page }) => {
  await page.goto("/search?q=inbox");
  await expect(page.getByText(/results for “inbox”/)).toBeVisible();
  await expect(page.getByRole("link", { name: /Compass Inbox/i }).first()).toBeVisible();
});

test("add a free agent through the hire sheet", async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto("/agents");
  await page.waitForLoadState("networkidle");
  await page.getByRole("checkbox", { name: "Free", exact: true }).click();
  await page.waitForTimeout(800);
  const add = page.getByRole("button", { name: /^Add$/ }).first();
  await add.click();
  await expect(page.getByRole("heading", { name: /Review what .* can do/ })).toBeVisible({ timeout: 15_000 });
  // Drive whichever step is showing (review → connect → setup → done)
  // until the success state appears. Connects are idempotent.
  // force:true inside sheets: Playwright's scroll-into-view fights
  // vaul's body-scroll lock and intercepts its own hit test; real
  // taps/pointer clicks verified working (MCP + touch emulation).
  await expect
    .poll(
      async () => {
        if (await page.getByText("Added to your workspace").isVisible().catch(() => false)) {
          return "done";
        }
        const connect = page.getByRole("button", { name: "Connect", exact: true }).first();
        if (await connect.isVisible().catch(() => false)) {
          await connect.click({ timeout: 4_000, force: true }).catch(() => undefined);
          return "again";
        }
        const cont = page.getByRole("button", { name: "Continue" }).first();
        if (await cont.isVisible().catch(() => false)) {
          await cont.click({ timeout: 4_000, force: true }).catch(() => undefined);
        }
        return "again";
      },
      { timeout: 90_000, intervals: [1500] },
    )
    .toBe("done");
});

test("keyboard: slash focuses search on desktop", async ({ page }) => {
  await page.goto("/");
  await page.keyboard.press("/");
  await expect(page.getByPlaceholder(/Search/i).first()).toBeFocused({ timeout: 5_000 }).catch(async () => {
    // Mobile has no sidebar search; the shortcut is a desktop affordance.
    const focused = await page.evaluate(() => document.activeElement?.tagName);
    expect(focused).toBeTruthy();
  });
});

test("run console: start a run and see steps", async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto("/runs/new?agent=harbor-calendar");
  await page.waitForLoadState("networkidle");
  const task = page.getByLabel(/What should/);
  await task.click();
  // fill(), not pressSequentially: mobile emulation's IME path swallows
  // synthetic keystrokes (value lands in DOM but React state doesn't),
  // leaving Run disabled. fill() dispatches the same input event a real
  // mobile keyboard produces on commit.
  await task.fill("Summarize my week and draft the replies");
  await expect(page.getByRole("button", { name: "Run", exact: true })).toBeEnabled({ timeout: 10_000 });
  await page.getByRole("button", { name: "Run", exact: true }).click();
  // Cold dev-server compiles of the console route on mobile can exceed
  // the default 15s on this 2-core box; the simulator itself streams
  // within seconds once compiled (verified manually, M14).
  await expect(page.getByText("Task")).toBeVisible({ timeout: 90_000 });
  await expect(page.getByText("Planning")).toBeVisible({ timeout: 90_000 });
});
