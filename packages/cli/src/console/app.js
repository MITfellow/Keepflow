"use strict";
/* AgentStore Dev Console — vanilla JS, no build step, no external assets.
   All agent-supplied text is inserted via textContent (never innerHTML with
   untrusted markup), so rendered Markdown/Code/Callout content is inert. */

const $ = (id) => document.getElementById(id);
const state = { runs: [], selectedRunId: null, events: [], messages: [], health: null };

const UI_TYPES = new Set([
  "Markdown", "CodeBlock", "CodeDiff", "Callout", "CitationList", "MetricCard",
  "DataTable", "Chart", "KeyValueList", "StatusBadge", "StepTimeline",
  "ProgressBar", "ArtifactPreview", "CostSummary", "ActionRow", "ApprovalCard",
  "InlineForm",
]);

const TOKEN = document.querySelector('meta[name="emulator-token"]')?.content || "";

async function fetchJson(path, init) {
  const headers = { ...((init && init.headers) || {}) };
  if (TOKEN) headers["x-emulator-token"] = TOKEN;
  const res = await fetch(path, { ...(init || {}), headers });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = { error: "unparsable", message: text }; }
  if (!res.ok) throw new Error(body.message || body.error || `HTTP ${res.status}`);
  return body;
}

function stepDepth(stepPath) {
  if (!stepPath) return 0;
  return stepPath.split(/[./]/).filter(Boolean).length;
}

function pendingApprovals(events) {
  const resolved = new Set();
  for (const e of events) {
    if (e.kind === "approval.resolved.completed" && e.payload && typeof e.payload.approval_id === "string") {
      resolved.add(e.payload.approval_id);
    }
  }
  const pending = [];
  for (const e of events) {
    if (e.kind === "approval.request.completed" && e.payload && typeof e.payload.approval_id === "string") {
      if (!resolved.has(e.payload.approval_id)) pending.push(e.payload.approval_id);
    }
  }
  return pending;
}

function costTotals(events) {
  let total = 0;
  const scan = (value) => {
    if (Array.isArray(value)) { value.forEach(scan); return; }
    if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) {
        if ((k === "costMinor" || k === "cost_minor" || k === "amount_minor" || k === "spent_minor") && typeof v === "number") total += v;
        else scan(v);
      }
    }
  };
  scan(events);
  return total;
}

function findUiComponents(value, out, depth) {
  if (depth > 12 || out.length > 60) return;
  if (Array.isArray(value)) { for (const v of value) findUiComponents(v, out, depth + 1); return; }
  if (value && typeof value === "object") {
    if (typeof value.type === "string" && UI_TYPES.has(value.type)) { out.push(value); return; }
    if (typeof value.kind === "string" && UI_TYPES.has(value.kind)) { out.push(value); return; }
    for (const v of Object.values(value)) findUiComponents(v, out, depth + 1);
  }
}

function renderUiComponent(component) {
  const wrap = document.createElement("div");
  wrap.className = "ui-component";
  const type = component.type || component.kind;
  const textOf = (v) => (typeof v === "string" ? v : v == null ? "" : String(v));
  switch (type) {
    case "Markdown": {
      const p = document.createElement("p");
      p.style.whiteSpace = "pre-wrap";
      p.textContent = textOf(component.text);
      wrap.append(p);
      break;
    }
    case "CodeBlock":
    case "CodeDiff": {
      const pre = document.createElement("pre");
      pre.textContent = textOf(component.code ?? component.diff);
      wrap.append(pre);
      break;
    }
    case "Callout": {
      wrap.className = "callout";
      wrap.dataset.tone = textOf(component.tone || "info");
      const p = document.createElement("p");
      p.textContent = textOf(component.text);
      wrap.append(p);
      break;
    }
    case "ProgressBar": {
      const bar = document.createElement("progress");
      const value = typeof component.value === "number" ? component.value : 0;
      bar.max = 100;
      bar.value = Math.max(0, Math.min(100, value));
      const label = document.createElement("p");
      label.textContent = textOf(component.label) + ` (${value}%)`;
      wrap.append(label, bar);
      break;
    }
    default: {
      const details = document.createElement("details");
      const summary = document.createElement("summary");
      summary.textContent = `${type} (preview as JSON)`;
      const pre = document.createElement("pre");
      pre.textContent = JSON.stringify(component, null, 2);
      details.append(summary, pre);
      wrap.append(details);
    }
  }
  return wrap;
}

