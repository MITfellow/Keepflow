/**
 * Agents view UI fragment ("agents-view") for the Local Core shell.
 *
 * Self-contained, dependency-free fragment: the integrator inlines
 * `html` in the page, `css` in a stylesheet, and `js` in a classic
 * script. The JS loads both agent lists from the loopback Local Core:
 *
 * - Local projects: `GET /v1/local-agents` returns an array of
 *   `{ name, path, hasManifest }` (see `LocalAgentProject` in
 *   server.ts). Each row shows the name, path, and a status derived
 *   only from `hasManifest`.
 * - Cloud catalog: `GET /v1/agents` (proxied only when paired) returns
 *   an array, or `{ items }`, or `{ agents }` of summaries with
 *   `name`/`slug`, `publisher: { name, slug }`, and
 *   `pricing: { model, displayText }`. Pairing is checked first via
 *   `GET /v1/status` (`{ paired }`); when not paired the cloud list is
 *   not requested and an honest "not paired" state is shown instead.
 *
 * Each row has a "Use in chat" button that dispatches a bubbling
 * `dx-use-agent` CustomEvent with `detail: { entry }` (the local
 * project's `path`, or the cloud agent's `slug`/`id`/`name`). The
 * integrator listens for that event and sets its composer/agent
 * entry from `detail.entry`; this fragment never touches the composer
 * itself. The permission line is derived only from manifest data
 * actually present in a payload item (`item.permissions` or
 * `item.manifest.permissions`); otherwise it reads exactly
 * "Permissions shown in storefront" — permissions are never invented.
 * All remote strings are rendered via textContent only.
 */

export interface UiFragment {
  readonly id: string;
  readonly html: string;
  readonly css: string;
  readonly js: string;
}

const HTML = `<section id="agents-view" aria-labelledby="agents-view-heading">
  <div class="dx-agents-head">
    <h2 id="agents-view-heading">Agents</h2>
    <button type="button" id="agents-view-refresh" class="dx-agents-btn">Refresh</button>
  </div>
  <p id="agents-view-selected" class="dx-agents-selected" role="status" aria-live="polite"></p>
  <h3 class="dx-agents-subhead">Cloud agents</h3>
  <p id="agents-view-cloud-state" class="dx-agents-state" role="status" aria-live="polite">Loading agents…</p>
  <ul id="agents-view-cloud-list" class="dx-agents-list"></ul>
  <h3 class="dx-agents-subhead">Local agent projects</h3>
  <p id="agents-view-local-state" class="dx-agents-state" role="status" aria-live="polite">Loading local projects…</p>
  <ul id="agents-view-local-list" class="dx-agents-list"></ul>
</section>
`;

const CSS = `#agents-view { color: var(--ink, #1d1d1f); }
#agents-view .dx-agents-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.5rem; }
#agents-view h2 { font-size: 1.15rem; margin: 0; }
#agents-view .dx-agents-subhead { font-size: 1rem; margin: 1rem 0 0.5rem; }
#agents-view .dx-agents-btn { min-height: 44px; padding: 0.5rem 1rem; border: 1px solid var(--ink, #1d1d1f); border-radius: 10px; background: var(--paper, #ffffff); color: var(--ink, #1d1d1f); font: inherit; cursor: pointer; }
#agents-view .dx-agents-btn:hover { background: var(--inset, #f5f5f7); }
#agents-view .dx-agents-btn:disabled { opacity: 0.55; cursor: not-allowed; }
#agents-view .dx-agents-btn:focus-visible { outline: 3px solid var(--accent, #0066cc); outline-offset: 2px; }
#agents-view .dx-agents-state { color: var(--muted, #515154); margin: 0.25rem 0 0.5rem; }
#agents-view .dx-agents-selected { margin: 0.5rem 0 0; overflow-wrap: anywhere; }
#agents-view .dx-agents-list { list-style: none; margin: 0; padding: 0; }
#agents-view .dx-agents-row { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 0.25rem 1rem; padding: 0.625rem 0; border-top: 1px solid var(--border, #d2d2d7); overflow-wrap: anywhere; }
#agents-view .dx-agents-row:first-child { border-top: 0; }
#agents-view .dx-agents-name { font-weight: 600; flex: 1 1 12rem; min-width: 0; overflow-wrap: anywhere; }
#agents-view .dx-agents-meta { display: block; width: 100%; color: var(--muted, #515154); font-size: 0.875rem; overflow-wrap: anywhere; }
#agents-view .dx-agents-use { flex: 0 0 auto; }
`;

