/**
 * Store tab fragment for the Local Core desktop shell.
 *
 * Read-only cloud catalog section. Pairing state and the storefront
 * base URL come from `GET /v1/status` (`paired`, `cloudBaseUrl`); the
 * agent list comes from the local proxy `GET /v1/agents`, which the
 * server refuses with 409 `not_paired` while unpaired and otherwise
 * passes through with the paired token server-side. This fragment
 * therefore asks for status first and never calls the proxy while
 * unpaired. Rows follow the Codex store/plugin list pattern, kept
 * quiet: name, a one-line tagline when the payload provides one, a
 * `publisher · pricing` meta line, a permission summary line (only
 * from payload data, otherwise exactly "Permissions shown in
 * storefront"), and a "Use in chat" button that dispatches a bubbling
 * `dx-use-agent` CustomEvent with `detail: { entry }` (the agent's
 * `slug`/`id`/`name`), matching the agents view so the integrator's
 * single listener owns the composer. There is deliberately no
 * install control: installing happens on the web storefront, and the
 * footer says so. Every remote string is rendered with textContent
 * only.
 *
 * The JS is a self-contained classic-script string (no imports, no
 * template literals inside it, all helpers namespaced inside an IIFE
 * so it can be concatenated after the shell script without colliding
 * with its globals). When the shell's fetchJson is present it is
 * reused (it attaches the bridged core token); standalone it sends
 * the session-stored core token itself.
 */

