/**
 * UI fragment: enhanced recent-tasks activity list for Local Core.
 *
 * Server shape (read-only inspection):
 *   GET /v1/tasks -> { tasks: TaskRecord[] } (src/server.ts:810-812),
 *   newest first. TaskRecord (src/tasks.ts:71-85): id, status
 *   (running|completed|failed|approval_blocked|error|stopped), exitCode,
 *   startedAt, endedAt (null while running), task (already truncated to
 *   200 chars server-side), agentEntry (string|null), mode, optional
 *   sessionId. POST /v1/tasks/:id/stop returns the updated record
 *   (src/server.ts:1120-1121).
 *
 * This fragment replaces the static "Recent tasks" block in ui.ts
 * (loadTasks, src/ui.ts:1156-1196) with a live list grouped Codex-style
 * under "Running" / "Finished" headings (each heading rendered only
 * when its group is non-empty): status dot + text, elapsed time while
 * running / ended time + duration after, truncated task text,
 * agentEntry basename, mode when present, a short-session link that
 * dispatches dx-resume-session, a Stop button only while running, a
 * Refresh button, and a running-count chip with polite aria-live.
 * There is no automations backend, so no create/run controls are shown;
 * the empty state is this fragment's own plain markup (copy matching
 * the shell empty-states "no-tasks" preset), never a dependency on
 * empty-states.ts being wired. Server errors shaped {code, message}
 * (sendError in server.ts) surface their plain-language message,
 * including 409 busy and 403 policy refusals.
 *
 * Token acquisition mirrors ui.ts (src/ui.ts:549-615 and the
 * agents-view fragment): desktop bridge getCoreToken() first (sync
 * string, or a promise that is awaited), else sessionStorage key
 * "agentstore-core-token"; sent as x-agentstore-core-token alongside
 * x-agentstore-core: 1. If the host page already exposes a global
 * withCoreToken helper it is used to decorate headers first.
 *
 * Session link contract: clicking dispatches
 * CustomEvent("dx-resume-session", { detail: { sessionId, entry, cwd,
 * taskId, agentEntry } }) on document — the same detail shape the
 * sidebar-threads fragment uses. TaskRecord carries no cwd, so cwd is
 * "" (resumeSessionInChat in ui.ts tolerates that) and entry is the
 * task's agentEntry ("" when the default agent was used).
 *
 * All server/on-disk strings are assigned with textContent only.
 */

export interface UiFragment {
  readonly id: string;
  readonly html: string;
  readonly css: string;
  readonly js: string;
}

const HTML = `<section class="ta-root" id="tasks-activity" data-fragment="tasks-activity" aria-labelledby="ta-title">
  <div class="ta-head">
    <h3 class="ta-title" id="ta-title">Recent tasks</h3>
    <span class="ta-chip ta-running-chip" id="ta-running-chip" role="status" aria-live="polite">0 running</span>
    <button type="button" class="ta-btn ta-refresh" id="ta-refresh">Refresh</button>
  </div>
  <p class="ta-state" id="ta-state" role="status" aria-live="polite">Loading tasks…</p>
  <div class="ta-groups" id="ta-groups"></div>
  <div class="ta-empty" id="ta-empty" role="status" aria-live="polite" hidden>
    <p class="ta-empty-title">No tasks yet</p>
    <p class="ta-empty-body">No tasks have been started on this device yet.</p>
  </div>
</section>`;

