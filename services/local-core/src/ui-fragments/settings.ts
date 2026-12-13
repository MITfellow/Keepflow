/**
 * Settings UI fragment for the Local Core shell.
 *
 * Status rows render from `GET /v1/status`; Appearance (below)
 * reads/writes `GET`/`POST /v1/settings`. Field shapes verified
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
 * Appearance: `GET /v1/settings` is read on load, falling back to
 * localStorage `agentstore-theme`, and a Light/Dark change POSTs
 * `{theme}` to `/v1/settings` with the core headers. Only a
 * successful POST applies `document.documentElement.dataset.theme`
 * and persists the localStorage copy; a 404 (endpoint not wired
 * yet) reverts the radios and says the theme is not reported by
 * Local Core yet instead of faking a save. The shell `fetchJson`
 * in `src/ui.ts:664` takes only a path (always GET), so writes are
 * never delegated to a one-argument helper. Dark CSS here is
 * interim and fragment-scoped under
 * `:root[data-theme="dark"] .settings-fragment`, redefining the
 * shell tokens for this subtree; the coordinator may later lift
 * those values into the shell `:root` in `src/ui.ts`.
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

    <h3 class="settings-group-title">Account</h3>
    <dl class="facts settings-facts">
      <div class="settings-row"><dt>Account</dt><dd id="settings-account">Not reported by Local Core yet</dd></div>
    </dl>

    <h3 class="settings-group-title">Workspace</h3>
    <dl class="facts settings-facts">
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

    <h3 class="settings-group-title" id="settings-appearance-heading">Appearance</h3>
    <fieldset class="settings-theme-fieldset" id="settings-theme-fieldset">
      <legend class="settings-theme-legend">Theme</legend>
      <p id="settings-theme-state" class="settings-theme-state settings-fine-print" role="status" aria-live="polite">Theme: not reported by Local Core yet</p>
      <div class="settings-theme-options">
        <label class="settings-theme-option" for="settings-theme-light">
          <input type="radio" id="settings-theme-light" name="settings-theme" value="light" checked>
          <span>Light</span>
        </label>
        <label class="settings-theme-option" for="settings-theme-dark">
          <input type="radio" id="settings-theme-dark" name="settings-theme" value="dark">
          <span>Dark</span>
        </label>
      </div>
    </fieldset>

    <h3 class="settings-group-title">Data</h3>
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

/* Interim dark tokens, scoped to this fragment subtree. The shell
   :root in ui.ts is still light-only, so dark values are redefined
   here for this fragment (shell names and --settings-* names) until
   the coordinator lifts them into ui.ts. Text values checked at
   >= 4.5:1 on --settings-paper #1d1d1f: ink #f5f5f7 (15.5:1),
   muted #aeaeb2 (7.6:1), accent #6cb2f5 (7.5:1), danger #ff8a80
   (7.4:1); border-strong #98989f is 5.9:1. */
:root[data-theme="dark"] .settings-fragment {
  --ink: #f5f5f7;
  --paper: #1d1d1f;
  --inset: #2c2c2e;
  --muted: #aeaeb2;
  --border: #6e6e73;
  --border-strong: #98989f;
  --accent: #6cb2f5;
  --danger-ink: #ff8a80;
  --settings-ink: #f5f5f7;
  --settings-paper: #1d1d1f;
  --settings-inset: #2c2c2e;
  --settings-muted: #aeaeb2;
  --settings-border: #6e6e73;
  --settings-border-strong: #98989f;
  --settings-accent: #6cb2f5;
  --settings-danger-ink: #ff8a80;
}

.settings-panel {
  background: transparent;
  color: var(--settings-ink);
  border: 0;
  padding: 0 0 16px;
  margin-bottom: 1rem;
}

.settings-summary { margin: 0 0 12px; color: var(--settings-muted); font-size: 13px; }

.settings-group-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--settings-muted);
  margin: 16px 0 4px;
}