export const FRAGMENT = {
  id: "store-view",
  html: `<section class="panel store-view" id="store-view" aria-labelledby="store-view-heading">
  <h2 id="store-view-heading">Store</h2>
  <p id="store-view-state" class="fine-print" role="status" aria-live="polite">Loading store…</p>
  <div id="store-view-unpaired" hidden>
    <p><strong>Pair this machine first.</strong></p>
    <p>This Desktop can list the cloud catalog only after it is paired. Pair it from a terminal — see Settings for the command — then choose “Check again” or reload this page.</p>
  </div>
  <div id="store-view-paired" hidden>
    <h3 id="store-view-catalog-heading" class="store-view-subhead">Catalog</h3>
    <ul id="store-view-list" class="store-view-list"></ul>
    <p id="store-view-selected" class="fine-print store-view-selected" role="status" aria-live="polite"></p>
    <p id="store-view-footer" class="fine-print store-view-footer">Install agents from the web storefront — Desktop installs arrive with the device registry flow</p>
    <p><a id="store-view-open" class="store-view-button" href="#" target="_blank" rel="noopener" hidden>Open web storefront</a></p>
  </div>
</section>
`,
  css: `.store-view-list { list-style: none; margin: 0; padding: 0; }
.store-view-subhead { font-size: 1rem; margin: 1rem 0 0.5rem; }
.store-view-item { display: flex; flex-wrap: wrap; align-items: center; gap: 0.25rem 1rem; padding: 0.625rem 0; border-top: 1px solid var(--border, #d2d2d7); overflow-wrap: anywhere; }
.store-view-item:first-child { border-top: 0; padding-top: 0; }
.store-view-body { flex: 1 1 auto; min-width: 0; }
.store-view-name { display: block; font-weight: 600; }
.store-view-tagline { margin: 0.25rem 0 0; overflow-wrap: anywhere; }
.store-view-meta { margin: 0.25rem 0 0; color: var(--muted, #515154); font-size: 0.875rem; overflow-wrap: anywhere; }
.store-view-permissions { margin: 0.25rem 0 0; color: var(--muted, #515154); font-size: 0.875rem; overflow-wrap: anywhere; }
.store-view-selected { margin: 0.5rem 0 0; overflow-wrap: anywhere; }
.store-view-selected:empty { display: none; }
.store-view-footer { margin: 1rem 0 0; }
.store-view-use { flex: 0 0 auto; }
.store-view-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  padding: 0.5rem 1rem;
  border: 1px solid var(--ink, #1d1d1f);
  border-radius: 10px;
  background: var(--paper, #ffffff);
  color: var(--ink, #1d1d1f);
  font: inherit;
  text-decoration: none;
  cursor: pointer;
}
.store-view-button:hover { background: var(--inset, #f5f5f7); }
.store-view-button:disabled { opacity: 0.55; cursor: not-allowed; }
.store-view-button:focus-visible { outline: 3px solid var(--accent, #0066cc); outline-offset: 2px; }
`,
  js: `"use strict";
(function () {
  var STORE_VIEW_TOKEN_KEY = "agentstore-core-token";
  var storeViewInitialized = false;

  function storeViewById(id) {
    return document.getElementById(id);
  }

  function storeViewSetText(id, text) {
    var el = storeViewById(id);
    if (el) el.textContent = text;
  }

  function storeViewHeaders() {
    var headers = { "x-agentstore-core": "1", accept: "application/json" };
    try {
      var token = window.sessionStorage.getItem(STORE_VIEW_TOKEN_KEY);
      if (typeof token === "string" && token.length > 0) {
        headers["x-agentstore-core-token"] = token;
      }
    } catch (err) { /* storage unavailable */ }
    return headers;
  }

  async function storeViewFetchJson(path) {
    var sharedFetch = null;
    try {
      if (typeof fetchJson === "function") sharedFetch = fetchJson;
    } catch (err) { sharedFetch = null; }
    if (sharedFetch) return sharedFetch(path);
    var response = await fetch(path, { headers: storeViewHeaders() });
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
      if (payload && typeof payload === "object" && typeof payload.code === "string") {
        error.code = payload.code;
      }
      throw error;
    }
    return payload;
  }

  function storeViewText(value) {
    return typeof value === "string" && value.length > 0 ? value : "";
  }

  function storeViewAgentItems(payload) {
    if (Array.isArray(payload)) return payload;
    if (payload && typeof payload === "object") {
      if (Array.isArray(payload.items)) return payload.items;
      if (Array.isArray(payload.agents)) return payload.agents;
    }
    return null;
  }

  function storeViewAgentName(item) {
    if (item && typeof item === "object") {
      if (storeViewText(item.name)) return item.name;
      if (storeViewText(item.slug)) return item.slug;
    }
    return "Unnamed agent";
  }

  function storeViewTagline(item) {
    if (!item || typeof item !== "object") return "";
    if (storeViewText(item.tagline)) return item.tagline;
    if (item.manifest && typeof item.manifest === "object" && storeViewText(item.manifest.tagline)) {
      return item.manifest.tagline;
    }
    if (storeViewText(item.summary)) return item.summary;
    if (item.manifest && typeof item.manifest === "object" && storeViewText(item.manifest.summary)) {
      return item.manifest.summary;
    }
    return "";
  }

  function storeViewPublisher(item) {
    if (!item || typeof item !== "object") return "";
    var publisher = item.publisher;
    if (typeof publisher === "string" && publisher.length > 0) return publisher;
    if (publisher && typeof publisher === "object" && storeViewText(publisher.name)) {
      return publisher.name;
    }
    if (publisher && typeof publisher === "object" && storeViewText(publisher.slug)) {
      return publisher.slug;
    }
    if (storeViewText(item.publisherName)) return item.publisherName;
    return "";
  }

  function storeViewPricingText(item) {
    if (!item || typeof item !== "object") return "";
    var pricing = item.pricing;
    if (typeof pricing === "string" && pricing.length > 0) return pricing;
    if (pricing && typeof pricing === "object") {
      if (storeViewText(pricing.displayText)) return pricing.displayText;
      if (storeViewText(pricing.model)) return pricing.model;
    }
    return "";
  }

  /* Permission line: only from manifest data present in the payload
     (item.permissions or item.manifest.permissions). Scopes are shown
     verbatim; nothing is translated or invented. */
  function storeViewPermissionLine(item) {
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

  function storeViewStorefrontUrl(cloudBaseUrl) {
    var base = storeViewText(cloudBaseUrl);
    if (!base) return null;
    var url = null;
    try {
      url = new URL(base.trim());
    } catch (err) {
      return null;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username.length > 0 || url.password.length > 0) return null;
    var path = url.pathname;
    while (path.length > 0 && path.charAt(path.length - 1) === "/") {
      path = path.slice(0, -1);
    }
    return url.origin + path + "/agents";
  }

  function storeViewShowUnpaired() {
    var pairedEl = storeViewById("store-view-paired");
    var unpairedEl = storeViewById("store-view-unpaired");
    if (pairedEl) pairedEl.hidden = true;
    if (unpairedEl) unpairedEl.hidden = false;
  }

  function storeViewShowPaired(status) {
    var pairedEl = storeViewById("store-view-paired");
    var unpairedEl = storeViewById("store-view-unpaired");
    if (unpairedEl) unpairedEl.hidden = true;
    if (pairedEl) pairedEl.hidden = false;
    var link = storeViewById("store-view-open");
    if (!link) return;
    var url = storeViewStorefrontUrl(status && status.cloudBaseUrl);
    if (url) {
      link.href = url;
      link.rel = "noopener";
      link.hidden = false;
    } else {
      link.hidden = true;
      link.removeAttribute("href");
    }
  }

  function storeViewClearList() {
    var list = storeViewById("store-view-list");
    if (list) list.textContent = "";
  }

  function storeViewAppendAgent(list, item) {
    var li = document.createElement("li");
    li.className = "store-view-item";
    var body = document.createElement("div");
    body.className = "store-view-body";
    li.appendChild(body);
    var nameEl = document.createElement("span");
    nameEl.className = "store-view-name";
    nameEl.textContent = storeViewAgentName(item);
    body.appendChild(nameEl);
    var tagline = storeViewTagline(item);
    if (tagline) {
      var taglineEl = document.createElement("p");
      taglineEl.className = "store-view-tagline";
      taglineEl.textContent = tagline;
      body.appendChild(taglineEl);
    }
    var metaParts = [];
    var publisher = storeViewPublisher(item);
    if (publisher) metaParts.push(publisher);
    var pricing = storeViewPricingText(item);
    if (pricing) metaParts.push(pricing);
    if (metaParts.length > 0) {
      var metaEl = document.createElement("p");
      metaEl.className = "store-view-meta";
      metaEl.textContent = metaParts.join(" · ");
      body.appendChild(metaEl);
    }
    var permissionsEl = document.createElement("p");
    permissionsEl.className = "store-view-permissions";
    permissionsEl.textContent = storeViewPermissionLine(item);
    body.appendChild(permissionsEl);
    var entry = storeViewText(item && item.slug) || storeViewText(item && item.id) || storeViewText(item && item.name);
    var useButton = document.createElement("button");
    useButton.type = "button";
    useButton.className = "store-view-button store-view-use";
    useButton.textContent = "Use in chat";
    if (!entry) {
      useButton.disabled = true;
      useButton.title = "No entry is available for this agent in this response.";
    } else {
      var label = storeViewAgentName(item);
      useButton.addEventListener("click", function () {
        useButton.dispatchEvent(new CustomEvent("dx-use-agent", { bubbles: true, detail: { entry: entry } }));
        storeViewSetText("store-view-selected", "Selected for chat: " + label);
      });
    }
    li.appendChild(useButton);
    list.appendChild(li);
  }

  async function storeViewLoad() {
    var pairedEl = storeViewById("store-view-paired");
    var unpairedEl = storeViewById("store-view-unpaired");
    var list = storeViewById("store-view-list");
    if (!pairedEl || !unpairedEl || !list) return;
    pairedEl.hidden = true;
    unpairedEl.hidden = true;
    storeViewClearList();
    storeViewSetText("store-view-selected", "");
    storeViewSetText("store-view-state", "Loading store…");

    var status = null;
    try {
      status = await storeViewFetchJson("/v1/status");
    } catch (err) {
      storeViewSetText(
        "store-view-state",
        "Could not load store status: " + (err && err.message ? err.message : "Request failed.") + " Choose “Check again” to retry."
      );
      return;
    }
    if (!status || typeof status !== "object" || status.paired !== true) {
      storeViewShowUnpaired();
      storeViewSetText("store-view-state", "Pair this device to browse the store.");
      return;
    }

    storeViewShowPaired(status);
    storeViewSetText("store-view-state", "Loading agents…");
    try {
      var payload = await storeViewFetchJson("/v1/agents");
      var items = storeViewAgentItems(payload);
      if (items === null) {
        storeViewSetText("store-view-state", "The catalog response was not understood. Choose “Check again” to retry.");
        return;
      }
      if (items.length === 0) {
        storeViewSetText("store-view-state", "No agents were returned by the cloud catalog yet.");
        return;
      }
      storeViewSetText("store-view-state", items.length === 1 ? "1 agent:" : items.length + " agents:");
      items.forEach(function (item) {
        storeViewAppendAgent(list, item);
      });
    } catch (err) {
      if (err && (err.code === "not_paired" || err.status === 409)) {
        storeViewShowUnpaired();
        storeViewSetText("store-view-state", "Pair this device to browse the store.");
        return;
      }
      storeViewSetText(
        "store-view-state",
        "Could not load catalog agents: " + (err && err.message ? err.message : "Request failed.")
      );
    }
  }

  function storeViewInit() {
    if (storeViewInitialized) return;
    storeViewInitialized = true;
    if (!storeViewById("store-view")) return;
    var retryButton = storeViewById("retry-button");
    if (retryButton) {
      retryButton.addEventListener("click", function () {
        storeViewLoad();
      });
    }
    try {
      window.agentStoreStoreView = { refresh: storeViewLoad };
    } catch (err) { /* global hook is best-effort */ }
    storeViewLoad();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", storeViewInit);
  } else {
    storeViewInit();
  }
})();
`,
};
