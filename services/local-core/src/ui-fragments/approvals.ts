/**
 * UI fragment: approvals (desktop-interactions §1, reduced to the
 * fragment contract).
 *
 * Host contract:
 * - Insert `FRAGMENT.html` once, inject `FRAGMENT.css`, load
 *   `FRAGMENT.js` (classic script, no imports, no deps).
 * - Call `window.dxRenderApproval(container, approval, { onDecision })`
 *   per approval. `container` is the slot the card renders into;
 *   repeated calls append, and re-rendering the same approval id into
 *   the same container replaces the previous card/outcome in place.
 * - `approval` fields (all optional except as noted): `approvalId`/`id`,
 *   `title`/`summary`, `detail` (exact action text; string, or a small
 *   object with text/command/action/preview/description/prompt fields),
 *   `risk` (`low|none|medium|high|critical`; missing/unknown is treated
 *   as high), `scopes` (subset/order of `once|deny|task|project`;
 *   defaults to once+deny), `cwd`/`projectPath`, `profile`/`profileName`,
 *   `agentName`/`agent`/`agentEntry`, `provenance`/`requestedBy`,
 *   `toolId`, `stepPath`, `reason`/`prompt`/`description`,
 *   `affectedResources`/`affects`, `pendingCount`/`waitingCount`,
 *   `protected`/`rememberDisabled`, `outsideWorkspace`, and resolved
 *   state via `resolved:true`, `status` (`approved|denied|expired|...`),
 *   `decision`, or `outcome` (verbatim outcome line).
 * - `onDecision(decision, approval)` fires once per decision with the
 *   canonical token (`once|deny|task|project`, unknown scope tokens pass
 *   through). If it returns a promise, the outcome line replaces the
 *   card only on fulfilment; rejection (or a synchronous throw) restores
 *   the buttons with a retry note. Returns the rendered card or outcome
 *   element (null for invalid input).
 *
 * Rendering is textContent-only: every approval string is assigned via
 * `textContent`, never parsed as markup. Button order is always Deny
 * (leftmost), Approve once, For this task, For this project, following
 * the scopes array. Approve once is filled-primary only at low risk;
 * at medium+ Deny receives initial focus (high/critical/unknown also
 * render Deny as the filled primary, per §1.3). All buttons are
 * 36px tall pills. Each pending card leads with a visually hidden
 * role="alert" line ("Approval needed: <title>") so arrival is
 * announced even when focus goes straight to Deny; the container
 * waiting-count badge (role="status") announces count changes only.
 * Enter inside a card is always claimed and denies when Deny is
 * offered — it never activates a focused Approve button (§1.5).
 */

export interface UiFragment {
  id: string;
  html: string;
  css: string;
  js: string;
}

export type DxApprovalDecision = "once" | "deny" | "task" | "project";

export interface DxApproval {
  approvalId?: string;
  id?: string;
  title?: string;
  summary?: string;
  detail?: string;
  reason?: string;
  prompt?: string;
  description?: string;
  risk?: string;
  scopes?: string[];
  cwd?: string;
  projectPath?: string;
  profile?: string;
  profileName?: string;
  agent?: string;
  agentName?: string;
  agentEntry?: string;
  provenance?: string;
  requestedBy?: string;
  toolId?: string;
  stepPath?: string;
  affectedResources?: string[] | string;
  affects?: string[] | string;
  pendingCount?: number;
  waitingCount?: number;
  protected?: boolean;
  rememberDisabled?: boolean;
  outsideWorkspace?: boolean;
  resolved?: boolean;
  status?: string;
  decision?: string;
  outcome?: string;
  [key: string]: unknown;
}