function renderUiPreview() {
  const host = $("ui-preview");
  host.textContent = "";
  const components = [];
  for (const msg of state.messages) {
    if (msg && msg.method === "ui.render") findUiComponents(msg.params, components, 0);
  }
  for (const e of state.events) {
    if (e.kind && e.kind.includes("ui")) findUiComponents(e.payload, components, 0);
  }
  if (components.length === 0) {
    const p = document.createElement("p");
    p.className = "muted";
    p.textContent = "No UI render operations recorded for this run.";
    host.append(p);
    return;
  }
  const seen = new Set();
  for (const component of components) {
    const key = JSON.stringify(component);
    if (seen.has(key)) continue;
    seen.add(key);
    host.append(renderUiComponent(component));
  }
}

function renderHitl() {
  const host = $("hitl-list");
  host.textContent = "";
  const pending = pendingApprovals(state.events);
  if (pending.length === 0) {
    const p = document.createElement("p");
    p.className = "muted";
    p.textContent = state.events.length === 0 ? "No pending approvals." : "No pending approvals.";
    host.append(p);
    return;
  }
  if (state.health && state.health.replay) {
    const p = document.createElement("p");
    p.className = "muted";
    p.textContent = "Replay mode is read-only; approvals cannot be resolved here.";
    host.append(p);
    return;
  }
  for (const approvalId of pending) {
    const item = document.createElement("div");
    item.className = "hitl-item";
    item.dataset.approvalId = approvalId;
    const label = document.createElement("p");
    label.textContent = `Approval ${approvalId} is pending.`;
    const actions = document.createElement("div");
    actions.className = "actions";
    const approve = document.createElement("button");
    approve.type = "button";
    approve.textContent = "Approve";
    approve.dataset.action = "approve";
    approve.dataset.approvalId = approvalId;
    const deny = document.createElement("button");
    deny.type = "button";
    deny.className = "button-danger";
    deny.textContent = "Deny";
    deny.dataset.action = "deny";
    deny.dataset.approvalId = approvalId;
    actions.append(approve, deny);
    item.append(label, actions);
    host.append(item);
  }
}

function renderEventAt(index) {
  const events = state.events;
  const scrubber = $("event-scrubber");
  const clamped = events.length === 0 ? 0 : Math.max(0, Math.min(index, events.length - 1));
  scrubber.value = String(clamped);
  $("event-index").textContent = `${events.length === 0 ? 0 : clamped + 1} / ${events.length}`;
  $("event-json").textContent = events.length === 0 ? "{}" : JSON.stringify(events[clamped], null, 2);
  const items = $("step-tree").children;
  for (let i = 0; i < items.length; i += 1) {
    items[i].dataset.active = i === clamped ? "true" : "false";
  }
}

function renderSteps() {
  const tree = $("step-tree");
  tree.textContent = "";
  state.events.forEach((event, index) => {
    const li = document.createElement("li");
    li.style.marginLeft = `${stepDepth(event.step_path) * 1.25}rem`;
    li.textContent = `#${event.event_id ?? index} ${event.kind}${event.step_path ? ` — ${event.step_path}` : ""}`;
    li.addEventListener("click", () => renderEventAt(index));
    tree.append(li);
  });
}

