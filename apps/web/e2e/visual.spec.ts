import { test, expect } from "@playwright/test";

/**
 * Visual baselines (brief §14): pixel snapshots of key surfaces.
 * First run writes baselines under e2e/visual.spec.ts-snapshots/;
 * later runs diff against them. A human reviews every diff — never
 * auto-accept (regenerate only via --update-snapshots after review).
 */
const PAGES = [
  { path: "/", name: "discover" },
  { path: "/agents/harbor-calendar", name: "agent-detail" },
  { path: "/workspace", name: "workspace" },
];

for (const p of PAGES) {
  test(`visual: ${p.name}`, async ({ page }) => {
    await page.goto(p.path);
    await page.waitForLoadState("networkidle");
    // Outwait the boot splash so baselines capture the settled page.
    await expect(page.locator(".logo-plain-shadow").first()).toBeHidden({
      timeout: 10_000,
    }).catch(() => undefined);
    await page.waitForTimeout(600);
    await expect(page).toHaveScreenshot(`${p.name}.png`, {
      animations: "disabled",
      maxDiffPixels: 2500,
    });
  });
}