const CSS = `.ta-root {
  color: var(--ink, #1d1d1f);
  font: inherit;
}
.ta-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.5rem;
}
.ta-title {
  font-size: 15px;
  font-weight: 600;
  margin: 0;
}
.ta-chip {
  display: inline-flex;
  align-items: center;
  height: 24px;
  min-height: 24px;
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
.ta-chip--active {
  border-color: var(--accent, #0066cc);
  background: var(--accent-soft, #e8f1fb);
  color: var(--accent-hover, #004f9f);
}
.ta-state {
  margin: 6px 0 0;
  color: var(--muted, #515154);
  font-size: 12.5px;
}
.ta-root [hidden] {
  display: none !important;
}
.ta-groups {
  margin-top: 8px;
}
.ta-group + .ta-group {
  margin-top: 12px;
}
.ta-group-title {
  margin: 0 0 4px;
  color: var(--muted, #515154);
  font-size: 12px;
  font-weight: 600;
}
.ta-list {
  list-style: none;
  margin: 0;
  padding: 0;
}
.ta-empty {
  margin: 0.5rem 0 0;
}
.ta-empty-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}
.ta-empty-body {
  margin: 2px 0 0;
  color: var(--muted, #515154);
  font-size: 12.5px;
  overflow-wrap: anywhere;
}
.ta-item {
  padding: 8px 0;
  border-top: 1px solid var(--border, #d2d2d7);
  overflow-wrap: anywhere;
}
.ta-item:first-child {
  border-top: 0;
}
.ta-item-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.25rem 0.75rem;
}
.ta-status {
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.3;
}
.ta-dot {
  display: inline-block;
  flex: none;
  width: 0.625rem;
  height: 0.625rem;
  border-radius: 50%;
  background: var(--border-strong, #86868b);
}
.ta-dot--running {
  background: var(--accent, #0066cc);
  animation: ta-pulse 1.6s ease-in-out infinite;
}
.ta-dot--completed {
  background: #1a7f37;
}
.ta-dot--failed,
.ta-dot--error {
  background: var(--danger-ink, #b3261e);
}
.ta-dot--approval-blocked,
.ta-dot--stopped,
.ta-dot--unknown {
  background: var(--muted, #515154);
}
@keyframes ta-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}
.ta-time {
  color: var(--muted, #515154);
  font-size: 12px;
}
.ta-task {
  margin: 4px 0 0;
  font-size: 13px;
  font-weight: 500;
  line-height: 1.45;
  overflow-wrap: anywhere;
  overflow: hidden;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  line-clamp: 2;
}
.ta-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.375rem 0.5rem;
  margin-top: 4px;
  color: var(--muted, #515154);
  font-size: 12px;
  line-height: 1.4;
}
.ta-meta > * + *:not(.ta-btn)::before {
  content: "·";
  margin-right: 0.5rem;
  color: var(--border-strong, #86868b);
}
.ta-agent {
  overflow-wrap: anywhere;
}
.ta-session {
  display: inline-flex;
  align-items: center;
  min-height: 36px;
  min-width: 44px;
  padding: 0 4px;
  color: var(--accent, #0066cc);
  font-size: 12.5px;
  line-height: 1.3;
  text-decoration: underline;
  overflow-wrap: anywhere;
}
.ta-session:hover {
  color: var(--accent-hover, #004f9f);
}
.ta-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 32px;
  min-height: 32px;
  padding: 0 14px;
  border: 1px solid var(--ink, #1d1d1f);
  border-radius: 999px;
  background: var(--paper, #ffffff);
  color: var(--ink, #1d1d1f);
  font: inherit;
  font-size: 12.5px;
  line-height: 1;
  cursor: pointer;
}
.ta-btn:hover {
  background: var(--inset, #f5f5f7);
}
.ta-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.ta-refresh {
  margin-left: auto;
}
.ta-stop {
  height: 32px;
  min-height: 32px;
  padding: 0 12px;
  border-radius: 999px;
  border-color: var(--danger-ink, #b3261e);
  color: var(--danger-ink, #b3261e);
  font-size: 12.5px;
}
.ta-stop:hover {
  background: var(--inset, #f5f5f7);
}
.ta-root :focus-visible {
  outline: 3px solid var(--accent, #0066cc);
  outline-offset: 2px;
}
@media (prefers-reduced-motion: reduce) {
  .ta-dot--running {
    animation: none;
  }
}
/* --- Exact-UI pass (W1-3): the New task form and streamed output are
   ui.ts markup; style them from here. Honest one-shot task copy stays. --- */
#tab-tasks { max-width: 760px; }
#tab-tasks > .panel { border: 0; background: transparent; padding: 0; }
#tab-tasks #new-task-heading { font-size: 1.25rem; letter-spacing: -0.01em; margin: 0 0 4px; }
#tab-tasks .fine-print { color: var(--muted, #515154); font-size: 12.5px; line-height: 1.5; margin: 0 0 14px; }
#tab-tasks #task-form { display: grid; grid-template-columns: 1fr 1fr; gap: 0 16px; margin: 0 0 12px; }
#tab-tasks #task-form .field { margin-bottom: 12px; min-width: 0; }
#tab-tasks #task-form .field:first-child,
#tab-tasks #task-form > p { grid-column: 1 / -1; }
#tab-tasks #task-form > p { margin: 2px 0 0; }
#tab-tasks #task-form label { font-size: 13px; font-weight: 600; margin-bottom: 6px; }
#tab-tasks #task-input { min-height: 5.5rem; border-radius: 10px; font-size: 14px; line-height: 1.5; }
#tab-tasks #task-agent, #tab-tasks #task-mode { border-radius: 10px; font-size: 13.5px; }
#tab-tasks #task-start {
  background: var(--ink, #1d1d1f); color: var(--paper, #ffffff);
  border-color: var(--ink, #1d1d1f); border-radius: 10px; font-weight: 600; padding: 0 18px;
}
#tab-tasks #task-start:hover { background: #3a3a3c; }
#tab-tasks #task-form-state { color: var(--muted, #515154); font-size: 13px; margin: 0 0 12px; }
#tab-tasks #task-view { border-top: 1px solid var(--border, #d2d2d7); margin-top: 14px; padding-top: 12px; }
#tab-tasks #task-view .transcript-title { font-size: 15px; font-weight: 600; margin: 0 0 4px; }
#tab-tasks #task-status-line { color: var(--muted, #515154); font-size: 13px; margin: 0 0 8px; }
#tab-tasks #task-stop {
  min-height: 36px; padding: 0 16px; border-radius: 999px;
  border-color: var(--danger-ink, #b3261e); color: var(--danger-ink, #b3261e);
  background: var(--paper, #ffffff); font-size: 13px; font-weight: 600;
}
#tab-tasks #task-output {
  max-height: 320px; overflow: auto; margin-top: 10px; padding: 10px 12px;
  border: 1px solid var(--border, #d2d2d7); border-radius: 12px;
  background: var(--inset, #f5f5f7);
}
#tab-tasks #task-output .task-line {
  padding: 2px 0; border-top: 0; font-size: 13px; line-height: 1.5;
}
#tab-tasks .ta-root { margin-top: 18px; border-top: 1px solid var(--border, #d2d2d7); padding-top: 14px; }
#tab-tasks .ta-item { padding: 10px 10px; border-radius: 10px; }
#tab-tasks .ta-item:hover { background: var(--inset, #f5f5f7); }
#tab-tasks .ta-item:first-child { border-top: 0; }
#tab-tasks .ta-empty { padding: 14px 12px; border-radius: 12px; text-align: center; }
@media (max-width: 560px) {
  #tab-tasks #task-form { grid-template-columns: 1fr; }
  #tab-tasks .ta-btn, #tab-tasks .ta-session, #tab-tasks #task-stop, #tab-tasks #task-start { min-height: 44px; }
  #tab-tasks #task-start { width: 100%; }
}`;

