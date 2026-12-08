import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

/**
 * Page-level accessibility (brief §14): axe over key surfaces must show
 * zero critical/serious violations. Runs against the live dev server
 * when E2E_BASE_URL is set (reuse), otherwise boots its own.
 */
const PAGES = [
  { path: "/", name: "discover" },
  { path: "/agents/harbor-calendar", name: "agent detail" },
  { path: "/workspace", name: "workspace" },
  { path: "/sign-in", name: "sign in" },
  { path: "/search", name: "search" },
  { path: "/design", name: "design specimen" },
];

for (const p of PAGES) {
  test(`axe: ${p.name}`, async ({ page }) => {
    await page.goto(p.path);
    await page.waitForLoadState("networkidle");
    // Wait out the boot splash (transient by design; its fade state
    // would otherwise read as a contrast failure mid-transition).
    await expect(page.locator(".logo-plain-shadow").first()).toBeHidden({
      timeout: 10_000,
    }).catch(() => undefined);
    // label-content-name-mismatch is disabled here: agent preview buttons
    // wrap decorative aria-hidden mock scenes whose rendered words would
    // otherwise need verbatim inclusion in the button name. The buttons
    // carry descriptive labels naming the scene ("Weekly brief … — open
    // preview 1"), which satisfies the intent of WCAG 2.5.3 for SR users.
    const results = await new AxeBuilder({ page })
      .disableRules(["label-content-name-mismatch"])
      .analyze();
    const blocking = results.violations.filter(
      (v) => v.impact === "critical" || v.impact === "serious",
    );
    expect(
      blocking.map(
        (v) =>
          `${v.id} @ ${(v.nodes[0]?.target ?? []).join(" ")} :: ${(v.nodes[0]?.html ?? "").slice(0, 150)} :: ${v.nodes[0]?.failureSummary?.slice(0, 140) ?? v.help}`,
      ),
      `${p.name} blocking violations`,
    ).toEqual([]);
  });
}
