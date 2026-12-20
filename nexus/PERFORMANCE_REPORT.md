# Local performance snapshot

Production Vite 7.3.8 build: 885.45 kB HTML with inline JS/CSS/font, 271.68 kB estimated gzip. Hero WebP about 232 KiB desktop or 80 KiB mobile. No video payload. Exact asset sizes in ASSET_REQUIREMENTS.md. The included Node server needs a compressing proxy for gzip delivery.

One local Playwright Chromium run on the sandbox, 1440 × 900, reduced motion, no throttling, local HTTP, 1.2-second observation window: LCP candidate 252 ms, cumulative observed non-input layout shift 0.001414. Not field metrics, not a percentile, not representative of production networks. No INP, separate JS transfer, GPU memory, iOS performance, Lighthouse or real-device data collected.

The single-file plugin bundles Three.js initially. Renderer and procedural geometry are created on studio activation. Instancing limits draw calls; pixel ratio is capped at 1.7. Static camera views render on change. Unmount disposes the renderer, controls, geometry, instanced meshes, lighting maps and materials. Verify memory with repeated studio use on target GPUs. For production consider splitting the viewer when single-file delivery is unnecessary.