.settings-facts { display: grid; grid-template-columns: 1fr; gap: 0; margin: 0 0 12px; }
.settings-row {
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem 1rem;
  padding: 6px 0;
  border-bottom: 1px solid var(--settings-border);
  font-size: 13px;
  line-height: 1.45;
}
.settings-row:last-child { border-bottom: 0; }
.settings-facts dt { color: var(--settings-muted); min-width: 10.5rem; }
.settings-facts dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.settings-row--data dd { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
.settings-data-dir { overflow-wrap: anywhere; }
.settings-copy-state { color: var(--settings-muted); font-size: 12px; }

.settings-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; margin: 0 0 12px; }

.settings-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 36px;
  padding: 0 14px;
  border-radius: 8px;
  border: 1px solid var(--settings-ink);
  background: var(--settings-paper);
  color: var(--settings-ink);
  font: inherit;
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
}
.settings-button:hover:not(:disabled) { background: var(--settings-inset); }
.settings-button:disabled { opacity: 0.55; cursor: not-allowed; }
.settings-copy-button { height: 36px; }

.settings-danger {
  border-top: 1px solid var(--settings-border);
  padding: 4px 0 0;
  margin-top: 20px;
}
.settings-danger .settings-group-title { margin-top: 0; color: var(--settings-danger-ink); }
.settings-danger-button {
  background: transparent;
  border-color: transparent;
  color: var(--settings-danger-ink);
}
.settings-danger-button:hover:not(:disabled) { background: var(--settings-inset); }

.settings-fine-print { color: var(--settings-muted); font-size: 12.5px; }

.settings-fragment :focus-visible { outline: 3px solid var(--settings-accent); outline-offset: 2px; }
.settings-fragment code {
  background: var(--settings-inset);
  border: 1px solid var(--settings-border);
  border-radius: 6px;
  padding: 0.125rem 0.375rem;
  overflow-wrap: anywhere;
}

