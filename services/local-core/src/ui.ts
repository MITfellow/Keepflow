/**
 * Desktop shell assets served by Local Core (ADR-0017): `GET /`,
 * `GET /app.js`, `GET /app.css` are string constants from this module —
 * no asset files, no bundler, no inline script (CSP `script-src 'self'`
 * points at /app.js only).
 *
 * The shell is honest about what v1 is: a browser-served companion, not
 * a native app, and local execution does not happen here. Copy is plain
 * language; loading, error, and empty states are explicit; catalog and
 * local-agent names are rendered with textContent (never innerHTML), so
 * untrusted names from the cloud or disk cannot inject markup. All local
 * fetch calls carry the `x-agentstore-core: 1` header the daemon requires
 * on mutations (harmless on GETs).
 */

export const SHELL_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AgentStore Local Core</title>
<link rel="stylesheet" href="/app.css">
</head>
<body>
<header class="site-header">
  <span class="brand-mark" aria-hidden="true"><svg width="28" height="28" viewBox="0 0 28 28" fill="none" xmlns="http://www.w3.org/2000/svg"><rect x="2" y="2" width="24" height="24" rx="6" stroke="currentColor" stroke-width="2"/><circle cx="14" cy="14" r="3.5" fill="currentColor"/><path d="M14 5v4M14 19v4M5 14h4M19 14h4" stroke="currentColor" stroke-width="2"/></svg></span>
  <p class="brand-name">AgentStore Local Core</p>
</header>
<main class="shell">
  <h1>Your machine, connected to AgentStore</h1>
  <p class="honest-note">Local Core companion — agent execution runs in the cloud sandbox; this connects your machine to AgentStore.</p>

  <section class="panel" aria-labelledby="status-heading">
    <h2 id="status-heading">Connection status</h2>
    <p id="status-summary" role="status" aria-live="polite">Loading status…</p>
    <dl class="facts">
      <div><dt>Pairing</dt><dd id="status-paired">Unknown yet</dd></div>
      <div><dt>Cloud reachable</dt><dd id="status-cloud">Unknown yet</dd></div>
      <div><dt>Cloud address</dt><dd id="status-cloud-url">Not reported yet</dd></div>
      <div><dt>Local agent projects</dt><dd id="status-local-count">Not reported yet</dd></div>
    </dl>
    <p><button type="button" id="retry-button" class="button">Check again</button></p>
  </section>

  <section class="panel" id="not-paired" aria-labelledby="not-paired-heading" hidden>
    <h2 id="not-paired-heading">Not paired</h2>
    <p>This Local Core does not hold a portal token yet, so it cannot read your catalog. Pair it from a terminal — the token is read from an environment variable and is never shown on this page:</p>
    <p><code>agentstore local pair --token-env AGENTSTORE_TOKEN</code></p>
    <p>Then choose “Check again” above.</p>
  </section>

  <div id="paired-content" hidden>
    <section class="panel" aria-labelledby="cloud-agents-heading">
      <h2 id="cloud-agents-heading">Agents in your catalog</h2>
      <p id="cloud-agents-state" role="status" aria-live="polite">Loading agents…</p>
      <ul id="cloud-agents" class="agent-list"></ul>
    </section>

    <section class="panel" aria-labelledby="local-agents-heading">
      <h2 id="local-agents-heading">Local agent projects</h2>
      <p id="local-agents-state" role="status" aria-live="polite">Loading local projects…</p>
      <ul id="local-agents" class="agent-list"></ul>
    </section>
  </div>

  <section class="panel" aria-labelledby="sessions-heading">
    <h2 id="sessions-heading">Threads on this device</h2>
    <p id="sessions-state" role="status" aria-live="polite">Loading threads…</p>
    <ul id="sessions-list" class="agent-list"></ul>
    <div id="session-transcript" hidden>
      <h3 id="session-transcript-title" class="transcript-title">Transcript</h3>
      <p id="session-transcript-note" role="status" aria-live="polite" hidden>Part of this transcript was shortened to keep this page responsive.</p>
      <p id="session-transcript-state" role="status" aria-live="polite"></p>
      <div id="session-messages"></div>
    </div>
  </section>

  <p class="fine-print">Your paired token stays on this machine. This page never displays it, and the Local Core never logs it. Removing the token is a pairing change in the terminal; nothing here runs agents locally.</p>