async function loadRun(runId) {
  state.selectedRunId = runId;
  document.querySelectorAll("#run-list button").forEach((b) => {
    b.setAttribute("aria-current", b.dataset.runId === runId ? "true" : "false");
  });
  const [eventsBody, messagesBody] = await Promise.all([
    fetchJson(`/api/runs/${encodeURIComponent(runId)}/events`),
    fetchJson(`/api/runs/${encodeURIComponent(runId)}/messages`).catch(() => ({ messages: [] })),
  ]);
  state.events = Array.isArray(eventsBody.events) ? eventsBody.events : [];
  state.messages = Array.isArray(messagesBody.messages) ? messagesBody.messages : [];
  const run = state.runs.find((r) => r.runId === runId);
  $("run-meta").textContent = run
    ? `${run.runId} — ${run.agentId} — ${run.state} — ${run.eventCount} events`
    : runId;
  $("cost-totals").textContent = `Cost so far: ${costTotals(state.events)} minor units (from recorded events)`;
  const scrubber = $("event-scrubber");
  scrubber.max = String(Math.max(0, state.events.length - 1));
  renderSteps();
  renderEventAt(state.events.length - 1);
  renderUiPreview();
  renderHitl();
}

async function refreshRuns() {
  const body = await fetchJson("/api/runs");
  state.runs = Array.isArray(body.runs) ? body.runs : [];
  const list = $("run-list");
  list.textContent = "";
  $("run-empty").style.display = state.runs.length === 0 ? "" : "none";
  for (const run of state.runs) {
    const li = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.runId = run.runId;
    button.setAttribute("aria-current", state.selectedRunId === run.runId ? "true" : "false");
    const title = document.createElement("strong");
    title.textContent = run.runId;
    const detail = document.createElement("span");
    detail.textContent = `${run.agentId} — ${run.state} (${run.eventCount} events)`;
    button.append(title, detail);
    button.addEventListener("click", () => { void loadRun(run.runId); });
    li.append(button);
    list.append(li);
  }
  if (state.selectedRunId !== null && state.runs.some((r) => r.runId === state.selectedRunId)) {
    await loadRun(state.selectedRunId);
  } else if (state.runs.length > 0 && state.selectedRunId === null) {
    await loadRun(state.runs[0].runId);
  }
}

async function init() {
  try {
    state.health = await fetchJson("/api/health");
    $("model-banner").textContent = state.health.banner || state.health.modelKind || "unknown model";
    $("mode-banner").textContent = state.health.replay
      ? "Replay mode — read-only scrubber over a recorded bundle."
      : `Emulator runs dir: ${state.health.runsDir || ".agentstore/runs"}`;
  } catch (err) {
    $("model-banner").textContent = `emulator unreachable: ${err.message}`;
    return;
  }
  $("event-scrubber").addEventListener("input", (ev) => renderEventAt(Number(ev.target.value)));
  $("hitl-list").addEventListener("click", async (ev) => {
    const button = ev.target.closest("button[data-action]");
    if (!button || !state.selectedRunId) return;
    try {
      await fetchJson(`/api/runs/${encodeURIComponent(state.selectedRunId)}/approve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ approvalId: button.dataset.approvalId, decision: button.dataset.action === "deny" ? "denied" : "approved" }),
      });
      await refreshRuns();
    } catch (err) {
      $("signal-result").textContent = `approval failed: ${err.message}`;
    }
  });
  $("signal-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const result = $("signal-result");
    if (!state.selectedRunId) { result.textContent = "Select a run first."; return; }
    let payload;
    try { payload = JSON.parse($("signal-payload").value || "null"); }
    catch { result.textContent = "Payload is not valid JSON."; return; }
    try {
      const body = await fetchJson(`/api/runs/${encodeURIComponent(state.selectedRunId)}/signal`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: $("signal-name").value, payload }),
      });
      result.textContent = body.delivered ? "Signal delivered to the waiting step." : "Signal recorded (buffered; no step was waiting).";
      await refreshRuns();
    } catch (err) {
      result.textContent = `Signal failed: ${err.message}`;
    }
  });
  $("cancel-run").addEventListener("click", async () => {
    if (!state.selectedRunId) return;
    try {
      await fetchJson(`/api/runs/${encodeURIComponent(state.selectedRunId)}/cancel`, { method: "POST" });
      await refreshRuns();
    } catch (err) {
      $("signal-result").textContent = `Cancel failed: ${err.message}`;
    }
  });
  await refreshRuns();
  setInterval(() => { void refreshRuns().catch(() => undefined); }, 3000);
}

void init();