.settings-theme-fieldset {
  border: 0;
  margin: 0 0 12px;
  padding: 0;
  min-width: 0;
}
.settings-theme-legend {
  font-size: 12px;
  font-weight: 600;
  color: var(--settings-muted);
  padding: 0;
  margin: 0 0 6px;
}
.settings-theme-state { margin: 0 0 8px; }
.settings-theme-options { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.settings-theme-option {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  height: 36px;
  padding: 0 14px;
  border: 1px solid var(--settings-border-strong);
  border-radius: 999px;
  background: var(--settings-paper);
  color: var(--settings-ink);
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
}
.settings-theme-option input {
  width: 1rem;
  height: 1rem;
  margin: 0;
  flex: none;
  accent-color: var(--settings-accent);
}
.settings-theme-option:has(input:checked) {
  border-color: var(--settings-accent);
  background: var(--settings-inset);
  font-weight: 600;
}
.settings-theme-option:has(input:disabled) { opacity: 0.55; cursor: not-allowed; }
.settings-theme-fieldset:disabled .settings-theme-option { cursor: not-allowed; }

:root[data-theme="dark"] .settings-panel {
  background: transparent;
  color: var(--ink, #f5f5f7);
  border: 0;
}
:root[data-theme="dark"] .settings-facts dt { color: var(--muted, #aeaeb2); }
:root[data-theme="dark"] .settings-button {
  background: var(--paper, #1d1d1f);
  border-color: var(--ink, #f5f5f7);
  color: var(--ink, #f5f5f7);
}
:root[data-theme="dark"] .settings-button:hover:not(:disabled) { background: var(--inset, #2c2c2e); }
:root[data-theme="dark"] .settings-copy-state,
:root[data-theme="dark"] .settings-theme-state,
:root[data-theme="dark"] .settings-fine-print { color: var(--muted, #aeaeb2); }
:root[data-theme="dark"] .settings-theme-option {
  background: var(--paper, #1d1d1f);
  border-color: var(--border-strong, #98989f);
  color: var(--ink, #f5f5f7);
}
:root[data-theme="dark"] .settings-theme-option:has(input:checked) {
  border-color: var(--accent, #6cb2f5);
  background: var(--inset, #2c2c2e);
}
:root[data-theme="dark"] .settings-danger { border-top-color: var(--border, #6e6e73); }
:root[data-theme="dark"] .settings-danger .settings-group-title,
:root[data-theme="dark"] .settings-danger-button {
  color: var(--danger-ink, #ff8a80);
}
:root[data-theme="dark"] .settings-danger-button {
  background: transparent;
  border-color: transparent;
}
:root[data-theme="dark"] .settings-danger-button:hover:not(:disabled) { background: var(--inset, #2c2c2e); }
:root[data-theme="dark"] .settings-fragment code {
  background: var(--inset, #2c2c2e);
  border-color: var(--border, #6e6e73);
}
:root[data-theme="dark"] .settings-fragment :focus-visible { outline-color: var(--accent, #6cb2f5); }

/* --- Exact-UI pass (W1-2): one calm settings column, no duplicated facts.
   The shell appends its own Connection status panel after this fragment;
   Policy/Device/Sessions/Core version and the retry button duplicate the
   facts above, so those rows are hidden here (ids stay in the DOM for the
   shell JS). The remaining facts (Pairing, Cloud reachable/address, local
   projects) stay as the Connection group. --- */
#tab-settings { max-width: 760px; }
.settings-fragment .settings-panel { padding-bottom: 4px; }
.settings-fragment #settings-heading { font-size: 1.375rem; letter-spacing: -0.01em; margin: 0 0 4px; }
.settings-fragment .settings-summary { margin: 0 0 16px; font-size: 13.5px; line-height: 1.45; }
.settings-fragment .settings-group-title {
  font-size: 13px; font-weight: 600; color: var(--settings-ink);
  margin: 20px 0 2px; letter-spacing: 0;
}
.settings-fragment .settings-row { padding: 8px 0; font-size: 13.5px; }
.settings-fragment .settings-actions { margin: 16px 0 0; }
.settings-fragment .settings-theme-option:has(input:checked) {
  background: var(--settings-ink); color: var(--settings-paper); border-color: var(--settings-ink);
}
.settings-fragment .settings-theme-option:has(input:checked) input { accent-color: var(--settings-paper); }
.settings-fragment .settings-danger-button {
  border: 1px solid var(--settings-danger-ink); border-radius: 8px;
  background: transparent; padding: 0 14px;
}
#tab-settings > .fine-print { color: var(--muted, #515154); font-size: 12.5px; line-height: 1.5; margin: 8px 0 0; }
#tab-settings > .panel { border: 0; background: transparent; padding: 0 0 4px; }
#tab-settings > .panel h2 { font-size: 13px; font-weight: 600; margin: 20px 0 2px; }
#tab-settings > .panel .facts { gap: 0; margin: 0; }
#tab-settings > .panel .facts div { padding: 8px 0; border-bottom: 1px solid var(--border, #d2d2d7); font-size: 13.5px; }
#tab-settings > .panel .facts div:last-child { border-bottom: 0; }
#tab-settings > .panel .facts dt { color: var(--muted, #515154); }
#tab-settings .facts div:has(> #status-policy-state),
#tab-settings .facts div:has(> #status-device-state),
#tab-settings .facts div:has(> #status-sessions-count),
#tab-settings .facts div:has(> #status-core-version),
#tab-settings #status-summary,
#tab-settings #retry-button { display: none !important; }
#tab-settings #not-paired:not([hidden]) {
  background: var(--inset, #f5f5f7); border-radius: 12px; padding: 14px 16px; margin-top: 16px;
}
#tab-settings #not-paired h2 { margin-top: 0; }
#tab-settings #not-paired code {
  background: var(--paper, #ffffff); border: 1px solid var(--border, #d2d2d7);
  border-radius: 6px; padding: 0.125rem 0.375rem; overflow-wrap: anywhere;
}
#tab-settings > .panel p { font-size: 13.5px; line-height: 1.5; margin: 0 0 8px; overflow-wrap: anywhere; }
@media (max-width: 560px) {
  .settings-fragment .settings-facts dt { min-width: 0; flex: 1 1 100%; }
  #tab-settings > .panel .facts dt { min-width: 0; flex: 1 1 100%; }
  .settings-fragment .settings-button,
  .settings-fragment .settings-theme-option { min-height: 44px; }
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
  var THEME_STORAGE_KEY = "agentstore-theme";
  var currentTheme = "";
  var settingsThemeReported = false;
  var settingsThemeSaving = false;
  var settingsThemeLoading = false;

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
              loadThemeSettings();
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
    var opts = options || {};
    var method = typeof opts.method === "string" ? opts.method : "GET";
    var isRead = method === "GET" && opts.body === undefined;
    var fetchJson = existingHelper("fetchJson");
    var hostDxFetch = existingHelper("dxFetch");
    if (isRead && fetchJson) return fetchJson(path);
    if (!isRead) {
      if (hostDxFetch) return hostDxFetch(path, options);
      /* The shell fetchJson in ui.ts takes only a path (always GET),
         so a write must not be delegated to a one-argument helper:
         it would silently become a GET and fake a save. Helpers
         declared for (path, options) are honoured; otherwise fall
         through to the token-carrying fetch below. */
      if (fetchJson && fetchJson.length !== 1) return fetchJson(path, options);
      if (typeof fetch !== "function" && fetchJson) return fetchJson(path, options);
    } else if (hostDxFetch) {
      return hostDxFetch(path, options);
    }
    var headers = { "x-agentstore-core": "1", accept: "application/json" };
    if (opts.headers && typeof opts.headers === "object") {
      Object.keys(opts.headers).forEach(function (key) { headers[key] = opts.headers[key]; });
    }
    try {
      var withToken = existingHelper("withCoreToken");
      if (withToken) {
        var decorated = withToken(headers);
        if (decorated && typeof decorated === "object") headers = decorated;
      }
    } catch (err) { /* host token helper unavailable; use the mirrored token */ }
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

  /* ---------------- theme (Appearance) ---------------- */

  function isValidTheme(value) {
    return value === "light" || value === "dark";
  }

  function themeLabel(theme) {
    return theme === "dark" ? "Dark" : "Light";
  }

  function storedTheme() {
    try {
      var storage = window.localStorage;
      var value = storage && typeof storage.getItem === "function" ? storage.getItem(THEME_STORAGE_KEY) : "";
      return isValidTheme(value) ? value : "";
    } catch (err) {
      return "";
    }
  }

  function persistTheme(theme) {
    if (!isValidTheme(theme)) return;
    try {
      var storage = window.localStorage;
      if (storage && typeof storage.setItem === "function") storage.setItem(THEME_STORAGE_KEY, theme);
    } catch (err) { /* storage unavailable; the applied theme still stands */ }
  }

  function themeFromPayload(payload) {
    var parsed = asObject(payload);
    if (!parsed) return "";
    if (isValidTheme(parsed.theme)) return parsed.theme;
    var nested = asObject(parsed.settings);
    return nested && isValidTheme(nested.theme) ? nested.theme : "";
  }

  function setThemeRadios(theme) {
    var lightRadio = byId("settings-theme-light");
    if (lightRadio) lightRadio.checked = theme === "light";
    var darkRadio = byId("settings-theme-dark");
    if (darkRadio) darkRadio.checked = theme === "dark";
  }

  function applyTheme(theme) {
    if (!isValidTheme(theme)) return;
    currentTheme = theme;
    try {
      var root = document.documentElement;
      if (root) {
        if (!root.dataset || typeof root.dataset !== "object") {
          try { root.dataset = {}; } catch (err2) { /* dataset stays unavailable */ }
        }
        if (root.dataset) root.dataset.theme = theme;
        if (typeof root.setAttribute === "function") root.setAttribute("data-theme", theme);
      }
    } catch (err) { /* document root unavailable in this host */ }
    setThemeRadios(theme);
  }

  function setThemeControlsDisabled(disabled) {
    var fieldset = byId("settings-theme-fieldset");
    if (fieldset) fieldset.disabled = disabled;
    var lightRadio = byId("settings-theme-light");
    if (lightRadio) lightRadio.disabled = disabled;
    var darkRadio = byId("settings-theme-dark");
    if (darkRadio) darkRadio.disabled = disabled;
  }

  function themeErrorText(err) {
    return err && typeof err.message === "string" && err.message.length > 0 ? err.message : "Unknown error.";
  }

  async function loadThemeSettings() {
    if (settingsThemeLoading) return;
    settingsThemeLoading = true;
    try {
      var payload = await dxFetch("/v1/settings");
      var reported = themeFromPayload(payload);
      if (reported) {
        settingsThemeReported = true;
        applyTheme(reported);
        persistTheme(reported);
        setText("settings-theme-state", "Theme: " + themeLabel(reported) + " (saved in Local Core)");
      } else {
        settingsThemeReported = false;
        var storedOnMissing = storedTheme();
        if (storedOnMissing) applyTheme(storedOnMissing);
        setText("settings-theme-state", "Theme: not reported by Local Core yet");
      }
    } catch (err) {
      settingsThemeReported = false;
      var storedOnError = storedTheme();
      if (storedOnError) applyTheme(storedOnError);
      if (err && err.status === 404) {
        setText("settings-theme-state", "Theme: not reported by Local Core yet");
      } else {
        setText("settings-theme-state", "Theme: not reported by Local Core yet. Could not load the theme setting: " + themeErrorText(err));
      }
    } finally {
      settingsThemeLoading = false;
    }
  }

  async function saveTheme(value) {
    if (!isValidTheme(value) || settingsThemeSaving) return;
    settingsThemeSaving = true;
    setThemeControlsDisabled(true);
    setText("settings-theme-state", "Saving theme…");
    try {
      var payload = await dxFetch("/v1/settings", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ theme: value }),
      });
      var confirmed = themeFromPayload(payload) || value;
      settingsThemeReported = true;
      applyTheme(confirmed);
      persistTheme(confirmed);
      setText("settings-theme-state", "Theme saved: " + themeLabel(confirmed) + ".");
    } catch (err) {
      var revertTheme = currentTheme || storedTheme() || "light";
      setThemeRadios(revertTheme);
      if (err && err.status === 404) {
        settingsThemeReported = false;
        setText("settings-theme-state", "Theme: not reported by Local Core yet. Your choice was not saved.");
      } else {
        setText("settings-theme-state", "Could not save theme: " + themeErrorText(err) + " Your previous theme is still in use.");
      }
    } finally {
      settingsThemeSaving = false;
      setThemeControlsDisabled(false);
    }
  }

  function onThemeChange(event) {
    var value = "";
    var target = event && event.target ? event.target : null;
    if (target && isValidTheme(target.value)) value = target.value;
    if (!value) {
      var lightRadio = byId("settings-theme-light");
      if (lightRadio && lightRadio.checked) value = "light";
    }
    if (!value) {
      var darkRadio = byId("settings-theme-dark");
      if (darkRadio && darkRadio.checked) value = "dark";
    }
    if (isValidTheme(value)) saveTheme(value);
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
      retryButton.addEventListener("click", function () {
        loadSettingsStatus();
        loadThemeSettings();
      });
    }
    var copyButton = byId("settings-copy-data-dir");
    if (copyButton) {
      copyButton.addEventListener("click", function () { copyDataDir(); });
    }
    var lightRadio = byId("settings-theme-light");
    if (lightRadio) lightRadio.addEventListener("change", onThemeChange);
    var darkRadio = byId("settings-theme-dark");
    if (darkRadio) darkRadio.addEventListener("change", onThemeChange);

    var initialTheme = storedTheme();
    if (initialTheme) applyTheme(initialTheme);
    loadThemeSettings();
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
