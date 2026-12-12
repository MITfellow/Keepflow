/**
 * Settings UI fragment for the Local Core shell.
 *
 * Rows render from `GET /v1/status` only. Field shapes verified
 * read-only against `src/server.ts:733` (status payload),
 * `src/server.ts:391` (`devicePolicyStatus`: state/fetchedAt/
 * expiresAt, plus optional deviceStatus) and `src/server.ts:497`
 * (`deviceStatusBlock`: state, optional deviceId, optional public-key
 * fingerprint). Markup and copy mirror the Settings section in
 * `src/ui.ts:197` and its render/load logic in `src/ui.ts:2066`.
 *
 * Honest-empty rows: `/v1/status` currently reports no account, no
 * workspace, and no data directory, so those rows say so plainly
 * instead of inventing values (a future string `account` /
 * `workspace` / `dataDir` field, if the server ever reports one,
 * is shown as-is). The danger-zone button is disabled with a CLI
 * tooltip — there is no delete backend and none is faked.
 *
 * The JS delegates to a host `fetchJson` / `dxFetch` helper when the
 * assembled shell provides one; otherwise it uses its own `dxFetch`
 * carrying the per-install core token acquired exactly like
 * `src/ui.ts:546` (desktop bridge `getCoreToken()`, else
 * sessionStorage `agentstore-core-token`). All server strings are
 * written with textContent only.
 */

