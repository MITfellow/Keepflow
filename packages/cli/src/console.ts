/**
 * Dev Console asset resolution (M6 CLI).
 *
 * Canonical assets live in `src/console/` (index.html, app.js, styles.css)
 * and are copied next to the built output by the package build script.
 * When neither location exists (e.g. `tsc` build without the copy step),
 * the emulator serves a minimal embedded fallback page so the control
 * API — the load-bearing surface — still works from a bare dist.
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { Emulator } from "./emulator.js";

function consoleDirCandidates(): string[] {
  const dirs: string[] = [];
  for (const rel of ["./console/", "../src/console/"]) {
    try {
      dirs.push(fileURLToPath(new URL(rel, import.meta.url)));
    } catch {
      // try next anchor
    }
  }
  return dirs;
}

export function readConsoleAssetFile(name: string): string | null {
  const safe = name.replace(/[^A-Za-z0-9._-]/g, "");
  for (const dir of consoleDirCandidates()) {
    const file = `${dir.replace(/[/\\]+$/, "")}/${safe}`;
    if (existsSync(file)) return readFileSync(file, "utf8");
  }
  return null;
}

/** Serve the real console page when present; else the fallback shell. */
export function renderConsoleFallback(emulator: Emulator): string {
  const real = readConsoleAssetFile("index.html");
  if (real !== null) return real;
  const banner = escapeHtml(emulator.banner);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>AgentStore Dev Console (fallback)</title><style>body{font-family:system-ui;margin:2rem;line-height:1.5}</style></head>
<body><h1>AgentStore Dev Console</h1>
<p role="status">${banner} — fallback page (src/console assets not found in this build). The JSON control API under /api/ is fully functional.</p>
<h2>Runs</h2><ul id="run-list"></ul>
<h2>Step tree</h2><ol id="step-tree"></ol>
<label>Event scrubber <input type="range" id="event-scrubber" min="0" value="0"></label>
<pre id="event-json">{}</pre>
<section id="ui-preview"><h2>Agent UI preview</h2></section>
<section id="hitl-panel"><h2>Approvals (HITL)</h2><div id="hitl-list"></div></section>
<form id="signal-form"><h2>Deliver signal</h2>
<label>Signal name <input id="signal-name" required></label>
<label>Payload (JSON) <input id="signal-payload" value="null"></label>
<button type="submit" id="signal-submit">Deliver signal</button></form>
<p id="cost-totals"></p>
<script>
async function loadRuns(){
 const r=await fetch('/api/runs'); const d=await r.json();
 const ul=document.getElementById('run-list'); ul.textContent='';
 for(const run of d.runs){ const li=document.createElement('li'); li.textContent=run.runId+' — '+run.state; li.onclick=()=>loadRun(run.runId); ul.append(li); }
}
async function loadRun(id){
 const r=await fetch('/api/runs/'+encodeURIComponent(id)+'/events'); const d=await r.json();
 const scrub=document.getElementById('event-scrubber'); scrub.max=String(Math.max(0,d.events.length-1));
 scrub.oninput=()=>{ document.getElementById('event-json').textContent=JSON.stringify(d.events[Number(scrub.value)],null,2); };
 const tree=document.getElementById('step-tree'); tree.textContent='';
 for(const e of d.events){ const li=document.createElement('li'); li.textContent=e.kind+' '+(e.step_path||''); tree.append(li); }
 document.getElementById('cost-totals').textContent='events: '+d.events.length;
}
document.getElementById('signal-form').addEventListener('submit',async(ev)=>{ev.preventDefault();alert('fallback page: use the JSON API POST /api/runs/:id/signal');});
loadRuns();
</script></body></html>`;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