</main>
<script src="/app.js" defer></script>
</body>
</html>
`;

export const APP_CSS = `:root {
  --ink: #1d1d1f;
  --paper: #ffffff;
  --inset: #f5f5f7;
  --muted: #515154;
  --border: #d2d2d7;
  --border-strong: #86868b;
  --accent: #0066cc;
  --accent-hover: #004f9f;
  --measure: 44rem;
}

* { box-sizing: border-box; }

body {
  margin: 0;
  background: var(--inset);
  color: var(--ink);
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, Helvetica, Arial, sans-serif;
  font-size: 16px;
  line-height: 1.55;
}

.site-header {
  display: flex;
  align-items: center;
  gap: 0.625rem;
  min-height: 44px;
  padding: 0.75rem 1rem;
  background: var(--paper);
  border-bottom: 1px solid var(--border);
}

.brand-mark { display: inline-flex; color: var(--ink); }
.brand-name { margin: 0; font-weight: 600; }

.shell { max-width: var(--measure); margin: 0 auto; padding: 1.5rem 1rem 3rem; }

h1 { font-size: 1.9rem; line-height: 1.2; letter-spacing: -0.01em; margin: 0.5rem 0 0.75rem; }
h2 { font-size: 1.15rem; margin: 0 0 0.75rem; }

.honest-note { font-size: 1.0625rem; margin: 0 0 1.5rem; }

.panel {
  background: var(--paper);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 1.25rem;
  margin-bottom: 1rem;
}

.facts { display: grid; grid-template-columns: 1fr; gap: 0.5rem; margin: 0 0 1rem; }
.facts div { display: flex; flex-wrap: wrap; gap: 0.25rem 1rem; }
.facts dt { color: var(--muted); min-width: 10.5rem; }
.facts dd { margin: 0; overflow-wrap: anywhere; }

.agent-list { list-style: none; margin: 0; padding: 0; }
.agent-list li { padding: 0.625rem 0; border-top: 1px solid var(--border); overflow-wrap: anywhere; }
.agent-list li:first-child { border-top: 0; padding-top: 0; }
.agent-path { color: var(--muted); font-size: 0.875rem; display: block; overflow-wrap: anywhere; }

.session-open {
  display: block;
  width: 100%;
  min-height: 44px;
  padding: 0.375rem 0;
  border: 0;
  background: none;
  color: var(--ink);
  font: inherit;
  text-align: left;
  cursor: pointer;
  overflow-wrap: anywhere;
}
.session-open:hover { text-decoration: underline; }
.transcript-title { font-size: 1rem; margin: 1rem 0 0.5rem; }
.session-message { padding: 0.625rem 0; border-top: 1px solid var(--border); }
.session-role { font-weight: 600; display: block; }
.session-body { margin: 0.25rem 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.session-truncated { color: var(--muted); font-size: 0.875rem; }

.button {
  min-height: 44px;
  padding: 0.5rem 1rem;
  border-radius: 10px;
  border: 1px solid var(--ink);
  background: var(--paper);
  color: var(--ink);
  font: inherit;
  cursor: pointer;
}

.button:hover { background: var(--inset); }

:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }

code {
  background: var(--inset);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 0.125rem 0.375rem;
  overflow-wrap: anywhere;
}

.fine-print { color: var(--muted); font-size: 0.9375rem; }

[hidden] { display: none !important; }

@media (min-width: 768px) {
  .shell { padding-top: 2.5rem; }
  h1 { font-size: 2.5rem; }
}

@media (prefers-reduced-motion: reduce) {
  * { scroll-behavior: auto !important; }
}
`;

/**
 * Vanilla browser JS. Kept free of template literals on purpose: this
 * source is itself a template string constant in ui.ts. All remote or
 * on-disk strings are inserted with textContent only.
 */
export const APP_JS = `"use strict";

var HEADERS = { "x-agentstore-core": "1", accept: "application/json" };

function byId(id) {
  return document.getElementById(id);
}

function setText(id, text) {
  var el = byId(id);
  if (el) el.textContent = text;
}

async function fetchJson(path) {
  var response = await fetch(path, { headers: HEADERS });
  var text = await response.text();
  var payload = null;
  if (text.length > 0) {
    try { payload = JSON.parse(text); } catch (err) { payload = null; }
  }
  if (!response.ok) {
    var message = "Request failed (" + response.status + ").";
    if (payload && typeof payload === "object") {
      if (typeof payload.message === "string") message = payload.message;
      else if (payload.error && typeof payload.error.message === "string") message = payload.error.message;
      else if (typeof payload.code === "string" && payload.code === "cloud_unreachable") {
        message = "The cloud API could not be reached. Check that it is running, then try again.";
      } else if (typeof payload.code === "string" && payload.code === "not_paired") {
        message = "Not paired yet. Run the pairing command shown above, then try again.";
      }
    }
    var error = new Error(message);
    error.status = response.status;
    throw error;
  }
  return payload;
}

