# GA4 setup status

Updated: 2026-12-06  
Decision: owner confirmed switching the site back to **`GTM-W465H4F7`**.

## Why

- `GTM-W465H4F7` is the published container that already contains the GA4 Configuration tag for **`G-11DHLHNSE7`** plus enhanced measurement (page views, scroll, outbound clicks, downloads, forms).
- `GTM-M4NPF2L4` was empty (`"tags":[]`), so no GA4 requests were sent.

## What changed in this repo

- All HTML pages use `GTM-W465H4F7` in the head script and the noscript iframe.
- `site-config.js` uses `gtmId: 'GTM-W465H4F7'`.
- `scripts/verify-google.js` and `scripts/verify-ga4.js` now check the old container.

## Verify after deploy

```powershell
node scripts/verify-google.js https://keepflow.in
node scripts/verify-ga4.js https://keepflow.in G-11DHLHNSE7
```

`verify-google.js` checks exactly one GTM installation per page.  
`verify-ga4.js` checks that the published container contains `G-11DHLHNSE7` and that the browser sends requests to GA4 endpoints.

If `verify-ga4.js` fails after deploy:
1. Confirm GTM container `GTM-W465H4F7` is published (not just saved as draft).
2. Confirm `G-11DHLHNSE7` belongs to the correct GA4 property/web stream for `keepflow.in`.
3. Check GA4 internal traffic filters, data filters and consent settings.
4. Check the test browser for ad blockers/privacy extensions.

## Other side (full application)

This repo is the marketing website only. The full application needs its own GA4/GTM or app-side SDK integration using the same property if unified reporting is desired.

Safe event names (no PII): `waitlist_form_start`, `waitlist_form_submit`, `waitlist_form_success`, `waitlist_form_error`, `cta_click`, `signup_start`, `signup_complete`, `agent_task_start`, `agent_task_complete`, `approval_gate_shown`, `approval_confirmed`, `approval_declined`.
