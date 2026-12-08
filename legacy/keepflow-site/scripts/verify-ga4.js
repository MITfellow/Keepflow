// Verifies that the live site actually sends GA4 requests through GTM.
// Usage: node scripts/verify-ga4.js [baseUrl] [measurementId]
// Defaults: https://keepflow.in  G-11DHLHNSE7
// This script only loads pages; it does not send custom/conversion test events.

const { chromium } = require('playwright');

const BASE = (process.argv[2] || 'https://keepflow.in').replace(/\/$/, '');
const MEASUREMENT_ID = process.argv[3] || process.env.GA4_ID || 'G-11DHLHNSE7';
const GTM = 'GTM-W465H4F7';

(async () => {
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const results = { base: BASE, measurementId: MEASUREMENT_ID, gtm: GTM, checks: [] };
  let failed = false;

  // 1. Published GTM container must include the GA4 measurement ID.
  try {
    const res = await ctx.request.get(`https://www.googletagmanager.com/gtm.js?id=${GTM}`);
    const text = await res.text();
    const ok = res.status() === 200 && text.includes(MEASUREMENT_ID);
    results.checks.push({ name: 'GTM container includes GA4 ID', ok, status: res.status(), found: text.includes(MEASUREMENT_ID) });
    if (!ok) failed = true;
  } catch (e) {
    results.checks.push({ name: 'GTM container fetch', ok: false, error: e.message });
    failed = true;
  }

  // 2. Live page must send GA4 network requests.
  const page = await ctx.newPage();
  const analyticsRequests = [];
  page.on('request', (r) => {
    const u = r.url();
    if (/google-analytics\.com|region1\.google-analytics\.com|analytics\.google\.com/.test(u)) {
      analyticsRequests.push(u.slice(0, 240));
    }
  });
  try {
    await page.goto(BASE + '/', { waitUntil: 'networkidle', timeout: 60000 });
    await page.waitForTimeout(2500);
    const dl = await page.evaluate(() => (window.dataLayer || []).map((x) => (x && x.event ? x.event : null)).filter(Boolean));
    const ok = analyticsRequests.length > 0;
    results.checks.push({
      name: 'GA4 endpoint requests from page',
      ok,
      requests: analyticsRequests.slice(0, 10),
      dataLayerEvents: dl.slice(0, 20),
    });
    if (!ok) failed = true;
  } catch (e) {
    results.checks.push({ name: 'Page GA4 request check', ok: false, error: e.message });
    failed = true;
  }
  await page.close();

  await browser.close();

  console.log(JSON.stringify(results, null, 2));
  if (failed) {
    console.error('FAIL: GA4 is not receiving data from the site.');
    process.exit(1);
  }
  console.log('PASS: GTM container includes GA4 ID and page sends GA4 requests.');
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
