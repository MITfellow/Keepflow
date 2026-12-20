# Verification

Passed npm run build, npx tsc --noEmit, npm audit (0 advisories at test time), and node checks.mjs on local Node server with test storage. Automated Chromium checks:

- Hero poster and document width at 360, 390, 430, 768, 1024, 1280, 1440, 1920 and 2560 CSS pixels. Screenshots reviewed at representative sizes.
- Next/previous project, open viewer, select Copper, focus stage, reset, cycle models, close; comparison slider keyboard input. UI smoke checks, not color or geometry accuracy measurements.
- Successful route loads for product, solutions, showcase and its three projects, pricing, access, guide, legal, contact, about. Mobile navigation and Escape.
- Real early access test request accepted, empty payload rejected (422), simulated network failure displayed an error, WebGL disabled showed poster and allowed exit. Console errors from intentionally blocked fetch and context are expected.

Not fully verified: real touch hardware, Safari/Firefox, fullscreen and downloads, every pointer gesture and link, keyboard and screen reader audit, contrast audit, long-session memory, slow network, production endpoints and legal/asset approvals. No test of unavailable AI, authentication, video or app handoff. Not a production readiness certification.