export const FRAGMENT: UiFragment = {
  id: "approvals",
  html: `<section class="dx-approvals" data-fragment="approvals" aria-label="Approvals"><p class="dx-approvals-empty" role="status">No approvals waiting.</p></section>`,
  css: `.dx-approvals { margin: 0; }
[data-fragment="approvals"] { margin: 0; }
.dx-approvals:has(> .dx-approvals-empty) { display: none; }
.dx-approvals-empty { color: var(--muted, #515154); margin: 0; }
.dx-approvals-pending {
  display: inline-flex;
  align-items: center;
  box-sizing: border-box;
  height: 24px;
  margin: 0 0 8px;
  padding: 0 8px;
  border: 1px solid var(--border-strong, #86868b);
  border-radius: 999px;
  background: var(--paper, #ffffff);
  color: var(--muted, #515154);
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
}
.dx-approvals-pending[hidden] { display: none !important; }
.dx-approval-card {
  border: 1px solid var(--border, #d2d2d7);
  border-radius: 12px;
  padding: 12px 14px;
  margin: 8px 0;
  background: var(--inset, #f5f5f7);
  color: var(--ink, #1d1d1f);
}
.dx-visually-hidden,
.dx-approval-alert {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  clip-path: inset(50%);
  border: 0;
  white-space: nowrap;
}
.dx-approval-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dx-approval-title { margin: 0; font-size: 14px; font-weight: 600; line-height: 1.4; overflow-wrap: anywhere; }
.dx-risk-chip {
  display: inline-flex;
  align-items: center;
  box-sizing: border-box;
  gap: 6px;
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--border-strong, #86868b);
  border-radius: 999px;
  background: var(--paper, #ffffff);
  color: var(--ink, #1d1d1f);
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
}
.dx-risk-dot { width: 8px; height: 8px; border-radius: 999px; flex: none; }
.dx-risk--low .dx-risk-dot { background: #1a7f37; }
.dx-risk--medium .dx-risk-dot { background: #b7791f; }
.dx-risk--high .dx-risk-dot { background: #b3261e; }
.dx-risk--critical .dx-risk-dot { background: #7f1d1d; }
.dx-risk--unknown .dx-risk-dot { background: #b3261e; }
.dx-approval-detail {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  overflow-y: auto;
  max-height: 12rem;
  margin: 8px 0 0;
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 12.5px;
  background: var(--paper, #ffffff);
  border: 1px solid var(--border, #d2d2d7);
  border-radius: 8px;
  padding: 8px 10px;
  line-height: 1.5;
}
.dx-approval-provenance { margin: 8px 0 0; color: var(--muted, #515154); font-size: 12.5px; line-height: 1.5; overflow-wrap: anywhere; }
.dx-approval-meta {
  display: grid;
  gap: 4px;
  margin: 8px 0 0;
  padding: 8px 10px;
  border: 1px solid var(--border, #d2d2d7);
  border-radius: 8px;
  background: var(--paper, #ffffff);
  color: var(--muted, #515154);
  font-size: 12.5px;
  line-height: 1.5;
}
.dx-approval-meta > div { display: flex; flex-wrap: wrap; gap: 2px 8px; }
.dx-approval-meta dt { color: var(--ink, #1d1d1f); font-weight: 500; min-width: 6rem; }
.dx-approval-meta dd { margin: 0; overflow-wrap: anywhere; }
.dx-mono { font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; }
.dx-approval-reason { margin: 8px 0 0; color: var(--muted, #515154); font-size: 12.5px; line-height: 1.5; overflow-wrap: anywhere; }
.dx-approval-warning {
  margin: 8px 0 0;
  padding-left: 8px;
  border-left: 3px solid #b7791f;
  color: var(--ink, #1d1d1f);
  font-size: 12.5px;
  line-height: 1.5;
}
.dx-approval-protected-note { margin: 8px 0 0; color: var(--muted, #515154); font-size: 12.5px; line-height: 1.5; }
.dx-approval-note { margin: 8px 0 0; color: var(--muted, #515154); font-size: 12.5px; line-height: 1.5; }
.dx-approval-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
.dx-approval-binding { margin: 8px 0 0; color: var(--muted, #515154); font-size: 12.5px; line-height: 1.5; }
.dx-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  height: 36px;
  min-width: 44px;
  padding: 0 14px;
  border-radius: 999px;
  border: 1px solid var(--ink, #1d1d1f);
  background: var(--paper, #ffffff);
  color: var(--ink, #1d1d1f);
  font: inherit;
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
}
.dx-btn:hover { background: var(--inset, #f5f5f7); }
.dx-btn--primary { background: var(--ink, #1d1d1f); color: var(--paper, #ffffff); }
.dx-btn--primary:hover { background: var(--ink-hover, #3a3a3c); }
.dx-btn:disabled {
  opacity: 1;
  background: var(--inset, #f5f5f7);
  color: var(--muted, #515154);
  border-color: var(--border, #d2d2d7);
  cursor: not-allowed;
}
.dx-approval-outcome {
  margin: 8px 0;
  padding: 6px 0;
  color: var(--muted, #515154);
  font-size: 13px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.dx-approval-outcome--deny { color: var(--muted, #515154); }
.dx-approval-card:focus,
.dx-approval-card:focus-visible,
.dx-approval-outcome:focus-visible,
.dx-btn:focus-visible { outline: 3px solid var(--accent, #0066cc); outline-offset: 2px; }
/* Exact-UI pass (W1-6): pending = warn tint (desktop spec §4.3); a card
   still carrying its decision actions is pending, a resolved card shows
   only the outcome line. Deny keeps the primary ink treatment on high
   risk (JS adds dx-btn--primary); focus starts on deny (JS contract). */
.dx-approval-card:has(> .dx-approval-actions) {
  border-color: var(--warn-ink, #7a4a00);
  background: var(--warn-bg, #fdf3e3);
}
.dx-approval-card:has(> .dx-approval-actions) .dx-approval-title { font-size: 15px; }
.dx-approval-card .dx-approval-detail {
  border-radius: 8px; background: var(--paper, #ffffff);
  border: 1px solid var(--border, #d2d2d7);
}
@media (max-width: 560px) {
  .dx-approval-actions { flex-direction: column; align-items: stretch; }
  .dx-approval-actions .dx-btn { width: 100%; min-height: 44px; }
  .dx-approval-meta dt { min-width: 0; flex: 1 1 100%; }
}
`,
  js: `"use strict";
var root = typeof window !== "undefined" ? window : (typeof globalThis !== "undefined" ? globalThis : {});
var NL = String.fromCharCode(10);
var containers = new (typeof WeakMap !== "undefined" ? WeakMap : Map)();

function str(v) { return typeof v === "string" ? v : ""; }
function trimmed(v) { return str(v).trim(); }
function nonEmpty(v) { var s = trimmed(v); return s.length > 0 ? s : ""; }
function pickText() {
  for (var i = 0; i < arguments.length; i += 1) {
    var s = nonEmpty(arguments[i]);
    if (s) return s;
  }
  return "";
}
function pickNumber() {
  for (var i = 0; i < arguments.length; i += 1) {
    var v = arguments[i];
    if (typeof v === "number" && isFinite(v)) return v;
  }
  return null;
}
function makeEl(tag, cls) {
  var node = document.createElement(tag);
  if (cls) node.className = cls;
  return node;
}
function firstChildOf(node) {
  if (node.children && node.children.length > 0) return node.children[0];
  return node.firstChild || null;
}
function detach(node) {
  if (!node) return;
  var parent = node.parentNode;
  if (parent && typeof parent.removeChild === "function") {
    try { parent.removeChild(node); return; } catch (err) { /* fall through */ }
  }
  if (typeof node.remove === "function") {
    try { node.remove(); } catch (err) { /* already detached */ }
  }
}
function insertInto(parent, node, ref) {
  if (ref && typeof parent.insertBefore === "function") parent.insertBefore(node, ref);
  else parent.appendChild(node);
}
function safeFocus(node) {
  try { if (node && typeof node.focus === "function") node.focus(); } catch (err) { /* not focusable */ }
}
function hasClass(node, cls) {
  var c = str(node.className);
  return (" " + c + " ").indexOf(" " + cls + " ") >= 0;
}
function removeByClass(container, cls) {
  if (!container.children) return;
  for (var i = container.children.length - 1; i >= 0; i -= 1) {
    if (hasClass(container.children[i], cls)) detach(container.children[i]);
  }
}
function findByApprovalId(container, id) {
  if (!container.children || !id) return null;
  for (var i = 0; i < container.children.length; i += 1) {
    var child = container.children[i];
    if (typeof child.getAttribute === "function" && child.getAttribute("data-approval-id") === id) return child;
  }
  return null;
}
function findNextPending(container) {
  if (!container.children) return null;
  for (var i = 0; i < container.children.length; i += 1) {
    if (hasClass(container.children[i], "dx-approval-card")) return container.children[i];
  }
  return null;
}
function focusCardLike(card) {
  if (!card) return;
  if (card.dxRiskLevel && card.dxRiskLevel !== "low" && card.dxDenyButton) safeFocus(card.dxDenyButton);
  else safeFocus(card);
}
function firstLine(text) {
  var s = str(text);
  var idx = s.indexOf(NL);
  var line = idx >= 0 ? s.slice(0, idx) : s;
  if (line.length > 0 && line.charCodeAt(line.length - 1) === 13) line = line.slice(0, line.length - 1);
  return line.trim();
}
function riskInfo(raw) {
  var r = trimmed(raw).toLowerCase();
  if (r === "low" || r === "none") return { level: "low", label: "Low risk", cls: "dx-risk--low" };
  if (r === "medium" || r === "med") return { level: "medium", label: "Medium risk", cls: "dx-risk--medium" };
  if (r === "high") return { level: "high", label: "High risk", cls: "dx-risk--high" };
  if (r === "critical" || r === "crit") return { level: "critical", label: "Critical risk", cls: "dx-risk--critical" };
  return { level: "unknown", label: "Risk not recorded — treat as high", cls: "dx-risk--unknown" };
}
function normalizeDecision(raw) {
  var d = trimmed(raw).toLowerCase();
  if (d === "once" || d === "approve" || d === "allow" || d === "yes") return "once";
  if (d === "deny" || d === "denied" || d === "reject" || d === "rejected") return "deny";
  if (d === "task" || d === "for-this-task" || d === "this-task") return "task";
  if (d === "project" || d === "for-this-project" || d === "this-project") return "project";
  return trimmed(raw);
}
function buttonLabel(decision) {
  if (decision === "once") return "Approve once";
  if (decision === "deny") return "Deny";
  if (decision === "task") return "For this task";
  if (decision === "project") return "For this project";
  return decision;
}
function outcomeLabel(decision) {
  if (decision === "once" || decision === "approve" || decision === "allow") return "Approved once";
  if (decision === "approved") return "Approved";
  if (decision === "deny" || decision === "denied") return "Denied";
  if (decision === "task") return "Approved for this task";
  if (decision === "project") return "Approved for this project";
  return "Resolved";
}
function detailTextOf(approval) {
  var d = approval.detail;
  if (typeof d === "string") return d;
  if (d && typeof d === "object") {
    var fields = ["text", "command", "action", "preview", "description", "prompt", "title"];
    for (var i = 0; i < fields.length; i += 1) {
      var value = nonEmpty(d[fields[i]]);
      if (value) return value;
    }
    try {
      var json = JSON.stringify(d);
      if (json && json !== "{}" && json !== "null") return json;
    } catch (err) { /* fall through */ }
    return "";
  }
  return pickText(approval.command, approval.action, approval.preview);
}
function resolvedInfoOf(approval) {
  var outcome = nonEmpty(approval.outcome);
  if (outcome) return { resolved: true, outcome: outcome, decision: "" };
  var status = trimmed(approval.status).toLowerCase();
  if (status === "expired") return { resolved: true, outcome: "", decision: "expired" };
  if (approval.resolved === true) {
    var dec = pickText(approval.decision, status);
    return { resolved: true, outcome: "", decision: dec || "resolved" };
  }
  var terminal = ["once", "deny", "task", "project", "approve", "allow", "approved", "denied"];
  if (terminal.indexOf(status) >= 0) return { resolved: true, outcome: "", decision: status };
  return { resolved: false, outcome: "", decision: "" };
}
function stateFor(container) {
  var state = containers.get(container);
  if (!state) {
    state = { count: 0, override: null, badge: null };
    containers.set(container, state);
  }
  return state;
}
function ensureBadge(container, state) {
  if (state.badge && state.badge.parentNode === container) return state.badge;
  var badge = makeEl("p", "dx-approvals-pending");
  badge.setAttribute("role", "status");
  badge.hidden = true;
  badge.textContent = "";
  insertInto(container, badge, firstChildOf(container));
  state.badge = badge;
  return badge;
}
function updateBadge(container, state) {
  var total = state.override !== null ? state.override : state.count;
  if (total > 0) {
    var badge = ensureBadge(container, state);
    badge.hidden = false;
    badge.textContent = total === 1 ? "1 approval waiting" : String(total) + " approvals waiting";
  } else if (state.badge) {
    state.badge.hidden = true;
    state.badge.textContent = "";
  }
}
function buildOutcome(approvalId, decisionRaw, detailText, titleText, info) {
  var p = makeEl("p", "dx-approval-outcome");
  var dec = trimmed(decisionRaw);
  var norm = normalizeDecision(dec);
  p.className += norm === "deny" || dec === "denied" ? " dx-approval-outcome--deny" : " dx-approval-outcome--approve";
  p.setAttribute("role", "status");
  p.setAttribute("tabindex", "-1");
  if (approvalId) p.setAttribute("data-approval-id", approvalId);
  var text = "";
  if (info && info.outcome) {
    text = info.outcome;
  } else if (dec === "expired") {
    text = "This approval expired and was denied. Nothing ran.";
  } else {
    var label = outcomeLabel(dec);
    var suffix = firstLine(detailText);
    if (!suffix && titleText && titleText !== "Approval needed") suffix = firstLine(titleText);
    text = suffix ? label + " — " + suffix : label;
  }
  p.textContent = text;
  return p;
}

function dxRenderApproval(container, approval, options) {
  if (!container || !approval || typeof approval !== "object") return null;
  var opts = options && typeof options === "object" ? options : {};
  var onDecision = typeof options === "function" ? options : (typeof opts.onDecision === "function" ? opts.onDecision : null);
  var approvalId = pickText(approval.approvalId, approval.id);
  var titleText = pickText(approval.title, approval.summary) || "Approval needed";
  var detailText = detailTextOf(approval);
  var risk = riskInfo(approval.risk);
  var isLow = risk.level === "low";
  var info = resolvedInfoOf(approval);
  var state = stateFor(container);
  var explicitPending = pickNumber(approval.pendingCount, approval.waitingCount, opts.pendingCount, opts.waitingCount);
  var existing = approvalId ? findByApprovalId(container, approvalId) : null;
  removeByClass(container, "dx-approvals-empty");

  function swapIn(node) {
    if (existing) {
      var wasCounted = !!existing.dxCounted;
      insertInto(container, node, existing);
      detach(existing);
      if (wasCounted) state.count = Math.max(0, state.count - 1);
    } else {
      container.appendChild(node);
    }
  }

  if (info.resolved) {
    var outcomeEl = buildOutcome(approvalId, info.decision, detailText, titleText, info);
    swapIn(outcomeEl);
    if (explicitPending !== null) state.override = explicitPending;
    updateBadge(container, state);
    return outcomeEl;
  }

  var protectedRemember = approval.protected === true || approval.rememberDisabled === true;
  var agentName = pickText(approval.agentName, approval.agent);
  var entryText = pickText(approval.agentEntry, approval.entry);
  var agentDisplay = agentName && entryText && entryText !== agentName ? agentName + " · " + entryText : (agentName || entryText);
  var explicitProv = pickText(approval.provenance, approval.requestedBy);
  var toolText = pickText(approval.toolId, approval.tool);
  var stepText = pickText(approval.stepPath, approval.step);

  var card = makeEl("div", "dx-approval-card");
  card.setAttribute("tabindex", "-1");
  card.tabIndex = -1;
  if (approvalId) card.setAttribute("data-approval-id", approvalId);
  card.setAttribute("data-risk", risk.level);
  card.dxRiskLevel = risk.level;

  var alertLine = makeEl("p", "dx-approval-alert dx-visually-hidden");
  alertLine.setAttribute("role", "alert");
  alertLine.textContent = "Approval needed: " + titleText;
  card.appendChild(alertLine);

  var head = makeEl("div", "dx-approval-head");
  var title = makeEl("p", "dx-approval-title");
  title.textContent = titleText;
  head.appendChild(title);
  var chip = makeEl("span", "dx-risk-chip " + risk.cls);
  var dot = makeEl("span", "dx-risk-dot");
  dot.setAttribute("aria-hidden", "true");
  dot.textContent = "";
  var chipLabel = makeEl("span", "dx-risk-label");
  chipLabel.textContent = risk.label;
  chip.appendChild(dot);
  chip.appendChild(chipLabel);
  head.appendChild(chip);
  card.appendChild(head);

  if (detailText.trim().length > 0) {
    var detail = makeEl("pre", "dx-approval-detail");
    detail.textContent = detailText;
    card.appendChild(detail);
  }

  var provParts = [];
  if (explicitProv) {
    provParts.push(explicitProv);
  } else {
    if (agentDisplay) provParts.push("Agent: " + agentDisplay);
    if (toolText) provParts.push(toolText);
    if (stepText) provParts.push("Step: " + stepText);
  }
  if (provParts.length > 0) {
    var prov = makeEl("p", "dx-approval-provenance");
    prov.textContent = provParts.join(" · ");
    card.appendChild(prov);
  }

  var rows = [];
  var cwdText = pickText(approval.cwd, approval.projectPath, approval.workingDirectory);
  if (cwdText) rows.push({ term: "In", value: cwdText, mono: true });
  if (explicitProv && agentDisplay) rows.push({ term: "Agent", value: agentDisplay, mono: false });
  var profileText = pickText(approval.profile, approval.profileName, approval.agentProfile);
  if (profileText) rows.push({ term: "Profile", value: profileText, mono: false });
  var affectsRaw = Array.isArray(approval.affectedResources) ? approval.affectedResources.join(", ") : pickText(approval.affectedResources, approval.affects);
  var affectsText = nonEmpty(affectsRaw);
  if (affectsText) rows.push({ term: "Affects", value: affectsText, mono: false });
  if (rows.length > 0) {
    var meta = makeEl("dl", "dx-approval-meta");
    rows.forEach(function (row) {
      var wrap = makeEl("div", "");
      var dt = makeEl("dt", "");
      dt.textContent = row.term;
      var dd = makeEl("dd", row.mono ? "dx-mono" : "");
      dd.textContent = row.value;
      wrap.appendChild(dt);
      wrap.appendChild(dd);
      meta.appendChild(wrap);
    });
    card.appendChild(meta);
  }

  var reasonText = pickText(approval.reason, approval.prompt, approval.description);
  if (reasonText) {
    var reason = makeEl("p", "dx-approval-reason");
    reason.textContent = "Agent's reason: " + reasonText;
    card.appendChild(reason);
  }

  if (approval.outsideWorkspace === true) {
    var warning = makeEl("p", "dx-approval-warning");
    warning.textContent = "Actions outside this workspace cannot be undone.";
    card.appendChild(warning);
  }

  if (protectedRemember) {
    var protectedNote = makeEl("p", "dx-approval-protected-note");
    protectedNote.textContent = "Remembering isn't offered for protected files. Each access needs its own approval — that's deliberate.";
    card.appendChild(protectedNote);
  }

  var note = makeEl("p", "dx-approval-note");
  note.textContent = approvalId ? "Waiting for your decision." : "This approval has no id and cannot be answered here.";
  card.appendChild(note);

  var rawScopes = Array.isArray(approval.scopes) && approval.scopes.length > 0 ? approval.scopes : ["once", "deny"];
  var seen = {};
  var tokens = [];
  rawScopes.forEach(function (scope) {
    var raw = trimmed(scope);
    if (!raw) return;
    var tok = normalizeDecision(raw);
    var key = tok.toLowerCase();
    if (seen[key]) return;
    seen[key] = true;
    tokens.push(tok);
  });
  var ordered = [];
  ["deny", "once", "task", "project"].forEach(function (want) {
    tokens.forEach(function (tok) {
      if (tok === want && ordered.indexOf(tok) < 0) ordered.push(tok);
    });
  });
  tokens.forEach(function (tok) {
    if (ordered.indexOf(tok) < 0) ordered.push(tok);
  });
  if (ordered.length === 0) ordered = ["deny", "once"];

  var record = { done: false, finished: false, counted: false, buttons: {}, denyButton: null };
  function setAllDisabled(value) {
    ordered.forEach(function (tok) {
      var btn = record.buttons[tok];
      if (!btn) return;
      btn.disabled = value;
      if (!value && protectedRemember && (tok === "task" || tok === "project")) btn.disabled = true;
      if (!value && !approvalId) btn.disabled = true;
    });
  }
  function finish(decision) {
    if (record.finished) return;
    record.finished = true;
    var outcomeNode = buildOutcome(approvalId, decision, detailText, titleText, null);
    insertInto(container, outcomeNode, card);
    detach(card);
    if (record.counted) {
      record.counted = false;
      card.dxCounted = false;
      state.count = Math.max(0, state.count - 1);
      if (state.override !== null) state.override = Math.max(0, state.override - 1);
    }
    updateBadge(container, state);
    var next = findNextPending(container);
    if (next) focusCardLike(next);
  }
  function decide(decision) {
    if (record.done || record.finished) return;
    var btn = record.buttons[decision];
    if (btn && btn.disabled) return;
    record.done = true;
    setAllDisabled(true);
    note.textContent = "Sending decision…";
    var result = null;
    try {
      if (onDecision) result = onDecision(decision, approval);
    } catch (err) {
      record.done = false;
      setAllDisabled(false);
      note.textContent = "Could not send decision. Choose again.";
      return;
    }
    function ok() { finish(decision); }
    function bad() {
      record.done = false;
      setAllDisabled(false);
      note.textContent = "Could not send decision. Choose again.";
    }
    if (result && typeof result.then === "function") result.then(ok, bad);
    else ok();
  }

  var actions = makeEl("div", "dx-approval-actions");
  actions.setAttribute("role", "group");
  actions.setAttribute("aria-label", "Approval decision");
  ordered.forEach(function (tok) {
    var btn = makeEl("button", "dx-btn dx-approval-btn");
    btn.type = "button";
    btn.textContent = buttonLabel(tok);
    btn.setAttribute("data-decision", tok);
    var isPrimary = (tok === "once" && isLow) || (tok === "deny" && (risk.level === "high" || risk.level === "critical" || risk.level === "unknown"));
    if (isPrimary) btn.className += " dx-btn--primary";
    if (!approvalId) btn.disabled = true;
    if (protectedRemember && (tok === "task" || tok === "project")) btn.disabled = true;
    btn.addEventListener("click", function () { decide(tok); });
    record.buttons[tok] = btn;
    if (tok === "deny") record.denyButton = btn;
    actions.appendChild(btn);
  });
  card.appendChild(actions);
  card.dxDenyButton = record.denyButton || null;

  var binding = makeEl("p", "dx-approval-binding");
  binding.textContent = "Approving binds to this exact action. If anything changes, you'll be asked again.";
  card.appendChild(binding);

  function claimKey(ev) {
    if (typeof ev.preventDefault === "function") ev.preventDefault();
    if (typeof ev.stopPropagation === "function") ev.stopPropagation();
  }

  card.addEventListener("keydown", function (event) {
    if (event.defaultPrevented) return;
    if (record.done || record.finished) return;
    var target = event.target;
    if (target) {
      var tag = str(target.tagName).toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (target.isContentEditable) return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    var key = str(event.key);
    if (!key) return;
    var lower = key.length === 1 ? key.toLowerCase() : key;
    var map = { y: "once", n: "deny", t: "task", p: "project" };
    var tok = map[lower];
    if (tok && record.buttons[tok]) {
      claimKey(event);
      decide(tok);
      return;
    }
    if (key === "Enter") {
      claimKey(event);
      if (record.denyButton) decide("deny");
    } else if (key === "Escape" && record.denyButton) {
      claimKey(event);
      decide("deny");
    }
  });

  swapIn(card);
  record.counted = true;
  card.dxCounted = true;
  state.count += 1;
  if (explicitPending !== null) state.override = explicitPending;
  updateBadge(container, state);
  if (!isLow && record.denyButton && !record.denyButton.disabled) safeFocus(record.denyButton);
  else safeFocus(card);
  return card;
}

root.dxRenderApproval = dxRenderApproval;
`,
};