function agentDisplayName(item) {
  if (item && typeof item === "object") {
    if (typeof item.name === "string" && item.name.length > 0) return item.name;
    if (typeof item.slug === "string" && item.slug.length > 0) return item.slug;
  }
  return "Unnamed agent";
}

function cloudAgentItems(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === "object") {
    if (Array.isArray(payload.items)) return payload.items;
    if (Array.isArray(payload.agents)) return payload.agents;
  }
  return null;
}

function renderList(listId, items, renderItem) {
  var list = byId(listId);
  list.textContent = "";
  items.forEach(function (item) {
    var li = document.createElement("li");
    renderItem(li, item);
    list.appendChild(li);
  });
}

async function loadCloudAgents() {
  setText("cloud-agents-state", "Loading agents…");
  renderList("cloud-agents", [], function () {});
  try {
    var payload = await fetchJson("/v1/agents");
    var items = cloudAgentItems(payload);
    if (items === null) {
      setText("cloud-agents-state", "The catalog response was not understood. Choose “Check again” to retry.");
      return;
    }
    if (items.length === 0) {
      setText("cloud-agents-state", "No agents were returned by the cloud catalog yet.");
      return;
    }
    setText("cloud-agents-state", items.length === 1 ? "1 agent:" : items.length + " agents:");
    renderList("cloud-agents", items, function (li, item) {
      li.textContent = agentDisplayName(item);
    });
  } catch (err) {
    setText("cloud-agents-state", "Could not load catalog agents: " + err.message);
  }
}

async function loadLocalAgents() {
  setText("local-agents-state", "Loading local projects…");
  renderList("local-agents", [], function () {});
  try {
    var payload = await fetchJson("/v1/local-agents");
    if (!Array.isArray(payload)) {
      setText("local-agents-state", "The local project list was not understood. Choose “Check again” to retry.");
      return;
    }
    if (payload.length === 0) {
      setText("local-agents-state", "No local agent projects were found in the configured folders yet.");
      return;
    }
    setText("local-agents-state", payload.length === 1 ? "1 local project:" : payload.length + " local projects:");
    renderList("local-agents", payload, function (li, item) {
      var name = item && typeof item.name === "string" && item.name.length > 0 ? item.name : "Unnamed project";
      li.textContent = name;
      if (item && typeof item.path === "string" && item.path.length > 0) {
        var sub = document.createElement("span");
        sub.className = "agent-path";
        sub.textContent = item.path;
        li.appendChild(sub);
      }
    });
  } catch (err) {
    setText("local-agents-state", "Could not list local projects: " + err.message);
  }
}

function sessionTitle(item) {
  return item && typeof item.title === "string" && item.title.length > 0 ? item.title : "(untitled)";
}

function projectBasename(value) {
  if (typeof value !== "string" || value.length === 0) return "Unknown project";
  var backslash = String.fromCharCode(92);
  var parts = value.split(backslash).join("/").split("/").filter(function (part) {
    return part.length > 0;
  });
  return parts.length > 0 ? parts[parts.length - 1] : value;
}

function sessionDate(value) {
  if (typeof value !== "string" || value.length === 0) return "Unknown date";
  var parsed = new Date(value);
  return isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
}

function roleLabel(role) {
  if (role === "user") return "User";
  if (role === "assistant") return "Assistant";
  if (role === "system") return "System";
  return typeof role === "string" && role.length > 0 ? role : "Message";
}