export const FRAGMENT = {
  id: "settings",
  html: `<section class="settings-fragment" id="settings-fragment" aria-labelledby="settings-heading">
  <section class="panel settings-panel" aria-labelledby="settings-heading">
    <h2 id="settings-heading">Settings</h2>
    <p id="settings-summary" class="settings-summary" role="status" aria-live="polite">Not reported yet. Choose “Check again” to load Local Core status.</p>

    <dl class="facts settings-facts">
      <div class="settings-row"><dt>Account</dt><dd id="settings-account">Not reported by Local Core yet</dd></div>
      <div class="settings-row"><dt>Workspace</dt><dd id="settings-workspace">Not reported by Local Core yet</dd></div>
    </dl>

    <h3 class="settings-group-title">Device</h3>
    <dl class="facts settings-facts">
      <div class="settings-row"><dt>Device state</dt><dd id="settings-device-state">Not reported yet</dd></div>
      <div class="settings-row"><dt>Device fingerprint</dt><dd id="settings-device-fingerprint">Not reported yet</dd></div>
      <div class="settings-row"><dt>Device ID</dt><dd id="settings-device-id">Not reported yet</dd></div>
    </dl>

    <h3 class="settings-group-title">Policy</h3>
    <dl class="facts settings-facts">
      <div class="settings-row"><dt>Policy state</dt><dd id="settings-policy-state">Not reported yet</dd></div>
      <div class="settings-row"><dt>Policy fetched</dt><dd id="settings-policy-fetched">Not reported yet</dd></div>
      <div class="settings-row"><dt>Policy expires</dt><dd id="settings-policy-expires">Not reported yet</dd></div>
    </dl>

    <h3 class="settings-group-title">On this device</h3>
    <dl class="facts settings-facts">
      <div class="settings-row"><dt>Sessions on this device</dt><dd id="settings-sessions-count">Not reported yet</dd></div>
      <div class="settings-row"><dt>Core version</dt><dd id="settings-core-version">Not reported yet</dd></div>
      <div class="settings-row settings-row--data">
        <dt>Data directory</dt>
        <dd>
          <span id="settings-data-dir" class="settings-data-dir">Not reported by Local Core yet</span>
          <button type="button" id="settings-copy-data-dir" class="button settings-button settings-copy-button" disabled>Copy</button>
          <span id="settings-copy-state" class="settings-copy-state" role="status" aria-live="polite"></span>
        </dd>
      </div>
    </dl>

    <p class="settings-actions"><button type="button" id="settings-retry" class="button settings-button">Check again</button></p>

    <section class="settings-danger" aria-labelledby="settings-danger-heading">
      <h3 id="settings-danger-heading" class="settings-group-title">Danger zone</h3>
      <p id="settings-danger-note" class="fine-print settings-fine-print">Deleting local sessions is not available here. CLI: delete ~/.agentstore/sessions</p>
      <p><button type="button" id="settings-delete-sessions" class="button settings-button settings-danger-button" disabled title="CLI: delete ~/.agentstore/sessions" aria-describedby="settings-danger-note">Delete local sessions</button></p>
    </section>
  </section>
</section>
`,
  css: `.settings-fragment {
  --settings-ink: var(--ink, #1d1d1f);
  --settings-paper: var(--paper, #ffffff);
  --settings-inset: var(--inset, #f5f5f7);
  --settings-muted: var(--muted, #515154);
  --settings-border: var(--border, #d2d2d7);
  --settings-border-strong: var(--border-strong, #86868b);
  --settings-accent: var(--accent, #0066cc);
  --settings-danger-ink: var(--danger-ink, #b3261e);
}

.settings-panel {
  background: var(--settings-paper);
  border: 1px solid var(--settings-border);
  border-radius: 12px;
  padding: 1.25rem;
  margin-bottom: 1rem;
}

.settings-summary { margin: 0 0 1rem; }

.settings-group-title { font-size: 1rem; margin: 1.25rem 0 0.5rem; }

.settings-facts { display: grid; grid-template-columns: 1fr; gap: 0.5rem; margin: 0 0 1rem; }
.settings-row { display: flex; flex-wrap: wrap; gap: 0.25rem 1rem; }
.settings-facts dt { color: var(--settings-muted); min-width: 10.5rem; }
.settings-facts dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.settings-row--data dd { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
.settings-data-dir { overflow-wrap: anywhere; }
.settings-copy-state { color: var(--settings-muted); font-size: 0.9375rem; }

.settings-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; margin: 0 0 1rem; }

.settings-button {
  min-height: 44px;
  padding: 0.5rem 1rem;
  border-radius: 10px;
  border: 1px solid var(--settings-ink);
  background: var(--settings-paper);
  color: var(--settings-ink);
  font: inherit;
  cursor: pointer;
}
.settings-button:hover:not(:disabled) { background: var(--settings-inset); }
.settings-button:disabled { opacity: 0.55; cursor: not-allowed; }
.settings-copy-button { min-height: 44px; }

.settings-danger {
  border: 1px solid var(--settings-danger-ink);
  border-radius: 12px;
  padding: 1rem;
  margin-top: 1.25rem;
}
.settings-danger .settings-group-title { margin-top: 0; color: var(--settings-danger-ink); }
.settings-danger-button { border-color: var(--settings-danger-ink); color: var(--settings-danger-ink); }

.settings-fine-print { color: var(--settings-muted); font-size: 0.9375rem; }

.settings-fragment :focus-visible { outline: 3px solid var(--settings-accent); outline-offset: 2px; }
.settings-fragment code {
  background: var(--settings-inset);
  border: 1px solid var(--settings-border);
  border-radius: 6px;
  padding: 0.125rem 0.375rem;
  overflow-wrap: anywhere;
}
`,
  js: `"use strict";

(function () {
  try {
    if (window.__agentstoreSettingsInitialized) return;
  } catch (err) { /* window unavailable; continue without the guard */ }

  var CORE_TOKEN_STORAGE_KEY = "agentstore-core-token";
  var settingsCoreToken = "";
  var settingsDataDir = "";
  var settingsInitialized = false;

  function byId(id) {
    return document.getElementById(id);
  }

  function setText(id, text) {
    var el = byId(id);
    if (el) el.textContent = text;
  }

  /* ---------------- core token (mirrors ui.ts) ---------------- */

  function storeCoreTokenInSession(token) {
    try { window.sessionStorage.setItem(CORE_TOKEN_STORAGE_KEY, token); } catch (err) { /* storage unavailable */ }
  }

  function sessionCoreToken() {
    try {
      var value = window.sessionStorage.getItem(CORE_TOKEN_STORAGE_KEY);
      return typeof value === "string" ? value : "";
    } catch (err) {
      return "";
    }
  }

  function initSettingsToken() {
    try {
      var bridge = window.agentstoreDesktop;
      if (bridge && typeof bridge.getCoreToken === "function") {
        var value = bridge.getCoreToken();
        if (typeof value === "string" && value.length > 0) {
          settingsCoreToken = value;
          storeCoreTokenInSession(value);
          return;
        }
        if (value && typeof value.then === "function") {
          value.then(function (resolved) {
            if (typeof resolved === "string" && resolved.length > 0) {
              settingsCoreToken = resolved;
              storeCoreTokenInSession(resolved);
              loadSettingsStatus();
            }
          });
        }
      }
    } catch (err) { /* bridge unavailable; fall back below */ }
    settingsCoreToken = sessionCoreToken();
  }

  /* ---------------- fetch: host helper if present, else own ---------------- */

  function existingHelper(name) {
    try {
      var fn = window[name];
      return typeof fn === "function" ? fn : null;
    } catch (err) {
      return null;
    }
  }

  function noteTokenError(payload, status) {
    var code = payload && typeof payload === "object" ? payload.code : null;
    if (code === "core_token_required" || code === "core_token_invalid" || status === 401) {
      var showPrompt = existingHelper("showCoreTokenPrompt");
      if (showPrompt) {
        try { showPrompt(); } catch (err) { /* host prompt unavailable */ }
      }
      return true;
    }
    return false;
  }

  function friendlyErrorMessage(payload) {
    if (payload && typeof payload === "object") {
      if (typeof payload.message === "string") return payload.message;
      if (payload.error && typeof payload.error.message === "string") return payload.error.message;
      if (payload.code === "core_token_required") return "Enter the Local Core token to continue.";
      if (payload.code === "core_token_invalid") return "That Local Core token was not accepted. Enter the Local Core token again.";
    }
    return null;
  }

  async function dxFetch(path, options) {
    var fetchJson = existingHelper("fetchJson");
    if (fetchJson) return fetchJson(path);
    var hostDxFetch = existingHelper("dxFetch");
    if (hostDxFetch) return hostDxFetch(path, options);

    var opts = options || {};
    var headers = { "x-agentstore-core": "1", accept: "application/json" };
    if (opts.headers && typeof opts.headers === "object") {
      Object.keys(opts.headers).forEach(function (key) { headers[key] = opts.headers[key]; });
    }
    if (settingsCoreToken) headers["x-agentstore-core-token"] = settingsCoreToken;
    var request = { method: typeof opts.method === "string" ? opts.method : "GET", headers: headers };
    if (opts.body !== undefined) {
      request.body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
    }
    var controller = null;
    var timer = null;
    if (typeof AbortController !== "undefined") {
      try {
        controller = new AbortController();
        request.signal = controller.signal;
        timer = setTimeout(function () {
          try { controller.abort(); } catch (err) { /* already aborted */ }
        }, 15000);
      } catch (err) {
        controller = null;
        timer = null;
      }
    }
    try {
      var response = await fetch(path, request);
      var text = await response.text();
      var payload = null;
      if (text.length > 0) {
        try { payload = JSON.parse(text); } catch (err) { payload = null; }
      }
      if (!response.ok) {
        noteTokenError(payload, response.status);
        var error = new Error(friendlyErrorMessage(payload) || "Request failed (" + response.status + ").");
        error.status = response.status;
        throw error;
      }
      return payload;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  /* ---------------- rendering ---------------- */

  function asObject(value) {
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  }

  function nonEmptyString(value) {
    return typeof value === "string" && value.length > 0 ? value : "";
  }

  function shortFingerprint(fingerprint) {
    if (fingerprint.length <= 12) return fingerprint;
    return fingerprint.slice(0, 8) + "…" + fingerprint.slice(-4);
  }

  function formatDate(value) {
    if (typeof value !== "string" || value.length === 0) return "Not reported yet";
    var parsed = new Date(value);
    return isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
  }

  function renderSettingsStatus(status) {
    var account = nonEmptyString(status.account).trim();
    setText("settings-account", account.length > 0 ? account : "Not reported by Local Core yet");
    var workspace = nonEmptyString(status.workspace).trim();
    setText("settings-workspace", workspace.length > 0 ? workspace : "Not reported by Local Core yet");

    var device = asObject(status.device);
    setText("settings-device-state", device && nonEmptyString(device.state) ? device.state : "unknown");
    var fingerprint = device ? nonEmptyString(device.fingerprint) : "";
    var fingerprintEl = byId("settings-device-fingerprint");
    if (fingerprintEl) {
      fingerprintEl.textContent = fingerprint ? shortFingerprint(fingerprint) : "Not reported yet";
      if (fingerprint) fingerprintEl.setAttribute("title", fingerprint);
      else fingerprintEl.removeAttribute("title");
    }
    setText("settings-device-id", device ? nonEmptyString(device.deviceId) || "Not reported yet" : "Not reported yet");

    var policy = asObject(status.policy);
    setText("settings-policy-state", policy && nonEmptyString(policy.state) ? policy.state : "unknown");
    setText("settings-policy-fetched", formatDate(policy ? policy.fetchedAt : null));
    setText("settings-policy-expires", formatDate(policy ? policy.expiresAt : null));

    var sessions = asObject(status.sessions);
    setText("settings-sessions-count", sessions && typeof sessions.count === "number" ? String(sessions.count) : "Not reported yet");
    setText("settings-core-version", nonEmptyString(status.version) || "Not reported yet");

    settingsDataDir = nonEmptyString(status.dataDir);
    setText("settings-data-dir", settingsDataDir || "Not reported by Local Core yet");
    var copyButton = byId("settings-copy-data-dir");
    if (copyButton) copyButton.disabled = settingsDataDir.length === 0;
    setText("settings-copy-state", "");

    if (typeof status.paired === "boolean") {
      setText("settings-summary", status.paired ? "This Local Core is paired." : "This Local Core is not paired yet.");
    } else {
      setText("settings-summary", "Settings loaded from Local Core status.");
    }
  }

  function renderStatusError(message) {
    setText("settings-summary", message);
    setText("settings-device-state", "Unknown");
    setText("settings-device-fingerprint", "Not reported yet");
    setText("settings-device-id", "Not reported yet");
    setText("settings-policy-state", "Unknown");
    setText("settings-policy-fetched", "Not reported yet");
    setText("settings-policy-expires", "Not reported yet");
    setText("settings-sessions-count", "Not reported yet");
    setText("settings-core-version", "Not reported yet");
    settingsDataDir = "";
    setText("settings-data-dir", "Not reported by Local Core yet");
    var copyButton = byId("settings-copy-data-dir");
    if (copyButton) copyButton.disabled = true;
    setText("settings-copy-state", "");
  }

  async function loadSettingsStatus() {
    setText("settings-summary", "Loading status…");
    try {
      var status = await dxFetch("/v1/status");
      var parsed = asObject(status);
      if (!parsed) {
        renderStatusError("The status response was not understood. Choose “Check again” to retry.");
        return;
      }
      renderSettingsStatus(parsed);
    } catch (err) {
      var message = err && typeof err.message === "string" ? err.message : "Unknown error.";
      renderStatusError("Could not load Local Core status: " + message + " Choose “Check again” to retry.");
    }
  }

  /* ---------------- copy data directory ---------------- */

  async function copyDataDir() {
    if (!settingsDataDir) return;
    var copied = false;
    try {
      if (window.navigator && window.navigator.clipboard && typeof window.navigator.clipboard.writeText === "function") {
        await window.navigator.clipboard.writeText(settingsDataDir);
        copied = true;
      }
    } catch (err) { copied = false; }
    if (!copied) {
      var textarea = null;
      try {
        textarea = document.createElement("textarea");
        textarea.value = settingsDataDir;
        textarea.setAttribute("readonly", "");
        textarea.style.position = "fixed";
        textarea.style.opacity = "0";
        document.body.appendChild(textarea);
        textarea.select();
        copied = typeof document.execCommand === "function" ? document.execCommand("copy") : false;
      } catch (err) {
        copied = false;
      }
      if (textarea && textarea.parentNode) textarea.parentNode.removeChild(textarea);
    }
    setText(
      "settings-copy-state",
      copied ? "Data directory copied." : "Could not copy the data directory. Select the path and copy it manually."
    );
  }

  /* ---------------- init ---------------- */

  function initSettingsFragment() {
    if (settingsInitialized) return;
    if (!byId("settings-fragment")) return;
    settingsInitialized = true;
    try { window.__agentstoreSettingsInitialized = true; } catch (err) { /* guard unavailable */ }

    initSettingsToken();

    var retryButton = byId("settings-retry");
    if (retryButton) {
      retryButton.addEventListener("click", function () { loadSettingsStatus(); });
    }
    var copyButton = byId("settings-copy-data-dir");
    if (copyButton) {
      copyButton.addEventListener("click", function () { copyDataDir(); });
    }
    loadSettingsStatus();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initSettingsFragment);
  } else {
    initSettingsFragment();
  }
})();
`,
};
