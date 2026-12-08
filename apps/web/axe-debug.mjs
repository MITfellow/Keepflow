import { chromium } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await ctx.newPage();
await page.goto("http://127.0.0.1:3100/agents/harbor-calendar");
await page.waitForLoadState("networkidle");
await page.waitForTimeout(2500);
const results = await new AxeBuilder({ page }).analyze();
for (const v of results.violations) {
  console.log("RULE:", v.id, "| impact:", v.impact);
  for (const n of v.nodes.slice(0, 2)) {
    console.log("  target:", JSON.stringify(n.target));
    console.log("  html:", n.html.slice(0, 220));
    console.log("  any:", JSON.stringify(n.any?.map((a) => a.message)));
    console.log("  all:", JSON.stringify(n.all?.map((a) => a.message)));
    console.log("  none:", JSON.stringify(n.none?.map((a) => a.message)));
  }
}
if (results.violations.length === 0) console.log("NO VIOLATIONS");
const info = await page.evaluate(() => {
  const btns = [...document.querySelectorAll("button.preview-frame-radius")];
  return btns.map((b) => ({
    label: b.getAttribute("aria-label"),
    innerText: b.innerText.replace(/\s+/g, " ").trim(),
    textContent: b.textContent.replace(/\s+/g, " ").trim(),
  }));
});
console.log("BUTTONS:", JSON.stringify(info, null, 1));
await browser.close();