const JS = `"use strict";
(function () {
  if (typeof document === "undefined") return;

  var ROOT_SELECTOR = '[data-fragment="tasks-activity"]';
  var TOKEN_KEY = "agentstore-core-token";
  var cachedToken = "";
  var tickTimer = null;
  var elapsedNodes = [];

  function rootEl() {
    return document.querySelector(ROOT_SELECTOR);
  }

  function q(root, selector) {
    return root ? root.querySelector(selector) : null;
  }

  function setText(el, text) {
    if (el) el.textContent = text;
  }

  function errorMessage(err) {
    return err && typeof err.message === "string" && err.message.length > 0 ? err.message : "unknown error";
  }

  /* ------------------------- core token (mirrors ui.ts) ------------------------- */

  function sessionToken() {
    try {
      var value = window.sessionStorage.getItem(TOKEN_KEY);
      return typeof value === "string" ? value : "";
    } catch (err) {
      return "";
    }
  }

  function storeToken(token) {
    try {
      window.sessionStorage.setItem(TOKEN_KEY, token);
    } catch (err) { /* storage unavailable */ }
  }

  async function resolveToken() {
    try {
      var bridge = window.agentstoreDesktop;
      if (bridge && typeof bridge.getCoreToken === "function") {
        var value = bridge.getCoreToken();
        if (typeof value === "string" && value.length > 0) {
          cachedToken = value;
          storeToken(value);
          return value;
        }
        if (value && typeof value.then === "function") {
          var resolved = await value;
          if (typeof resolved === "string" && resolved.length > 0) {
            cachedToken = resolved;
            storeToken(resolved);
            return resolved;
          }
        }
      }
    } catch (err) { /* bridge unavailable; fall back to session storage */ }
    var stored = sessionToken();
    if (stored.length > 0) {
      cachedToken = stored;
      return stored;
    }
    return cachedToken;
  }

  function authHeaders(token, extra) {
    var out = { "x-agentstore-core": "1", accept: "application/json" };
    var source = extra || {};
    Object.keys(source).forEach(function (key) {
      out[key] = source[key];
    });
    try {
      if (typeof window.withCoreToken === "function") {
        var decorated = window.withCoreToken(out);
        if (decorated && typeof decorated === "object") out = decorated;
      }
    } catch (err) { /* host helper unavailable; use the mirrored token */ }
    if (token) out["x-agentstore-core-token"] = token;
    return out;
  }

  function friendlyError(payload, status) {
    var code = payload && typeof payload === "object" && typeof payload.code === "string" ? payload.code : "";
    /* Server sendError shape is {code, message}: prefer its plain-language
       message verbatim (covers 409 busy and 403 policy refusals). */
    if (payload && typeof payload === "object") {
      if (typeof payload.message === "string" && payload.message.length > 0) return payload.message;
      if (payload.error && typeof payload.error === "object" && typeof payload.error.message === "string" && payload.error.message.length > 0) {
        return payload.error.message;
      }
    }
    if (code === "busy" || status === 409) return "This device is busy right now. Wait a moment and try again.";
    if (code === "core_token_required") return "Enter the Local Core token to continue.";
    if (code === "core_token_invalid") return "That Local Core token was not accepted. Enter the Local Core token again.";
    if (code === "not_paired") return "Local Core is not paired. Pair it with a portal token first.";
    if (code === "device_revoked") return "This device was removed, so tasks cannot run or be stopped here. Reconnect it from a paired device.";
    if (code === "kill_switch") return "Runs are paused by your workspace admin (kill switch on). Nothing will run until it is turned off.";
    if (code === "policy_expired") return "This device permission has expired. Reconnect this device, then try again.";
    if (status === 403) return "This device is not allowed to do that right now. Check its pairing and permission, then try again.";
    return "Request failed (" + status + ").";
  }

  async function fetchJson(path, options) {
    var token = await resolveToken();
    var init = {
      method: options && typeof options.method === "string" ? options.method : "GET",
      headers: authHeaders(token, options ? options.headers : null),
    };
    if (options && typeof options.body === "string") init.body = options.body;
    var response = await fetch(path, init);
    var text = await response.text();
    var payload = null;
    if (text.length > 0) {
      try { payload = JSON.parse(text); } catch (err) { payload = null; }
    }
    if (!response.ok) {
      var error = new Error(friendlyError(payload, response.status));
      error.status = response.status;
      error.code = payload && typeof payload === "object" && typeof payload.code === "string" ? payload.code : "";
      throw error;
    }
    return payload;
  }

  /* ------------------------------ formatting ------------------------------ */

  function statusLabel(status) {
    if (status === "running") return "Running";
    if (status === "completed") return "Completed";
    if (status === "failed") return "Failed";
    if (status === "approval_blocked") return "Approval blocked";
    if (status === "error") return "Error";
    if (status === "stopped") return "Stopped";
    return typeof status === "string" && status.length > 0 ? status : "Unknown";
  }

  function statusClass(status) {
    if (status === "running") return "running";
    if (status === "completed") return "completed";
    if (status === "failed") return "failed";
    if (status === "error") return "error";
    if (status === "approval_blocked") return "approval-blocked";
    if (status === "stopped") return "stopped";
    return "unknown";
  }

  function agentBasename(value) {
    if (typeof value !== "string" || value.length === 0) return "Default agent";
    var backslash = String.fromCharCode(92);
    var parts = value.split(backslash).join("/").split("/").filter(function (part) {
      return part.length > 0;
    });
    return parts.length > 0 ? parts[parts.length - 1] : value;
  }

  function parseTime(value) {
    if (typeof value !== "string" || value.length === 0) return NaN;
    return new Date(value).getTime();
  }

  function formatTime(value) {
    var parsed = parseTime(value);
    if (isNaN(parsed)) return typeof value === "string" && value.length > 0 ? value : "Unknown time";
    return new Date(parsed).toLocaleString();
  }

  function pad2(n) {
    return ("0" + n).slice(-2);
  }

  function formatDuration(ms) {
    if (typeof ms !== "number" || isNaN(ms) || ms < 0) return "0s";
    var totalSeconds = Math.floor(ms / 1000);
    if (totalSeconds < 60) return totalSeconds + "s";
    var minutes = Math.floor(totalSeconds / 60);
    if (minutes < 60) return minutes + "m " + pad2(totalSeconds % 60) + "s";
    var hours = Math.floor(minutes / 60);
    return hours + "h " + pad2(minutes % 60) + "m";
  }

  function timeText(item) {
    var startedMs = parseTime(item && item.startedAt);
    var endedMs = parseTime(item && item.endedAt);
    if (item && item.status === "running") {
      if (isNaN(startedMs)) return "Elapsed time unknown";
      return formatDuration(Date.now() - startedMs) + " elapsed";
    }
    if (item && typeof item.endedAt === "string" && item.endedAt.length > 0) {
      var text = "Ended " + formatTime(item.endedAt);
      if (!isNaN(startedMs) && !isNaN(endedMs) && endedMs >= startedMs) {
        text += " · ran " + formatDuration(endedMs - startedMs);
      }
      return text;
    }
    if (!isNaN(startedMs)) return "Started " + formatTime(item.startedAt);
    return "Time unknown";
  }

  function truncateText(text, maxLength) {
    if (text.length <= maxLength) return text;
    return text.slice(0, maxLength - 1) + "…";
  }

  function sessionShort(sessionId) {
    return sessionId.length > 8 ? sessionId.slice(0, 8) + "…" : sessionId;
  }

  /* ------------------------------ elapsed tick ------------------------------ */

  function stopTick() {
    if (tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }

  function updateTick() {
    if (elapsedNodes.length === 0) {
      stopTick();
      return;
    }
    if (tickTimer !== null) return;
    tickTimer = setInterval(function () {
      var now = Date.now();
      elapsedNodes.forEach(function (node) {
        node.el.textContent = formatDuration(now - node.startedMs) + " elapsed";
      });
    }, 1000);
  }

  /* ------------------------------ resume event ------------------------------ */

  function dispatchResume(sessionId, entry, taskId) {
    var detail = {
      sessionId: sessionId,
      entry: entry,
      cwd: "",
      taskId: taskId,
      agentEntry: entry,
    };
    try {
      document.dispatchEvent(new CustomEvent("dx-resume-session", { bubbles: true, detail: detail }));
    } catch (err) {
      try {
        var legacy = document.createEvent("CustomEvent");
        legacy.initCustomEvent("dx-resume-session", true, true, detail);
        document.dispatchEvent(legacy);
      } catch (ignored) { /* nowhere to dispatch to */ }
    }
  }

  /* ------------------------------ stop ------------------------------ */

  async function stopTask(root, taskId, button) {
    if (!button || button.disabled) return;
    button.disabled = true;
    button.textContent = "Stopping…";
    setText(q(root, ".ta-state"), "Stopping task…");
    try {
      await fetchJson("/v1/tasks/" + encodeURIComponent(taskId) + "/stop", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: "{}",
      });
    } catch (err) {
      /* err.message already carries the server plain-language text for
         409 busy / 403 policy errors (see friendlyError). */
      setText(q(root, ".ta-state"), "Could not stop task: " + errorMessage(err));
      button.disabled = false;
      button.textContent = "Stop";
      return;
    }
    loadTasks(root);
  }

  /* ------------------------------ render + load ------------------------------ */

  function buildRow(root, item) {
      var cls = statusClass(item.status);

      var li = document.createElement("li");
      li.className = "ta-item";

      var head = document.createElement("div");
      head.className = "ta-item-head";
      var statusWrap = document.createElement("span");
      statusWrap.className = "ta-status ta-status--" + cls;
      var dot = document.createElement("span");
      dot.className = "ta-dot ta-dot--" + cls;
      dot.setAttribute("aria-hidden", "true");
      var statusText = document.createElement("span");
      statusText.className = "ta-status-text";
      statusText.textContent = statusLabel(item.status);
      statusWrap.appendChild(dot);
      statusWrap.appendChild(statusText);
      head.appendChild(statusWrap);

      var timeEl = document.createElement("span");
      timeEl.className = "ta-time";
      timeEl.textContent = timeText(item);
      if (item.status === "running") {
        var startedMs = parseTime(item.startedAt);
        if (!isNaN(startedMs)) elapsedNodes.push({ el: timeEl, startedMs: startedMs });
      }
      head.appendChild(timeEl);
      li.appendChild(head);

      var fullTask = typeof item.task === "string" && item.task.length > 0 ? item.task : "(no task text)";
      var shownTask = truncateText(fullTask, 120);
      var taskEl = document.createElement("p");
      taskEl.className = "ta-task";
      taskEl.textContent = shownTask;
      if (shownTask !== fullTask) taskEl.title = fullTask;
      li.appendChild(taskEl);

      var meta = document.createElement("div");
      meta.className = "ta-meta";
      var agentEl = document.createElement("span");
      agentEl.className = "ta-agent";
      agentEl.textContent = agentBasename(item.agentEntry);
      meta.appendChild(agentEl);

      if (typeof item.mode === "string" && item.mode.length > 0) {
        var modeEl = document.createElement("span");
        modeEl.className = "ta-mode";
        modeEl.textContent = item.mode;
        meta.appendChild(modeEl);
      }

      if (typeof item.sessionId === "string" && item.sessionId.length > 0) {
        var entry = typeof item.agentEntry === "string" ? item.agentEntry : "";
        var taskId = typeof item.id === "string" ? item.id : "";
        var sessionId = item.sessionId;
        var link = document.createElement("a");
        link.className = "ta-session";
        link.href = "#";
        link.textContent = sessionShort(sessionId);
        link.title = sessionId;
        link.setAttribute("aria-label", "Resume session " + sessionId);
        link.setAttribute("data-session-id", sessionId);
        link.setAttribute("data-entry", entry);
        link.setAttribute("data-cwd", "");
        link.addEventListener("click", function (event) {
          event.preventDefault();
          dispatchResume(sessionId, entry, taskId);
        });
        meta.appendChild(link);
      }

      if (item.status === "running" && typeof item.id === "string" && item.id.length > 0) {
        var stopButton = document.createElement("button");
        stopButton.type = "button";
        stopButton.className = "ta-btn ta-stop";
        stopButton.textContent = "Stop";
        (function (taskId, btn) {
          btn.addEventListener("click", function () {
            stopTask(root, taskId, btn);
          });
        })(item.id, stopButton);
        meta.appendChild(stopButton);
      }

      li.appendChild(meta);
      return li;
  }

  function appendGroup(root, container, title, items) {
    if (items.length === 0) return;
    var group = document.createElement("div");
    group.className = "ta-group";
    var heading = document.createElement("h4");
    heading.className = "ta-group-title";
    heading.textContent = title;
    group.appendChild(heading);
    var list = document.createElement("ul");
    list.className = "ta-list agent-list";
    items.forEach(function (item) {
      list.appendChild(buildRow(root, item));
    });
    group.appendChild(list);
    container.appendChild(group);
  }

  function renderTasks(root, tasks) {
    var container = q(root, ".ta-groups");
    var chip = q(root, ".ta-running-chip");
    var state = q(root, ".ta-state");
    var empty = q(root, ".ta-empty");
    if (!container) return;
    container.textContent = "";
    elapsedNodes = [];
    var runningItems = [];
    var finishedItems = [];
    tasks.forEach(function (item) {
      if (!item || typeof item !== "object") return;
      if (item.status === "running") runningItems.push(item);
      else finishedItems.push(item);
    });
    var running = runningItems.length;
    var rendered = running + finishedItems.length;
    appendGroup(root, container, "Running", runningItems);
    appendGroup(root, container, "Finished", finishedItems);
    if (empty) empty.hidden = rendered !== 0;
    setText(state, "");
    if (chip) {
      chip.textContent = running === 1 ? "1 running" : running + " running";
      if (typeof chip.classList.toggle === "function") {
        chip.classList.toggle("ta-chip--active", running > 0);
      }
    }
    updateTick();
  }

  async function loadTasks(root) {
    var state = q(root, ".ta-state");
    var refresh = q(root, ".ta-refresh");
    var empty = q(root, ".ta-empty");
    if (refresh) refresh.disabled = true;
    if (empty) empty.hidden = true;
    setText(state, "Loading tasks…");
    stopTick();
    elapsedNodes = [];
    try {
      var payload = await fetchJson("/v1/tasks", { headers: { accept: "application/json" } });
      var tasks = null;
      if (Array.isArray(payload)) {
        tasks = payload;
      } else if (payload && typeof payload === "object" && Array.isArray(payload.tasks)) {
        tasks = payload.tasks;
      }
      if (!tasks) {
        setText(state, "The recent tasks list was not understood. Choose Refresh to retry.");
        return;
      }
      renderTasks(root, tasks);
    } catch (err) {
      var groups = q(root, ".ta-groups");
      if (groups) groups.textContent = "";
      if (empty) empty.hidden = true;
      var chip = q(root, ".ta-running-chip");
      if (chip) chip.textContent = "Running count unavailable";
      if (chip && typeof chip.classList.toggle === "function") chip.classList.toggle("ta-chip--active", false);
      setText(state, "Could not load recent tasks: " + errorMessage(err));
    } finally {
      if (refresh) refresh.disabled = false;
    }
  }

  /* ------------------------------ init ------------------------------ */

  function init() {
    var root = rootEl();
    if (!root) return false;
    if (root.getAttribute("data-ta-init") === "1") return true;
    root.setAttribute("data-ta-init", "1");
    var refresh = q(root, ".ta-refresh");
    if (refresh) {
      refresh.addEventListener("click", function () {
        loadTasks(root);
      });
    }
    loadTasks(root);
    return true;
  }

  if (!init() && document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () {
      init();
    }, { once: true });
  }
})();`;

export const FRAGMENT: UiFragment = {
  id: "tasks-activity",
  html: HTML,
  css: CSS,
  js: JS,
};
