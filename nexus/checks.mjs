import { chromium } from "playwright";
import assert from "node:assert/strict";
const browser = await chromium.launch({
  args: ["--no-sandbox", "--enable-unsafe-swiftshader"],
});
const base = "http://localhost:4173";
try {
  const page = await browser.newPage({ reducedMotion: "reduce" });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  page.on("console", (m) => {
    if (m.type() === "error") console.log(m.text().slice(0, 120));
  });
  await page.addInitScript(() => {
    window.metrics = { cls: 0 };
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) window.metrics.lcp = e.startTime;
    }).observe({ type: "largest-contentful-paint", buffered: true });
    new PerformanceObserver((list) => {
      for (const e of list.getEntries())
        if (!e.hadRecentInput) window.metrics.cls += e.value;
    }).observe({ type: "layout-shift", buffered: true });
  });
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
    [1024, 768],
    [360, 760],
    [430, 900],
    [768, 1024],
    [1280, 720],
    [1920, 1080],
    [2560, 1440],
  ]) {
    await page.setViewportSize({ width, height });
    await page.goto(base);
    await page.waitForTimeout(width === 1440 ? 1200 : 250);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth),
      width,
    );
    assert(
      await page.locator(".visual img").evaluate((e) => e.naturalWidth > 0),
    );
    if (width === 1440) console.log(await page.evaluate(() => window.metrics));
    if ([1440, 390, 1024, 1280].includes(width))
      await page.screenshot({ path: `/tmp/${width}.jpg` });
    console.log(width, "ok");
  }
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.reload();
  await page.getByLabel("Next model").click();
  assert.equal(
    await page.locator(".caption strong").textContent(),
    "Planetary Drive",
  );
  await page.getByLabel("Previous model").click();
  await page.locator(".copy .pill").first().click();
  await page.waitForTimeout(1800);
  await page.screenshot({ path: "/tmp/view.jpg" });
  console.log(await page.locator(".viewer").innerText());
  await page.getByLabel("Copper").click();
  await page.getByLabel("Focus", { exact: false }).selectOption("2");
  await page.getByRole("button", { name: "Reset" }).click();
  for (const kind of ["1", "2", "0"]) {
    await page.getByLabel("Assembly", { exact: true }).selectOption(kind);
    await page.waitForTimeout(250);
    assert(await page.locator("canvas").isVisible());
  }
  await page.getByLabel("Close studio").click();
  await page.locator(".compare input").focus();
  await page.keyboard.press("ArrowLeft");
  assert.equal(await page.locator(".compare input").inputValue(), "45");
  for (const path of [
    "product",
    "showcase",
    "showcase/engine",
    "showcase/turbine",
    "showcase/drive",
    "pricing",
    "solutions",
    "about",
    "contact",
    "privacy",
    "terms",
    "guide",
    "access",
  ]) {
    const res = await page.goto(base + "/" + path);
    assert.equal(res.status(), 200);
    assert(await page.locator("main").innerText());
  }
  for (const [name, value] of Object.entries({
    Name: "Test",
    Email: "test@example.org",
    "Professional role": "Tester",
    "Design interest": "Test",
  }))
    await page.getByLabel(name).fill(value);
  await page.locator("[type=checkbox]").check();
  await page.locator("form button").click();
  await page.getByText("Request received. Thank you.").waitFor();
  assert.equal(
    (await page.request.post(base + "/api/requests", { data: {} })).status(),
    422,
  );
  await page.goto(base + "/contact");
  await page.route("**/api/requests", (r) => r.abort());
  await page.getByLabel("Name").fill("Test");
  await page.getByLabel("Email").fill("test@example.org");
  await page.getByLabel("Message").fill("Test message");
  await page.locator("[type=checkbox]").check();
  await page.locator("form button").click();
  await page.getByText(/Request not sent/).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(base);
  await page.getByLabel("Menu").click();
  await page.getByText("Product", { exact: true }).first().click();
  await page.keyboard.press("Escape");
  assert.equal(
    await page.getByLabel("Menu").getAttribute("aria-expanded"),
    "false",
  );
  await page.addInitScript(() => {
    HTMLCanvasElement.prototype.getContext = () => null;
  });
  await page.goto(base + "/demo");
  await page.getByText(/3D requires WebGL/).waitFor();
  await page.keyboard.press("Escape");
  await page.locator("dialog").waitFor({ state: "detached" });
  assert.deepEqual(errors, []);
  console.log("Checks complete");
} finally {
  await browser.close();
}