/**
 * Vanilla browser JS. No template literals or backslash escapes on
 * purpose: this source is itself a template string constant in this
 * module. All remote or on-disk strings are inserted with textContent
 * only.
 */
const JS = `"use strict";
(function () {
  var CORE_TOKEN_STORAGE_KEY = "agentstore-core-token";

  function byId(root, id) {
    return root ? root.querySelector("#" + id) : null;
  }

  function setText(el, text) {
    if (el) el.textContent = text;
  }

  function errorMessage(err) {
    return err && typeof err.message === "string" && err.message.length > 0 ? err.message : "unknown error";
  }

  function str(value) {
    return typeof value === "string" && value.length > 0 ? value : null;
  }

  function coreToken() {
    try {
      var bridge = window.agentstoreDesktop;
      if (bridge && typeof bridge.getCoreToken === "function") {
        var value = bridge.getCoreToken();
        if (typeof value === "string" && value.length > 0) return value;
      }
    } catch (err) { /* bridge unavailable; fall back to session storage */ }
    try {
      var stored = window.sessionStorage.getItem(CORE_TOKEN_STORAGE_KEY);
      return typeof stored === "string" ? stored : "";
    } catch (err) {
      return "";
    }
  }

  function fetchHeaders() {
    var headers = { "x-agentstore-core": "1", accept: "application/json" };
    var token = coreToken();
    if (token) headers["x-agentstore-core-token"] = token;
    return headers;
  }

  async function fetchJson(path) {
    var response = await fetch(path, { headers: fetchHeaders() });
    var text = await response.text();
    var payload = null;
    if (text.length > 0) {
      try { payload = JSON.parse(text); } catch (err) { payload = null; }
    }
    if (!response.ok) {
      var message = payload && typeof payload === "object" && typeof payload.message === "string"
        ? payload.message
        : "Request failed (" + response.status + ").";
      var error = new Error(message);
      error.status = response.status;
      throw error;
    }
    return payload;
  }

  /* Permission line: only from manifest data present in the payload
     (item.permissions or item.manifest.permissions). Scopes are shown
     verbatim; nothing is translated or invented. */
  function permissionLine(item) {
    if (!item || typeof item !== "object") return "Permissions shown in storefront";
    var sources = [];
    if (item.manifest && typeof item.manifest === "object") sources.push(item.manifest);
    sources.push(item);
    for (var i = 0; i < sources.length; i += 1) {
      var perms = sources[i].permissions;
      if (Array.isArray(perms)) {
        var scopes = [];
        perms.forEach(function (perm) {
          if (typeof perm === "string" && perm.length > 0) scopes.push(perm);
          else if (perm && typeof perm === "object" && typeof perm.scope === "string" && perm.scope.length > 0) scopes.push(perm.scope);
        });
        return scopes.length > 0 ? "Permissions: " + scopes.join(", ") : "Permissions: none listed.";
      }
    }
    return "Permissions shown in storefront";
  }

  function appendLine(li, className, text) {
    if (!text) return;
    var el = document.createElement("span");
    el.className = className;
    el.textContent = text;
    li.appendChild(el);
  }

  function appendUseButton(root, li, entry, label) {
    var button = document.createElement("button");
    button.type = "button";
    button.className = "dx-agents-btn dx-agents-use";
    button.textContent = "Use in chat";
    if (!entry) {
      button.disabled = true;
      button.title = "No entry is available for this agent in this response.";
    } else {
      button.addEventListener("click", function () {
        button.dispatchEvent(new CustomEvent("dx-use-agent", { bubbles: true, detail: { entry: entry } }));
        setText(byId(root, "agents-view-selected"), "Selected for chat: " + label);
      });
    }
    li.appendChild(button);
  }

  function appendName(li, name) {
    var el = document.createElement("span");
    el.className = "dx-agents-name";
    el.textContent = name;
    li.appendChild(el);
  }

  function renderLocalItem(root, li, item) {
    var name = str(item && item.name) || "Unnamed project";
    var itemPath = str(item && item.path);
    appendName(li, name);
    if (itemPath) appendLine(li, "dx-agents-meta", itemPath);
    var hasManifest = Boolean(item && item.hasManifest === true);
    appendLine(li, "dx-agents-meta", hasManifest ? "Status: manifest.json found." : "Status: no manifest.json found.");
    appendLine(li, "dx-agents-meta", permissionLine(item));
    appendUseButton(root, li, itemPath, name);
  }

  function publisherText(item) {
    var publisher = item && item.publisher;
    if (typeof publisher === "string" && publisher.length > 0) return publisher;
    if (publisher && typeof publisher === "object") return str(publisher.name) || str(publisher.slug);
    return str(item && item.publisherName);
  }

  function pricingText(item) {
    var pricing = item && item.pricing;
    if (typeof pricing === "string" && pricing.length > 0) return pricing;
    if (pricing && typeof pricing === "object") return str(pricing.displayText) || str(pricing.model);
    return null;
  }

  function renderCloudItem(root, li, item) {
    var name = str(item && item.name) || str(item && item.slug) || str(item && item.id) || "Unnamed agent";
    appendName(li, name);
    var publisher = publisherText(item);
    if (publisher) appendLine(li, "dx-agents-meta", "Publisher: " + publisher);
    var pricing = pricingText(item);
    appendLine(li, "dx-agents-meta", pricing ? "Pricing: " + pricing : "Pricing not shown in this response.");
    appendLine(li, "dx-agents-meta", permissionLine(item));
    var entry = str(item && item.slug) || str(item && item.id) || str(item && item.name);
    appendUseButton(root, li, entry, name);
  }

  function cloudItems(payload) {
    if (Array.isArray(payload)) return payload;
    if (payload && typeof payload === "object") {
      if (Array.isArray(payload.items)) return payload.items;
      if (Array.isArray(payload.agents)) return payload.agents;
    }
    return null;
  }

  async function loadLocal(root) {
    var list = byId(root, "agents-view-local-list");
    var state = byId(root, "agents-view-local-state");
    if (!list) return;
    setText(state, "Loading local projects\\u2026");
    list.textContent = "";
    try {
      var payload = await fetchJson("/v1/local-agents");
      if (!Array.isArray(payload)) {
        setText(state, "The local project list was not understood.");
        return;
      }
      if (payload.length === 0) {
        setText(state, "No local agent projects were found in the configured folders yet.");
        return;
      }
      setText(state, payload.length === 1 ? "1 local project:" : payload.length + " local projects:");
      payload.forEach(function (item) {
        var li = document.createElement("li");
        li.className = "dx-agents-row";
        renderLocalItem(root, li, item);
        list.appendChild(li);
      });
    } catch (err) {
      setText(state, "Could not load local projects: " + errorMessage(err));
    }
  }

  async function loadCloud(root) {
    var list = byId(root, "agents-view-cloud-list");
    var state = byId(root, "agents-view-cloud-state");
    if (!list) return;
    setText(state, "Checking pairing\\u2026");
    list.textContent = "";
    var paired = null;
    try {
      var status = await fetchJson("/v1/status");
      if (status && typeof status === "object" && typeof status.paired === "boolean") paired = status.paired;
    } catch (err) {
      setText(state, "Cloud pairing status could not be checked: " + errorMessage(err) + ". Cloud agents were not loaded.");
      return;
    }
    if (paired === null) {
      setText(state, "Cloud pairing status was not understood. Cloud agents were not loaded.");
      return;
    }
    if (!paired) {
      setText(state, "Not paired \\u2014 cloud agents are unavailable. Pair this machine (see Settings), then refresh.");
      return;
    }
    setText(state, "Loading agents\\u2026");
    try {
      var payload = await fetchJson("/v1/agents");
      var items = cloudItems(payload);
      if (items === null) {
        setText(state, "The catalog response was not understood.");
        return;
      }
      if (items.length === 0) {
        setText(state, "No agents were returned by the cloud catalog yet.");
        return;
      }
      setText(state, items.length === 1 ? "1 cloud agent:" : items.length + " cloud agents:");
      items.forEach(function (item) {
        var li = document.createElement("li");
        li.className = "dx-agents-row";
        renderCloudItem(root, li, item);
        list.appendChild(li);
      });
    } catch (err) {
      setText(state, "Could not load catalog agents: " + errorMessage(err));
    }
  }

  function loadAll(root) {
    var refresh = byId(root, "agents-view-refresh");
    if (refresh) refresh.disabled = true;
    Promise.all([loadLocal(root), loadCloud(root)]).then(function () {
      if (refresh) refresh.disabled = false;
    }, function () {
      if (refresh) refresh.disabled = false;
    });
  }

  function init() {
    var root = document.getElementById("agents-view");
    if (!root || root.getAttribute("data-dx-agents-view-ready") === "1") return;
    root.setAttribute("data-dx-agents-view-ready", "1");
    var refresh = byId(root, "agents-view-refresh");
    if (refresh) {
      refresh.addEventListener("click", function () { loadAll(root); });
    }
    loadAll(root);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
`;

export const FRAGMENT: UiFragment = {
  id: "agents-view",
  html: HTML,
  css: CSS,
  js: JS,
};