async function loadSessionTranscript(item) {
  var panel = byId("session-transcript");
  var messagesEl = byId("session-messages");
  panel.hidden = false;
  messagesEl.textContent = "";
  byId("session-transcript-note").hidden = true;
  setText("session-transcript-title", sessionTitle(item));
  setText("session-transcript-state", "Loading transcript…");
  var id = item && typeof item.id === "string" ? item.id : "";
  if (id.length === 0) {
    setText("session-transcript-state", "This thread cannot be opened because it has no id. Choose “Check again” to retry.");
    return;
  }
  try {
    var payload = await fetchJson("/v1/sessions/" + encodeURIComponent(id));
    if (!payload || typeof payload !== "object" || !Array.isArray(payload.messages)) {
      setText("session-transcript-state", "This transcript was not understood. Choose “Check again” to retry.");
      return;
    }
    setText("session-transcript-title", sessionTitle(payload));
    setText("session-transcript-state", payload.messages.length === 0 ? "This thread has no messages yet." : "");
    byId("session-transcript-note").hidden = !payload.truncated;
    payload.messages.forEach(function (message) {
      var wrap = document.createElement("div");
      wrap.className = "session-message";
      var role = document.createElement("span");
      role.className = "session-role";
      role.textContent = roleLabel(message && message.role);
      var body = document.createElement("p");
      body.className = "session-body";
      body.textContent = message && typeof message.body === "string" ? message.body : "";
      wrap.appendChild(role);
      wrap.appendChild(body);
      if (message && message.truncated) {
        var shortened = document.createElement("span");
        shortened.className = "session-truncated";
        shortened.textContent = "(shortened)";
        wrap.appendChild(shortened);
      }
      messagesEl.appendChild(wrap);
    });
  } catch (err) {
    setText("session-transcript-state", "Could not load this transcript: " + err.message);
  }
}

async function loadSessions() {
  setText("sessions-state", "Loading threads…");
  renderList("sessions-list", [], function () {});
  try {
    var payload = await fetchJson("/v1/sessions");
    if (!payload || typeof payload !== "object" || !Array.isArray(payload.sessions)) {
      setText("sessions-state", "The saved threads list was not understood. Choose “Check again” to retry.");
      return;
    }
    if (payload.sessions.length === 0) {
      setText("sessions-state", "No saved sessions yet. Run \`agentstore\` in a project folder and your threads will appear here.");
      return;
    }
    setText(
      "sessions-state",
      payload.sessions.length === 1 ? "1 thread saved on this device:" : payload.sessions.length + " threads saved on this device:"
    );
    renderList("sessions-list", payload.sessions, function (li, item) {
      var button = document.createElement("button");
      button.type = "button";
      button.className = "session-open";
      button.textContent = sessionTitle(item);
      var count = item && typeof item.messageCount === "number" ? item.messageCount : 0;
      var parts = [
        projectBasename(item && item.projectPath),
        sessionDate(item && item.updatedAt),
        count === 1 ? "1 message" : count + " messages",
      ];
      if (item && item.status === "archived") parts.push("[archived]");
      var meta = document.createElement("span");
      meta.className = "agent-path";
      meta.textContent = parts.join(" · ");
      button.appendChild(meta);
      button.addEventListener("click", function () {
        loadSessionTranscript(item);
      });
      li.appendChild(button);
    });
  } catch (err) {
    setText("sessions-state", "Could not load threads on this device: " + err.message);
  }
}

function renderStatus(status) {
  var paired = Boolean(status && status.paired);
  setText("status-paired", paired ? "Paired" : "Not paired");
  setText("status-cloud", status && status.cloudReachable ? "Reachable" : "Not reachable right now");
  setText("status-cloud-url", status && typeof status.cloudBaseUrl === "string" ? status.cloudBaseUrl : "Not reported");
  setText("status-local-count", status && typeof status.localAgents === "number" ? String(status.localAgents) : "Not reported");

  var notPaired = byId("not-paired");
  var pairedContent = byId("paired-content");
  if (paired) {
    notPaired.hidden = true;
    pairedContent.hidden = false;
    setText("status-summary", "Paired. Your catalog and local projects are listed below.");
  } else {
    notPaired.hidden = false;
    pairedContent.hidden = true;
    setText("status-summary", "Not paired yet. Pair this machine once, then this page will list your agents.");
  }
}

async function loadStatus() {
  setText("status-summary", "Loading status…");
  setText("status-paired", "Loading…");
  setText("status-cloud", "Loading…");
  try {
    var status = await fetchJson("/v1/status");
    renderStatus(status);
    if (status && status.paired) {
      loadCloudAgents();
      loadLocalAgents();
    }
  } catch (err) {
    setText("status-summary", "Could not load Local Core status: " + err.message + " Choose “Check again” to retry.");
    setText("status-paired", "Unknown");
    setText("status-cloud", "Unknown");
  }
  // Threads are device-local (no pairing needed), so always refresh them.
  loadSessions();
}

byId("retry-button").addEventListener("click", function () {
  loadStatus();
});

loadStatus();
`;
