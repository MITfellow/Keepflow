/**
 * Desktop shell assets served by Local Core (ADR-0017): `GET /`,
 * `GET /app.js`, `GET /app.css` are string constants from this module —
 * no asset files, no bundler, no inline script (CSP `script-src 'self'`
 * points at /app.js only).
 *
 * The shell is a tabbed Codex-like surface over the loopback APIs:
 * Chat (long-lived harness-server sessions with inline approval cards),
 * Threads (read-only CLI session transcripts, resumable into chat),
 * Agents (cloud catalog + local projects), Tasks (one-shot headless
 * runs), and Settings (connection/policy/device status and pairing
 * instructions). Copy is plain language; loading, error, and empty
 * states are explicit. Every remote or on-disk string is rendered with
 * textContent (never innerHTML), so untrusted names, transcript bodies,
 * and harness events cannot inject markup. All local fetch calls carry
 * the `x-agentstore-core: 1` header the daemon requires on mutations
 * (harmless on GETs) plus the per-install `x-agentstore-core-token`
 * when one is known. The token is acquired at load from the desktop
 * bridge (`window.agentstoreDesktop.getCoreToken()`), else
 * sessionStorage, else a prompt panel; it is stored in sessionStorage
 * only and is never embedded in this served JS. Event streams use
 * fetch + ReadableStream (not EventSource) so the token header can be
 * sent. The page also listens for desktop menu actions
 * forwarded by the Electron preload as
 * `window.postMessage({type:"agentstore-desktop", action})` messages
 * (`new-chat`, `focus-composer`, `reload`).
 */

import { FRAGMENT as sidebarFragment } from "./ui-fragments/sidebar-threads.js";
import { FRAGMENT as headerPickersFragment } from "./ui-fragments/header-pickers.js";
import { FRAGMENT as threadsSearchFragment } from "./ui-fragments/threads-search.js";
import { FRAGMENT as transcriptFragment } from "./ui-fragments/transcript.js";
import { FRAGMENT as diffsFragment } from "./ui-fragments/diffs.js";
import { FRAGMENT as keyboardFragment } from "./ui-fragments/keyboard.js";
import { FRAGMENT as emptyStatesFragment } from "./ui-fragments/empty-states.js";
import { FRAGMENT as composerFragment } from "./ui-fragments/composer.js";
import { FRAGMENT as approvalsFragment } from "./ui-fragments/approvals.js";
import { FRAGMENT as settingsFragment } from "./ui-fragments/settings.js";
import { FRAGMENT as agentsViewFragment } from "./ui-fragments/agents-view.js";
import { FRAGMENT as tasksActivityFragment } from "./ui-fragments/tasks-activity.js";
import { FRAGMENT as homeHeroFragment } from "./ui-fragments/home-hero.js";
import { FRAGMENT as homeSuggestionsFragment } from "./ui-fragments/home-suggestions.js";
import { FRAGMENT as homeSidebarNavFragment } from "./ui-fragments/home-sidebar-nav.js";
import { FRAGMENT as homeThreadHeaderFragment } from "./ui-fragments/home-thread-header.js";
import { FRAGMENT as homeComposerShellFragment } from "./ui-fragments/home-composer-shell.js";
import { FRAGMENT as homeTokenPanelFragment } from "./ui-fragments/home-token-panel.js";
import { FRAGMENT as homeApprovalsHostFragment } from "./ui-fragments/home-approvals-host.js";
import { FRAGMENT as homeTranscriptColumnFragment } from "./ui-fragments/home-transcript-column.js";
import { FRAGMENT as homeFocusVisibleFragment } from "./ui-fragments/home-focus-visible.js";
import { FRAGMENT as homeReducedMotionFragment } from "./ui-fragments/home-reduced-motion.js";
import { FRAGMENT as homeResponsiveFragment } from "./ui-fragments/home-responsive.js";
import { FRAGMENT as homeWiringFragment } from "./ui-fragments/home-wiring.js";
import { FRAGMENT as homeDarkPaletteFragment } from "./ui-fragments/home-dark-palette.js";
import { FRAGMENT as homeLightPaletteFragment } from "./ui-fragments/home-light-palette.js";

export const SHELL_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AgentStore Local Core</title>
<link rel="stylesheet" href="/app.css">
</head>
<body>
<a class="skip-link" href="#main">Skip to main content</a>
<div class="app-frame">
  <div class="sidebar-col">
    <h1 class="visually-hidden">AgentStore Desktop</h1>
    <nav class="tab-bar" role="tablist" aria-label="Primary sections">
      <button type="button" role="tab" id="chat-new" class="tab-button" data-tab="chat" aria-selected="true" aria-controls="tab-chat"><svg class="tab-icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true" focusable="false"><path d="M11.5 2.5l2 2-6.5 6.5H5V9l6.5-6.5z"/><path d="M3.5 13.5h9"/></svg>New chat</button>
      <button type="button" role="tab" id="nav-search" class="tab-button" data-tab="threads" aria-selected="false" aria-controls="tab-threads"><svg class="tab-icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true" focusable="false"><circle cx="7" cy="7" r="4.5"/><path d="M10.4 10.4L14 14"/></svg>Search</button>
      <button type="button" role="tab" class="tab-button" data-tab="agents" aria-selected="false" aria-controls="tab-agents"><svg class="tab-icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true" focusable="false"><rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="9" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="2.5" y="9" width="4.5" height="4.5" rx="1"/><rect x="9" y="9" width="4.5" height="4.5" rx="1"/></svg>Plugins</button>
      <button type="button" role="tab" class="tab-button" data-tab="tasks" aria-selected="false" aria-controls="tab-tasks"><svg class="tab-icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true" focusable="false"><circle cx="8" cy="8" r="5.5"/><path d="M8 4.8V8l2.4 1.6"/></svg>Automations</button>
    </nav>
    ${sidebarFragment.html}
    <div class="sidebar-bottom-nav" role="tablist" aria-label="Preferences">
      <button type="button" role="tab" class="tab-button" data-tab="settings" aria-selected="false" aria-controls="tab-settings"><svg class="tab-icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true" focusable="false"><circle cx="8" cy="8" r="2.2"/><path d="M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1"/></svg>Settings</button>
    </div>
  </div>
  <main class="shell" id="main" tabindex="-1">

  <section class="panel" id="core-token-panel" aria-labelledby="core-token-heading" hidden>
    <h2 id="core-token-heading">Local Core token</h2>
    <p>Local Core token — find it with <code>agentstore local token</code> or in the Desktop app. It never leaves this machine.</p>
    <form id="core-token-form">
      <div class="field">
        <label for="core-token-input">Local Core token</label>
        <input id="core-token-input" type="password" autocomplete="off" maxlength="256">
      </div>
      <p><button type="submit" id="core-token-save" class="button button--primary">Save</button></p>
    </form>
    <p id="core-token-state" role="status" aria-live="polite"></p>
  </section>

  <section class="tab-panel" id="tab-chat" aria-labelledby="chat-heading">
    <h2 id="chat-heading" class="visually-hidden">Chat</h2>
    <div class="chat-layout">
      <div class="chat-pane">
        <div class="thread-header">
          ${headerPickersFragment.html}
          <button type="button" id="chat-stop" class="button thread-action-btn">Stop</button>
          <button type="button" id="chat-undo" class="button thread-action-btn">Undo</button>
          <button type="button" id="chat-close" class="button thread-action-btn">Close chat</button>
          <button type="button" id="chat-changes-toggle" class="button thread-changes-btn" aria-controls="chat-changes-panel" aria-expanded="false"><svg class="thread-action-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true" focusable="false"><circle cx="4" cy="3.6" r="1.5"/><circle cx="4" cy="12.4" r="1.5"/><circle cx="12" cy="6" r="1.5"/><path d="M4 5.1v5.8M12 7.5c0 3-5 1.4-7.1 3.4"/></svg>Changes</button>
        </div>
        <div class="chat-main">
        <p id="chat-status-line" class="thread-status" role="status" aria-live="polite"></p>
        ${homeHeroFragment.html}
        <div class="dx-transcript-wrap">
          <div id="chat-transcript" class="chat-transcript dx-transcript" role="log" aria-label="Chat transcript" tabindex="0"><p id="chat-transcript-empty" class="dx-transcript-empty">No messages yet.</p></div>
          <button type="button" id="chat-transcript-latest" class="dx-latest-pill" hidden>↓ Latest</button>
        </div>
        ${approvalsFragment.html}
        <form id="chat-form" class="dx-composer">
          <div class="field">
            <label for="chat-input" class="visually-hidden">Message</label>
            <textarea id="chat-input" name="message" rows="1" maxlength="10000" placeholder="Ask AgentStore anything. @ to use agents or files"></textarea>
          </div>
          ${composerFragment.html}
          <input type="file" id="chat-attach" multiple hidden>
          <p id="chat-attach-note" class="fine-print" role="status" aria-live="polite"></p>
          <div class="dx-composer-bottom-row">
            <button type="button" id="chat-attach-button" class="button dx-attach" aria-label="Attach files" title="Attach files">+</button>
            <div class="chat-controls">
              <div class="field dx-pill">
                <svg class="dx-pill-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true" focusable="false"><path d="M8 1.8l5 2v3.6c0 3-2.1 5.4-5 6.8-2.9-1.4-5-3.8-5-6.8V3.8l5-2z"/></svg>
                <label for="chat-mode" class="visually-hidden">Mode</label>
                <select id="chat-mode">
                  <option value="ask" selected>Default permissions</option>
                  <option value="plan">Plan first</option>
                  <option value="edit">Edit files automatically</option>
                  <option value="auto">Work on its own</option>
                  <option value="restricted">Restricted</option>
                </select>
              </div>
              <div class="field dx-pill">
                <svg class="dx-pill-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true" focusable="false"><path d="M8 1.6l1.4 4.1 4.1 1.4-4.1 1.4L8 12.6 6.6 8.5 2.5 7.1l4.1-1.4L8 1.6z"/></svg>
                <label for="chat-agent-select" class="visually-hidden">Agent</label>
                <select id="chat-agent-select"><option value="" selected>Default agent</option></select>
              </div>
            </div>
            <p class="chat-actions">
              <button type="button" id="chat-queue" class="button" hidden>Queue</button>
              <button type="button" id="chat-steer" class="button" hidden>Steer (stop + send)</button>
              <button type="submit" id="chat-send" class="button button--primary" aria-label="Send message" title="Send">↑</button>
            </p>
          </div>
          <p id="chat-form-state" role="status" aria-live="polite"></p>
        </form>
        <div class="dx-composer-strip" id="dx-composer-strip" hidden>
          <span class="dx-strip-pill"><svg class="dx-strip-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true" focusable="false"><path d="M1.8 4.2h4l1.4 1.4h7v6.2H1.8z"/></svg><span id="dx-strip-project"></span></span>
          <span class="dx-strip-pill"><svg class="dx-strip-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true" focusable="false"><rect x="3" y="3.5" width="10" height="7" rx="1"/><path d="M1.5 13h13"/></svg><span>Work locally</span></span>
        </div>
        ${homeSuggestionsFragment.html}
        </div>
      </div>
      <aside id="chat-changes-panel" class="chat-changes-panel" hidden aria-label="Changes">${diffsFragment.html}</aside>
    </div>
  </section>

  <section class="tab-panel" id="tab-threads" aria-labelledby="sessions-heading" hidden>
    <div class="panel">
      <h2 id="sessions-heading">Threads on this device</h2>
      <p id="sessions-state" role="status" aria-live="polite">Loading threads…</p>
      ${threadsSearchFragment.html}
      <ul id="sessions-list" class="agent-list"></ul>
      <div id="session-transcript" hidden>
        <h3 id="session-transcript-title" class="transcript-title">Transcript</h3>
        <p id="session-transcript-note" role="status" aria-live="polite" hidden>Part of this transcript was shortened to keep this page responsive.</p>
        <p id="session-transcript-state" role="status" aria-live="polite"></p>
        <div id="session-messages"></div>
      </div>
    </div>
  </section>

  <section class="tab-panel" id="tab-agents" aria-labelledby="agents-heading" hidden>
    <h2 id="agents-heading">Agents</h2>
    <p id="agents-note" class="fine-print" role="status" aria-live="polite"></p>
    <div id="paired-content" hidden>
      ${agentsViewFragment.html}
    </div>
    <section class="panel" aria-labelledby="agent-defaults-heading">
      <h3 id="agent-defaults-heading">Default agent entry</h3>
      <p class="fine-print">Optional path to an agent project entry. Leave blank to use the selected agent.</p>
      <div class="field">
        <label for="chat-agent-entry">Agent entry override</label>
        <input id="chat-agent-entry" type="text" maxlength="500" placeholder="agents/my-agent.ts (blank = selected agent)">
      </div>
    </section>
  </section>

  <section class="tab-panel" id="tab-tasks" aria-labelledby="new-task-heading" hidden>
    <section class="panel" aria-labelledby="new-task-heading">
      <h2 id="new-task-heading">New task</h2>
      <p class="fine-print">Runs on this device through the agentstore harness. Approvals are denied in headless runs unless they are low-risk in Auto mode. Files changed are journaled — undo in the CLI with /undo.</p>
      <form id="task-form">
        <div class="field">
          <label for="task-input">Task</label>
          <textarea id="task-input" name="task" rows="4" maxlength="10000" required></textarea>
        </div>
        <div class="field">
          <label for="task-agent">Agent entry (optional)</label>
          <input id="task-agent" name="agentEntry" type="text" maxlength="500" placeholder="Agent entry path (blank = default flagship)">
        </div>
        <div class="field">
          <label for="task-mode">Mode</label>
          <select id="task-mode" name="mode">
            <option value="ask" selected>Ask before acting</option>
            <option value="plan">Plan first</option>
            <option value="edit">Edit files automatically</option>
            <option value="auto">Work on its own</option>
            <option value="restricted">Restricted</option>
          </select>
        </div>
        <p><button type="submit" id="task-start" class="button">Start task</button></p>
      </form>
      <p id="task-form-state" role="status" aria-live="polite"></p>
      <div id="task-view" hidden>
        <h3 class="transcript-title">Task output</h3>
        <p id="task-status-line" role="status" aria-live="polite">Running…</p>
        <p><button type="button" id="task-stop" class="button">Stop task</button></p>
        <p id="task-output-note" class="fine-print" role="status" aria-live="polite" hidden>Earlier output was dropped because this task produced a lot of lines. The full record is in the CLI session store.</p>
        <div id="task-output"></div>
      </div>
      ${tasksActivityFragment.html}
    </section>
  </section>

  <section class="tab-panel" id="tab-settings" aria-labelledby="status-heading" hidden>
    ${settingsFragment.html}
    <p class="fine-print">Local Core companion — cloud agents run in the cloud sandbox; chats and tasks run on this device through the agentstore harness.</p>
    <section class="panel" aria-labelledby="status-heading">
      <h2 id="status-heading">Connection status</h2>
      <p id="status-summary" role="status" aria-live="polite">Loading status…</p>
      <dl class="facts">
        <div><dt>Pairing</dt><dd id="status-paired">Unknown yet</dd></div>
        <div><dt>Cloud reachable</dt><dd id="status-cloud">Unknown yet</dd></div>
        <div><dt>Cloud address</dt><dd id="status-cloud-url">Not reported yet</dd></div>
        <div><dt>Policy</dt><dd id="status-policy-state">Not reported yet</dd></div>
        <div><dt>Device</dt><dd id="status-device-state">Not reported yet</dd></div>
        <div><dt>Local agent projects</dt><dd id="status-local-count">Not reported yet</dd></div>
        <div><dt>Sessions on this device</dt><dd id="status-sessions-count">Not reported yet</dd></div>
        <div><dt>Core version</dt><dd id="status-core-version">Not reported yet</dd></div>
      </dl>
      <p><button type="button" id="retry-button" class="button">Check again</button></p>
    </section>

    <section class="panel" id="not-paired" aria-labelledby="not-paired-heading" hidden>
      <h2 id="not-paired-heading">Not paired</h2>
      <p>This Local Core does not hold a portal token yet, so it cannot read your catalog. Pair it from a terminal — the token is read from an environment variable and is never shown on this page:</p>
      <p><code>agentstore local pair --token-env AGENTSTORE_TOKEN</code></p>
      <p>Then choose “Check again” above.</p>
    </section>

    <section class="panel" aria-labelledby="cli-heading">
      <h2 id="cli-heading">Command line</h2>
      <p>CLI: run agentstore in a terminal for the REPL.</p>
      <p class="fine-print">Chats, tasks, and threads on this device all go through the same agentstore CLI harness and its session store.</p>
    </section>
    <p class="fine-print">Your paired token stays on this machine. This page never displays it, and the Local Core never logs it. Removing the token is a pairing change in the terminal. Tasks started in the New task section run locally through the agentstore CLI harness on this device; see that section for approval and journal notes.</p>
  </section>
  </main>
</div>
${keyboardFragment.html}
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
  --danger-ink: #b3261e;
  --measure: 72rem;
  --sidebar: #f5f5f7;
  --sidebar-active: #e9e9ee;
  --accent-soft: #e8f1fb;
}

:root[data-theme="dark"] {
  --ink: #f5f5f7;
  --paper: #1d1d1f;
  --inset: #2c2c2e;
  --muted: #aeaeb2;
  --border: #6e6e73;
  --border-strong: #98989f;
  --accent: #6cb2f5;
  --accent-hover: #8fc3f8;
  --danger-ink: #ff8a80;
  --sidebar: #171719;
  --sidebar-active: #2c2c2e;
  --accent-soft: #14324f;
}

:root[data-theme="dark"] .button:disabled { color: var(--muted); }
:root[data-theme="dark"] .button--primary:hover { background: #d9d9e0; }

.visually-hidden { position: absolute !important; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }

* { box-sizing: border-box; }

body {
  margin: 0;
  background: var(--inset);
  color: var(--ink);
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, Helvetica, Arial, sans-serif;
  font-size: 16px;
  line-height: 1.55;
}

body.win-controls-visible .sidebar-col { padding-top: 44px; }
body.win-controls-visible .thread-header { padding-right: 148px; }

.thread-header {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  min-height: 40px;
  -webkit-app-region: drag;
}

.thread-header button, .thread-header select, .thread-header input, .thread-header a { -webkit-app-region: no-drag; }

.thread-changes-btn { display: inline-flex; align-items: center; gap: 6px; min-height: 32px; padding: 0 0.875rem; border-radius: 999px; font-size: 0.8125rem; flex: none; }
.thread-changes-btn .thread-action-icon { flex: 0 0 auto; }

.thread-action-btn { min-height: 32px; padding: 0 0.875rem; border-radius: 999px; font-size: 0.8125rem; flex: none; }

.thread-status { color: var(--muted); font-size: 0.8125rem; margin: 0.25rem 0 0.5rem; min-height: 1.25rem; }

.app-frame { display: grid; grid-template-columns: 280px minmax(0, 1fr); align-items: start; background: var(--paper); min-height: 100vh; }

.sidebar-col {
  display: flex;
  flex-direction: column;
  position: sticky;
  top: 0;
  height: 100vh;
  min-width: 0;
  background: var(--sidebar);
  border-right: 0;
}

.sidebar-col .chat-sidebar { flex: 1 1 auto; overflow-y: auto; border: 0; border-radius: 0; }

.sidebar-col .tab-bar { flex-direction: column; flex-wrap: nowrap; align-items: stretch; border: 0; padding: 0.5rem; }

.sidebar-col .tab-button { text-align: left; min-height: 36px; font-size: 0.8125rem; padding: 0.375rem 0.75rem; border-radius: 8px; }
.sidebar-col .tab-button[aria-selected="true"] { border-color: transparent; background: var(--sidebar-active); font-weight: 600; }

.tab-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  padding: 0.5rem 1rem;
  background: var(--paper);
  border-bottom: 1px solid var(--border);
}

.tab-button {
  min-height: 44px;
  padding: 0.5rem 1rem;
  border: 1px solid transparent;
  border-radius: 10px;
  background: none;
  color: var(--ink);
  font: inherit;
  cursor: pointer;
}

.tab-button:hover { background: var(--inset); }
.tab-button[aria-selected="true"] { border-color: var(--ink); background: var(--inset); font-weight: 600; }

.tab-panel { margin-bottom: 1rem; max-width: 1024px; margin-left: auto; margin-right: auto; }

.shell { min-width: 0; padding: 0.75rem 1.5rem 2rem; }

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
.resume-button { margin-top: 0.375rem; }
.transcript-title { font-size: 1rem; margin: 1rem 0 0.5rem; }
.session-message { padding: 0.625rem 0; border-top: 1px solid var(--border); }
.session-role { font-weight: 600; display: block; }
.session-body { margin: 0.25rem 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.session-truncated { color: var(--muted); font-size: 0.875rem; }

.field { margin-bottom: 1rem; }
.field label { display: block; font-weight: 600; margin-bottom: 0.375rem; }
.field textarea,
.field input,
.field select {
  width: 100%;
  min-height: 44px;
  padding: 0.5rem 0.625rem;
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  background: var(--paper);
  color: var(--ink);
  font: inherit;
}
.field textarea { min-height: 6.5rem; resize: vertical; }

.task-line {
  margin: 0;
  padding: 0.375rem 0;
  border-top: 1px solid var(--border);
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.875rem;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.task-line:first-child { border-top: 0; }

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
.button--primary { background: var(--ink); color: var(--paper); }
.button--primary:hover { background: #3a3a3c; }
.button:disabled { opacity: 1; color: #6e6e73; cursor: not-allowed; }

.chat-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 1rem;
  align-items: start;
}

.chat-sidebar {
  min-width: 0;
  background: var(--paper);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 1rem;
}

.chat-pane {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-block-size: calc(100vh - 3rem);
}

.chat-main {
  min-width: 0;
  max-width: 736px;
  width: 100%;
  margin: 0 auto;
  padding: 0;
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-block-size: 0;
}

.chat-main:has(#chat-transcript-empty) .dx-transcript-wrap { flex: 1 1 auto; display: flex; }
.chat-main:has(#chat-transcript-empty) #chat-transcript { flex: 1; max-height: none; align-items: center; justify-content: center; }
.home-suggestions { display: none; flex-direction: column; margin-top: 0.75rem; }
.chat-main:has(#chat-transcript-empty) .home-suggestions { display: flex; }
.home-suggestion { text-align: left; background: none; border: 0; border-top: 1px solid var(--border); color: var(--muted); font: inherit; font-size: 0.8125rem; padding: 0.625rem 0.25rem; min-height: 36px; cursor: pointer; }
.home-suggestion:hover { color: var(--ink); background: var(--inset); }

.chat-transcript {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  min-height: 8rem;
  max-height: 36rem;
  overflow-y: auto;
  margin-bottom: 1rem;
}

.chat-message {
  max-width: 88%;
  margin: 0;
  padding: 0.625rem 0.875rem;
  border: 1px solid var(--border);
  border-radius: 12px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.chat-message--user { align-self: flex-end; background: var(--inset); }
.chat-message--assistant { align-self: flex-start; background: var(--paper); }
.chat-message--system { align-self: stretch; max-width: none; border: 0; background: none; color: var(--muted); padding: 0.25rem 0; text-align: center; }
.chat-message--error { align-self: stretch; max-width: none; color: var(--danger-ink); border-color: var(--danger-ink); background: var(--paper); }

.chat-details {
  align-self: stretch;
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 0.5rem 0.875rem;
}

.chat-details summary {
  display: flex;
  align-items: center;
  min-height: 44px;
  cursor: pointer;
  font-weight: 600;
}

.approval-card {
  align-self: stretch;
  border: 1px solid var(--border-strong);
  border-radius: 12px;
  padding: 1rem;
  background: var(--inset);
}

.approval-detail {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.875rem;
  background: var(--paper);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 0.625rem;
}

.approval-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }

.chat-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }

.chat-controls { display: grid; grid-template-columns: 1fr; gap: 0 1rem; }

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

@media (max-width: 860px) {
  .app-frame { grid-template-columns: minmax(0, 1fr); }
  .sidebar-col { position: static; height: auto; border-right: 0; border-bottom: 1px solid var(--border); }
  .sidebar-col .chat-sidebar { overflow-y: visible; }
  .sidebar-col .tab-bar { flex-direction: row; flex-wrap: wrap; }
  .chat-layout { grid-template-columns: minmax(0, 1fr); }
}

@media (min-width: 768px) {
  .shell { padding-top: 1rem; }
  h1 { font-size: 2.5rem; }
  .chat-controls { grid-template-columns: 1fr 1fr 1fr; }
}

.skip-link { position: absolute; left: -9999px; top: 0; background: var(--paper); color: var(--ink); padding: 0.75rem 1rem; z-index: 60; border-radius: 0 0 8px 0; }
.skip-link:focus { left: 0; }
.chat-changes-panel { min-width: 0; border-left: 1px solid var(--border); padding-left: 1rem; }
@media (min-width: 1100px) { .chat-layout:has(> #chat-changes-panel:not([hidden])) { grid-template-columns: minmax(0, 1fr) 320px; } }
${sidebarFragment.css}
${headerPickersFragment.css}
${threadsSearchFragment.css}
${transcriptFragment.css}
${diffsFragment.css}
${keyboardFragment.css}
${emptyStatesFragment.css}
${composerFragment.css}
${approvalsFragment.css}
${settingsFragment.css}
${agentsViewFragment.css}
${tasksActivityFragment.css}
.dx-approvals:has(> .dx-approvals-empty) { display: none; }
${homeHeroFragment.css}
${homeSuggestionsFragment.css}
${homeSidebarNavFragment.css}
${homeThreadHeaderFragment.css}
${homeComposerShellFragment.css}
${homeTokenPanelFragment.css}
${homeApprovalsHostFragment.css}
${homeTranscriptColumnFragment.css}
${homeFocusVisibleFragment.css}
${homeReducedMotionFragment.css}
${homeResponsiveFragment.css}
${homeDarkPaletteFragment.css}
${homeLightPaletteFragment.css}

@media (prefers-reduced-motion: reduce) {
  * { scroll-behavior: auto !important; }
}
`;

/**
 * Vanilla browser JS. Kept free of template literals and backslash
 * escapes on purpose: this source is itself a template string constant
 * in ui.ts (newlines are built with String.fromCharCode(10)). All
 * remote or on-disk strings are inserted with textContent only.
 */
export const APP_JS = `"use strict";

var HEADERS = { "x-agentstore-core": "1", accept: "application/json" };
var NL = String.fromCharCode(10);
var TAB_CHAR = String.fromCharCode(9);

function byId(id) {
  return document.getElementById(id);
}

function setText(id, text) {
  var el = byId(id);
  if (el) el.textContent = text;
}

/* ------------------------- core token acquisition ------------------------- */

var CORE_TOKEN_STORAGE_KEY = "agentstore-core-token";
var coreToken = "";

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

function hideCoreTokenPrompt() {
  var panel = byId("core-token-panel");
  if (panel) panel.hidden = true;
  setText("core-token-state", "");
}

function showCoreTokenPrompt() {
  var panel = byId("core-token-panel");
  if (panel) panel.hidden = false;
  var input = byId("core-token-input");
  if (input && typeof input.focus === "function") input.focus();
}

function bridgeCoreToken() {
  try {
    var bridge = window.agentstoreDesktop;
    if (bridge && typeof bridge.getCoreToken === "function") {
      var value = bridge.getCoreToken();
      if (typeof value === "string" && value.length > 0) return value;
      if (value && typeof value.then === "function") {
        value.then(function (resolved) {
          if (typeof resolved === "string" && resolved.length > 0) {
            coreToken = resolved;
            storeCoreTokenInSession(resolved);
            hideCoreTokenPrompt();
            loadStatus();
          }
        });
      }
    }
  } catch (err) { /* bridge unavailable; fall back below */ }
  return "";
}

function initCoreToken() {
  var bridged = bridgeCoreToken();
  if (bridged.length > 0) {
    coreToken = bridged;
    storeCoreTokenInSession(bridged);
    return;
  }
  coreToken = sessionCoreToken();
  if (!coreToken) showCoreTokenPrompt();
}

function withCoreToken(headers) {
  var out = {};
  var source = headers || HEADERS;
  Object.keys(source).forEach(function (key) { out[key] = source[key]; });
  if (coreToken) out["x-agentstore-core-token"] = coreToken;
  return out;
}

function noteTokenError(payload, status) {
  var code = payload && typeof payload === "object" ? payload.code : null;
  if (code === "core_token_required" || code === "core_token_invalid" || status === 401) {
    showCoreTokenPrompt();
    return true;
  }
  return false;
}

function friendlyErrorMessage(payload) {
  if (payload && typeof payload === "object") {
    if (typeof payload.message === "string") return payload.message;
    if (payload.error && typeof payload.error.message === "string") return payload.error.message;
    if (typeof payload.code === "string" && payload.code === "cloud_unreachable") {
      return "The cloud API could not be reached. Check that it is running, then try again.";
    }
    if (typeof payload.code === "string" && payload.code === "core_token_required") {
      return "Enter the Local Core token to continue.";
    }
    if (typeof payload.code === "string" && payload.code === "core_token_invalid") {
      return "That Local Core token was not accepted. Enter the Local Core token again.";
    }
    if (typeof payload.code === "string" && payload.code === "not_paired") {
      return "Not paired yet. Run the pairing command shown in Settings, then try again.";
    }
  }
  return null;
}

async function fetchJson(path) {
  var response = await fetch(path, { headers: withCoreToken(HEADERS) });
  var text = await response.text();
  var payload = null;
  if (text.length > 0) {
    try { payload = JSON.parse(text); } catch (err) { payload = null; }
  }
  if (!response.ok) {
    noteTokenError(payload, response.status);
    var message = friendlyErrorMessage(payload) || "Request failed (" + response.status + ").";
    var error = new Error(message);
    error.status = response.status;
    throw error;
  }
  return payload;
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
  /* Catalog rendering is owned by the agents-view fragment (Agents tab). */
}

function populateChatAgentSelect(projects) {
  var select = byId("chat-agent-select");
  if (!select) return;
  var current = select.value;
  select.textContent = "";
  var blank = document.createElement("option");
  blank.value = "";
  blank.textContent = "Default agent (flagship)";
  select.appendChild(blank);
  projects.forEach(function (item) {
    if (item && typeof item.path === "string" && item.path.length > 0) {
      var option = document.createElement("option");
      option.value = item.path;
      option.textContent = typeof item.name === "string" && item.name.length > 0 ? item.name : item.path;
      select.appendChild(option);
    }
  });
  var found = false;
  for (var i = 0; i < select.options.length; i += 1) {
    if (select.options[i].value === current) { found = true; break; }
  }
  select.value = found ? current : "";
}

async function loadLocalAgents() {
  try {
    var payload = await fetchJson("/v1/local-agents");
    if (!Array.isArray(payload)) return;
    populateChatAgentSelect(payload);
    var mentions = [];
    payload.forEach(function (item) {
      if (item && typeof item.path === "string" && item.path.length > 0) {
        var label = typeof item.name === "string" && item.name.length > 0 ? item.name : item.path;
        mentions.push({ label: label, kind: "agent", insert: "@" + label + " " });
      }
    });
    window.dxMentionItems = mentions;
    if (window.dxComposer && typeof window.dxComposer.setMentionItems === "function") {
      window.dxComposer.setMentionItems(mentions);
    }
  } catch (err) {
    /* Chat agent select keeps its default option; the Agents tab fragment shows details. */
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

function isResumableSession(item) {
  return Boolean(
    item &&
    typeof item.agentEntry === "string" && item.agentEntry.length > 0 &&
    typeof item.projectPath === "string" && item.projectPath.length > 0
  );
}

function appendResumeButton(parent, item) {
  if (!isResumableSession(item)) return;
  var button = document.createElement("button");
  button.type = "button";
  button.className = "button resume-button";
  button.textContent = "Resume in chat";
  button.setAttribute("aria-label", "Resume in chat: " + sessionTitle(item));
  button.addEventListener("click", function () {
    resumeSessionInChat(item);
  });
  parent.appendChild(button);
}

function sessionMetaText(item) {
  var count = item && typeof item.messageCount === "number" ? item.messageCount : 0;
  var parts = [
    projectBasename(item && item.projectPath),
    sessionDate(item && item.updatedAt),
    count === 1 ? "1 message" : count + " messages",
  ];
  if (item && item.status === "archived") parts.push("[archived]");
  return parts.join(" · ");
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
  setText("sidebar-sessions-state", "Loading threads…");
  renderList("sessions-list", [], function () {});
  renderList("sidebar-sessions-list", [], function () {});
  try {
    var payload = await fetchJson("/v1/sessions");
    if (!payload || typeof payload !== "object" || !Array.isArray(payload.sessions)) {
      setText("sessions-state", "The saved threads list was not understood. Choose “Check again” to retry.");
      setText("sidebar-sessions-state", "Could not load projects.");
      return;
    }
    if (payload.sessions.length === 0) {
      setText("sessions-state", "No saved sessions yet. Run \`agentstore\` in a project folder and your threads will appear here.");
      setText("sidebar-sessions-state", "No projects");
      return;
    }
    setText(
      "sessions-state",
      payload.sessions.length === 1 ? "1 thread saved on this device:" : payload.sessions.length + " threads saved on this device:"
    );
    setText("sidebar-sessions-state", "");
    window.dxThreadsCache = payload.sessions.map(function (item) {
      return {
        id: item && typeof item.id === "string" ? item.id : "",
        title: sessionTitle(item),
        projectPath: item && typeof item.projectPath === "string" ? item.projectPath : "",
        agentEntry: item && typeof item.agentEntry === "string" ? item.agentEntry : "",
        status: item && typeof item.status === "string" ? item.status : "",
      };
    });
    latestResumableSession = null;
    for (var sIdx = 0; sIdx < payload.sessions.length; sIdx += 1) {
      if (isResumableSession(payload.sessions[sIdx])) { latestResumableSession = payload.sessions[sIdx]; break; }
    }
    renderList("sessions-list", payload.sessions, function (li, item) {
      var button = document.createElement("button");
      button.type = "button";
      button.className = "session-open";
      button.textContent = sessionTitle(item);
      var meta = document.createElement("span");
      meta.className = "agent-path";
      meta.textContent = sessionMetaText(item);
      button.appendChild(meta);
      button.addEventListener("click", function () {
        loadSessionTranscript(item);
      });
      li.appendChild(button);
      appendResumeButton(li, item);
    });
    var sidebarList = byId("sidebar-sessions-list");
    if (sidebarList) {
      sidebarList.textContent = "";
      var groups = [];
      var groupByName = {};
      payload.sessions.forEach(function (item) {
        var groupName = projectBasename(item && item.projectPath);
        if (!groupByName[groupName]) {
          groupByName[groupName] = { name: groupName, items: [] };
          groups.push(groupByName[groupName]);
        }
        groupByName[groupName].items.push(item);
      });
      groups.forEach(function (group, gi) {
        var groupLi = document.createElement("li");
        groupLi.className = "dx-side-group";
        groupLi.setAttribute("data-project", group.name);
        var heading = document.createElement("h4");
        heading.className = "dx-side-group-label";
        var toggle = document.createElement("button");
        toggle.type = "button";
        toggle.className = "dx-side-group-toggle";
        var groupListId = "dx-side-group-list-" + gi;
        toggle.setAttribute("aria-expanded", "false");
        toggle.setAttribute("aria-controls", groupListId);
        toggle.setAttribute("aria-label", group.name + " project");
        var folder = document.createElement("span");
        folder.className = "dx-side-folder";
        folder.setAttribute("aria-hidden", "true");
        var groupName = document.createElement("span");
        groupName.className = "dx-side-group-name";
        groupName.textContent = group.name;
        toggle.appendChild(folder);
        toggle.appendChild(groupName);
        heading.appendChild(toggle);
        groupLi.appendChild(heading);
        var groupUl = document.createElement("ul");
        groupUl.className = "agent-list dx-side-group-list";
        groupUl.id = groupListId;
        groupUl.hidden = true;
        group.items.forEach(function (item) {
          var row = document.createElement("li");
          row.className = "dx-side-row";
          if (item && typeof item.id === "string" && item.id.length > 0) {
            row.setAttribute("data-session-id", item.id);
          }
          var openBtn = document.createElement("button");
          openBtn.type = "button";
          openBtn.className = "dx-side-open session-open";
          var titleEl = document.createElement("span");
          titleEl.className = "dx-side-row-title";
          titleEl.textContent = sessionTitle(item);
          openBtn.appendChild(titleEl);
          openBtn.addEventListener("click", function () {
            switchTab("threads");
            loadSessionTranscript(item);
          });
          row.appendChild(openBtn);
          groupUl.appendChild(row);
        });
        groupLi.appendChild(groupUl);
        sidebarList.appendChild(groupLi);
      });
    }
  } catch (err) {
    setText("sessions-state", "Could not load threads on this device: " + err.message);
    setText("sidebar-sessions-state", "Could not load projects.");
  }
}

async function postJson(path, payload) {
  var response = await fetch(path, {
    method: "POST",
    headers: withCoreToken({ "x-agentstore-core": "1", "content-type": "application/json", accept: "application/json" }),
    body: JSON.stringify(payload || {}),
  });
  var text = await response.text();
  var parsed = null;
  if (text.length > 0) {
    try { parsed = JSON.parse(text); } catch (err) { parsed = null; }
  }
  if (!response.ok) {
    noteTokenError(parsed, response.status);
    var error = new Error(friendlyErrorMessage(parsed) || "Request failed (" + response.status + ").");
    error.status = response.status;
    throw error;
  }
  return parsed;
}

async function deleteJson(path) {
  var response = await fetch(path, {
    method: "DELETE",
    headers: withCoreToken({ "x-agentstore-core": "1", "content-type": "application/json", accept: "application/json" }),
  });
  var text = await response.text();
  var parsed = null;
  if (text.length > 0) {
    try { parsed = JSON.parse(text); } catch (err) { parsed = null; }
  }
  if (!response.ok) {
    noteTokenError(parsed, response.status);
    var error = new Error(friendlyErrorMessage(parsed) || "Request failed (" + response.status + ").");
    error.status = response.status;
    throw error;
  }
  return parsed;
}

/* ------------------------------ SSE over fetch ------------------------------ */

// EventSource cannot send headers, so event streams go through fetch +
// a ReadableStream reader with the core token attached. The server
// replays its buffered lines/events on subscribe, then streams live
// ones; the stream ends when the task ends / chat closes. A 401
// surfaces the token prompt via noteTokenError.
function openSse(path, handlers) {
  var onData = handlers && typeof handlers.onData === "function" ? handlers.onData : function () {};
  var onDone = handlers && typeof handlers.onDone === "function" ? handlers.onDone : function () {};
  var onError = handlers && typeof handlers.onError === "function" ? handlers.onError : function () {};
  var controller = null;
  if (typeof AbortController !== "undefined") {
    try { controller = new AbortController(); } catch (err) { controller = null; }
  }
  var closed = false;
  var source = {
    close: function () {
      closed = true;
      if (controller) {
        try { controller.abort(); } catch (err) { /* already aborted */ }
      }
    },
  };
  var CR = String.fromCharCode(13);
  (async function () {
    try {
      var options = { headers: withCoreToken({ accept: "text/event-stream" }) };
      if (controller) options.signal = controller.signal;
      var response = await fetch(path, options);
      if (!response.ok) {
        var payload = null;
        try {
          var errorText = await response.text();
          if (errorText.length > 0) payload = JSON.parse(errorText);
        } catch (err) { payload = null; }
        noteTokenError(payload, response.status);
        if (!closed) onError(new Error("Request failed (" + response.status + ")."));
        return;
      }
      if (!response.body || typeof response.body.getReader !== "function") {
        if (!closed) onError(new Error("Streaming is not supported by this browser."));
        return;
      }
      var reader = response.body.getReader();
      var decoder = new TextDecoder();
      var buffer = "";
      var handleFrame = function (frame) {
        var dataLines = [];
        frame.split(NL).forEach(function (line) {
          var clean = line.charAt(line.length - 1) === CR ? line.slice(0, -1) : line;
          if (clean.indexOf("data:") === 0) {
            var value = clean.slice(5);
            if (value.charAt(0) === " ") value = value.slice(1);
            dataLines.push(value);
          }
        });
        if (dataLines.length > 0) onData(dataLines.join(NL));
      };
      for (;;) {
        var chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        var frameEnd = buffer.indexOf(NL + NL);
        while (frameEnd >= 0) {
          handleFrame(buffer.slice(0, frameEnd));
          buffer = buffer.slice(frameEnd + 2);
          frameEnd = buffer.indexOf(NL + NL);
        }
      }
      buffer += decoder.decode();
      if (buffer.length > 0) handleFrame(buffer);
      if (!closed) onDone();
    } catch (err) {
      if (!closed) onError(err);
    }
  })();
  return source;
}

var currentTaskId = null;
var currentTaskSource = null;
var currentTaskPollTimer = null;
var currentTaskFinished = false;

function taskStatusLabel(status) {
  if (status === "running") return "Running";
  if (status === "completed") return "Completed";
  if (status === "failed") return "Failed";
  if (status === "approval_blocked") return "Approval blocked";
  if (status === "error") return "Error";
  if (status === "stopped") return "Stopped";
  return typeof status === "string" && status.length > 0 ? status : "Unknown";
}

function isTaskEnded(status) {
  return status === "completed" || status === "failed" || status === "approval_blocked" || status === "error" || status === "stopped";
}

function taskStatusLineText(record) {
  if (!record || record.status === "running") return "Running…";
  var text = taskStatusLabel(record.status) + ".";
  if (typeof record.sessionId === "string" && record.sessionId.length > 0) {
    text += " Session: " + record.sessionId + ".";
  }
  if (typeof record.journalChanged === "number") {
    text += " Files changed (journaled): " + record.journalChanged + ".";
  }
  return text;
}

function renderTaskLine(line) {
  var output = byId("task-output");
  var row = document.createElement("p");
  row.className = "task-line";
  row.textContent = line;
  output.appendChild(row);
}

function closeCurrentTaskSource() {
  if (currentTaskSource !== null) {
    try { currentTaskSource.close(); } catch (err) { /* already closed */ }
    currentTaskSource = null;
  }
}

function stopTaskPolling() {
  if (currentTaskPollTimer !== null) {
    clearInterval(currentTaskPollTimer);
    currentTaskPollTimer = null;
  }
}

async function refreshCurrentTask() {
  if (!currentTaskId) return;
  try {
    var record = await fetchJson("/v1/tasks/" + encodeURIComponent(currentTaskId));
    if (!record || typeof record !== "object") return;
    if (!currentTaskId) return;
    setText("task-status-line", taskStatusLineText(record));
    var ended = isTaskEnded(record.status);
    var stopButton = byId("task-stop");
    if (stopButton) stopButton.disabled = ended;
    byId("task-output-note").hidden = !record.eventsTruncated;
    if (ended && !currentTaskFinished) {
      currentTaskFinished = true;
      stopTaskPolling();
      closeCurrentTaskSource();
      loadTasks();
      loadSessions();
    }
  } catch (err) {
    setText("task-status-line", "Could not load task status: " + err.message);
  }
}

function openTaskView(taskId) {
  currentTaskId = taskId;
  currentTaskFinished = false;
  stopTaskPolling();
  closeCurrentTaskSource();
  byId("task-view").hidden = false;
  byId("task-output").textContent = "";
  byId("task-output-note").hidden = true;
  setText("task-status-line", "Running…");
  var stopButton = byId("task-stop");
  stopButton.disabled = false;
  // SSE via fetch + ReadableStream so the core token header is sent;
  // the server replays buffered lines on subscribe (see openSse).
  currentTaskSource = openSse("/v1/tasks/" + encodeURIComponent(taskId) + "/events", {
    onData: function (data) {
      renderTaskLine(data);
      var parsed = null;
      try { parsed = JSON.parse(data); } catch (err) { parsed = null; }
      if (parsed && typeof parsed === "object" && parsed.type === "result") {
        refreshCurrentTask();
      }
    },
    onDone: function () { refreshCurrentTask(); },
    onError: function () { refreshCurrentTask(); },
  });
  refreshCurrentTask();
  currentTaskPollTimer = setInterval(function () { refreshCurrentTask(); }, 2000);
}

async function loadTasks() {
  var refresh = byId("ta-refresh");
  if (refresh) refresh.click();
}

async function startTaskFromForm(event) {
  event.preventDefault();
  var task = byId("task-input").value;
  var agent = byId("task-agent").value.trim();
  var mode = byId("task-mode").value;
  var payload = { task: task, mode: mode };
  if (agent.length > 0) payload.agentEntry = agent;
  var startButton = byId("task-start");
  startButton.disabled = true;
  setText("task-form-state", "Starting task…");
  try {
    var created = await postJson("/v1/tasks", payload);
    setText("task-form-state", "");
    if (created && typeof created.taskId === "string" && created.taskId.length > 0) {
      openTaskView(created.taskId);
      loadTasks();
    } else {
      setText("task-form-state", "The task was started but its id was not understood. Recent tasks below may show it.");
    }
  } catch (err) {
    setText("task-form-state", "Could not start task: " + err.message);
  }
  startButton.disabled = false;
}

async function stopCurrentTask() {
  if (!currentTaskId) return;
  var stopButton = byId("task-stop");
  stopButton.disabled = true;
  setText("task-status-line", "Stopping…");
  try {
    var record = await postJson("/v1/tasks/" + encodeURIComponent(currentTaskId) + "/stop", {});
    setText("task-status-line", taskStatusLineText(record));
    refreshCurrentTask();
  } catch (err) {
    setText("task-status-line", "Could not stop task: " + err.message);
    stopButton.disabled = false;
  }
}

/* ------------------------------ chat ------------------------------ */

var MAX_ATTACH_FILE_BYTES = 65536;
var MAX_ATTACH_TOTAL_CHARS = 100000;
var MAX_CHAT_TEXT_CHARS = 10000;

var currentChatId = null;
var currentChatRecord = null;
var currentChatSource = null;
var chatBusy = false;
var queuedChatText = null;
var latestResumableSession = null;
var lastChatResult = null;
var pendingApprovalCards = [];

function chatStatusLabel(status) {
  if (status === "starting") return "Starting";
  if (status === "ready") return "Ready";
  if (status === "running") return "Running";
  if (status === "error") return "Error";
  return typeof status === "string" && status.length > 0 ? status : "Unknown";
}

function chatRecordLine(record) {
  if (!record || typeof record !== "object") return "No chat selected.";
  var text = "Chat status: " + chatStatusLabel(record.status) + ".";
  if (typeof record.sessionId === "string" && record.sessionId.length > 0) {
    text += " Session: " + record.sessionId + ".";
  }
  if (typeof record.agentEntry === "string" && record.agentEntry.length > 0) {
    text += " Agent: " + record.agentEntry + ".";
  }
  if (typeof record.cwd === "string" && record.cwd.length > 0) {
    text += " Folder: " + record.cwd + ".";
  }
  return text;
}

function valueText(value) {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  try { return JSON.stringify(value); } catch (err) { return String(value); }
}

function journalChangedOf(event) {
  if (!event || typeof event !== "object") return null;
  if (typeof event.journalChanged === "number" && isFinite(event.journalChanged)) return event.journalChanged;
  if (typeof event.journal === "number" && isFinite(event.journal)) return event.journal;
  if (event.journal && typeof event.journal === "object" && typeof event.journal.changed === "number" && isFinite(event.journal.changed)) {
    return event.journal.changed;
  }
  return null;
}

function scrollTranscript() {
  var transcript = byId("chat-transcript");
  if (!transcript) return;
  var nearBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 90;
  var last = transcript.lastElementChild;
  var fromUser = last && typeof last.className === "string" && last.className.indexOf("--user") >= 0;
  if (nearBottom || fromUser) transcript.scrollTop = transcript.scrollHeight;
}

function appendChatMessage(className, text) {
  if (window.dxAppendMessage) {
    var kind = "system";
    if (className.indexOf("--user") >= 0) kind = "user";
    else if (className.indexOf("--assistant") >= 0) kind = "assistant";
    else if (className.indexOf("--error") >= 0) kind = "error";
    else if (className.indexOf("--tool") >= 0) kind = "tool";
    var routed = window.dxAppendMessage(kind, text);
    scrollTranscript();
    return routed;
  }
  var transcript = byId("chat-transcript");
  if (!transcript) return null;
  var el = document.createElement("div");
  el.className = className;
  el.textContent = text;
  transcript.appendChild(el);
  scrollTranscript();
  return el;
}

function clearChatTranscript() {
  if (window.dxClearTranscript) { window.dxClearTranscript(); return; }
  var transcript = byId("chat-transcript");
  clearChatTranscript();
}

function appendChatSystem(text) {
  return appendChatMessage("chat-message chat-message--system", text);
}

function appendChatUser(text) {
  return appendChatMessage("chat-message chat-message--user", text);
}

function appendChatAssistant(text) {
  return appendChatMessage("chat-message chat-message--assistant", text);
}

function appendChatError(text) {
  return appendChatMessage("chat-message chat-message--error", text);
}

function renderLineDetails(text) {
  var transcript = byId("chat-transcript");
  if (!transcript) return;
  var details = document.createElement("details");
  details.className = "chat-details";
  var summary = document.createElement("summary");
  summary.textContent = "Event details";
  details.appendChild(summary);
  var body = document.createElement("p");
  body.className = "session-body";
  body.textContent = typeof text === "string" ? text : valueText(text);
  details.appendChild(body);
  transcript.appendChild(details);
  scrollTranscript();
}

function approvalDecisionLabel(decision) {
  if (decision === "once") return "Approve once";
  if (decision === "deny") return "Deny";
  if (decision === "task") return "For this task";
  if (decision === "project") return "For this project";
  return decision;
}

function setApprovalCardButtons(record, disabled) {
  var buttons = record.el.querySelectorAll("button");
  for (var i = 0; i < buttons.length; i += 1) buttons[i].disabled = disabled;
}

function resolveApprovalCards(note) {
  pendingApprovalCards.forEach(function (record) {
    record.resolved = true;
    setApprovalCardButtons(record, true);
    var noteEl = record.el.querySelector(".approval-note");
    if (noteEl) noteEl.textContent = note;
  });
  pendingApprovalCards = [];
}

function forgetApprovalCard(record) {
  pendingApprovalCards = pendingApprovalCards.filter(function (entry) { return entry !== record; });
}

async function decideApproval(record, approvalId, decision) {
  if (record.resolved || !currentChatId || approvalId.length === 0) return;
  record.resolved = true;
  setApprovalCardButtons(record, true);
  var noteEl = record.el.querySelector(".approval-note");
  if (noteEl) noteEl.textContent = "Sending decision…";
  try {
    await postJson("/v1/chat/" + encodeURIComponent(currentChatId) + "/approve", {
      approvalId: approvalId,
      decision: decision,
    });
    forgetApprovalCard(record);
    if (noteEl) noteEl.textContent = "Decision sent: " + approvalDecisionLabel(decision) + ".";
  } catch (err) {
    record.resolved = false;
    setApprovalCardButtons(record, false);
    if (noteEl) noteEl.textContent = "Could not send decision: " + err.message + " Choose again.";
    appendChatSystem("Approval decision failed: " + err.message);
  }
}

function renderApprovalCard(event) {
  var host = document.querySelector("[data-fragment='approvals']");
  var transcript = byId("chat-transcript");
  var container = host || transcript;
  if (!container || !window.dxRenderApproval) return;
  var created = window.dxRenderApproval(container, event, {
    onDecision: function (decision, approval) {
      var approvalId = approval && typeof approval.approvalId === "string" ? approval.approvalId
        : approval && typeof approval.id === "string" ? approval.id
        : event && typeof event.approvalId === "string" ? event.approvalId : "";
      if (!currentChatId || approvalId.length === 0) {
        return Promise.reject(new Error("This approval cannot be answered here."));
      }
      return postJson("/v1/chat/" + encodeURIComponent(currentChatId) + "/approve", {
        approvalId: approvalId,
        decision: decision,
      });
    },
  });
  if (created && typeof created.scrollIntoView === "function") {
    try { created.scrollIntoView({ block: "nearest" }); } catch (err) { scrollTranscript(); }
  }
  scrollTranscript();
}

function updateChatComposer() {
  var sendButton = byId("chat-send");
  var steerButton = byId("chat-steer");
  var queueButton = byId("chat-queue");
  if (sendButton && steerButton && queueButton) {
    if (chatBusy) {
      sendButton.hidden = true;
      steerButton.hidden = false;
      queueButton.hidden = false;
    } else {
      sendButton.hidden = false;
      steerButton.hidden = true;
      queueButton.hidden = true;
    }
  }
  if (sendButton) {
    var composerInput = byId("chat-input");
    var composedText = composerInput && typeof composerInput.value === "string" ? composerInput.value.trim() : "";
    sendButton.disabled = composedText.length === 0;
  }
  var hasChat = currentChatId !== null && currentChatId.length > 0;
  var stopButton = byId("chat-stop");
  if (stopButton) stopButton.disabled = !hasChat;
  var undoButton = byId("chat-undo");
  if (undoButton) undoButton.disabled = !hasChat;
  var closeButton = byId("chat-close");
  if (closeButton) closeButton.disabled = !hasChat;
}

async function refreshCurrentChatRecord() {
  if (!currentChatId) return;
  try {
    var record = await fetchJson("/v1/chat/" + encodeURIComponent(currentChatId));
    if (!currentChatId) return;
    currentChatRecord = record;
    setText("chat-status-line", chatRecordLine(record));
    chatBusy = Boolean(record && record.status === "running");
    updateChatComposer();
  } catch (err) {
    setText("chat-status-line", "Could not load chat status: " + err.message);
  }
}

function flushQueuedChatText() {
  if (!queuedChatText || !currentChatId || chatBusy) return;
  var item = queuedChatText;
  queuedChatText = null;
  setText("chat-form-state", "");
  sendComposedChatText(item.text, item.display);
}

function handleChatResult(event) {
  lastChatResult = event;
  chatBusy = false;
  updateChatComposer();
  resolveApprovalCards("Resolved.");
  var parts = ["Result: " + (typeof event.status === "string" && event.status.length > 0 ? event.status : "finished") + "."];
  if (typeof event.sessionId === "string" && event.sessionId.length > 0) parts.push("Session: " + event.sessionId + ".");
  if (typeof event.runId === "string" && event.runId.length > 0) parts.push("Run: " + event.runId + ".");
  if (typeof event.steps === "number") parts.push("Steps: " + event.steps + ".");
  var changed = journalChangedOf(event);
  if (changed !== null) parts.push("Files changed (journaled): " + changed + ".");
  if (typeof event.runId === "string" && event.runId.length > 0) loadChatChanges(event.runId);
  appendChatSystem(parts.join(" "));
  if (event.output !== undefined && event.output !== null) {
    var outputText = valueText(event.output);
    if (outputText.length > 0) appendChatAssistant(outputText);
  }
  refreshCurrentChatRecord();
  loadChats();
  loadSessions();
  flushQueuedChatText();
}

function renderChatEvent(event) {
  if (!event || typeof event !== "object") return;
  var type = event.type;
  if (type === "started") {
    appendChatSystem(typeof event.sessionId === "string" && event.sessionId.length > 0 ? "Session started: " + event.sessionId : "Session started.");
    refreshCurrentChatRecord();
  } else if (type === "line") {
    renderLineDetails(event.text);
  } else if (type === "approval") {
    renderApprovalCard(event);
  } else if (type === "result") {
    handleChatResult(event);
  } else if (type === "stopped") {
    // A result event follows when the harness settles the stopped run;
    // queued text flushes on that result, not here, so it cannot race
    // a still-settling run.
    appendChatSystem("Run stopped.");
    chatBusy = false;
    updateChatComposer();
    resolveApprovalCards("Run stopped.");
    refreshCurrentChatRecord();
  } else if (type === "error") {
    var codeText = typeof event.code === "string" && event.code.length > 0 ? " (" + event.code + ")" : "";
    var messageText = typeof event.message === "string" && event.message.length > 0 ? event.message : "Unknown error.";
    appendChatError("Error" + codeText + ": " + messageText);
    if (event.code === "harness_exited") {
      chatBusy = false;
      updateChatComposer();
      refreshCurrentChatRecord();
      loadChats();
    }
  } else if (type === "undo") {
    appendChatSystem("Undo: " + valueText(event.result));
  } else if (type === "mode") {
    appendChatSystem("Mode: " + valueText(event.mode));
  } else if (type === "closed") {
    appendChatSystem("Chat closed.");
  } else {
    var unknownText = valueText(event);
    appendChatSystem(unknownText.length > 2000 ? unknownText.slice(0, 2000) : unknownText);
  }
  scrollTranscript();
}

function closeChatSource() {
  if (currentChatSource !== null) {
    try { currentChatSource.close(); } catch (err) { /* already closed */ }
    currentChatSource = null;
  }
}

function setCurrentChat(chatId) {
  closeChatSource();
  currentChatId = chatId;
  currentChatRecord = null;
  chatBusy = false;
  queuedChatText = null;
  lastChatResult = null;
  pendingApprovalCards = [];
  var transcript = byId("chat-transcript");
  clearChatTranscript();
  setText("chat-form-state", "");
  setText("chat-status-line", "Loading chat…");
  updateChatComposer();
  // SSE via fetch + ReadableStream so the core token header is sent.
  // The server replays the event buffer on subscribe, so the view is
  // rebuilt from the replay instead of duplicating lines.
  currentChatSource = openSse("/v1/chat/" + encodeURIComponent(chatId) + "/events", {
    onData: function (data) {
      var parsed = null;
      try { parsed = JSON.parse(data); } catch (err) { parsed = null; }
      if (parsed && typeof parsed === "object") {
        renderChatEvent(parsed);
      } else {
        renderLineDetails(data);
      }
    },
    onDone: function () { refreshCurrentChatRecord(); },
    onError: function () { refreshCurrentChatRecord(); },
  });
  refreshCurrentChatRecord();
}

async function loadChats() {
  setText("chat-list-state", "Loading chats…");
  renderList("chat-list", [], function () {});
  try {
    var payload = await fetchJson("/v1/chat");
    if (!payload || typeof payload !== "object" || !Array.isArray(payload.chats)) {
      setText("chat-list-state", "The open chats list was not understood. Choose “Check again” to retry.");
      return;
    }
    if (payload.chats.length === 0) {
      setText("chat-list-state", "No chats");
      return;
    }
    setText("chat-list-state", "");
    renderList("chat-list", payload.chats, function (li, item) {
      var button = document.createElement("button");
      button.type = "button";
      button.className = "session-open";
      button.textContent = item && typeof item.agentEntry === "string" && item.agentEntry.length > 0 ? item.agentEntry : "Default agent";
      var meta = document.createElement("span");
      meta.className = "agent-path";
      meta.textContent = chatStatusLabel(item && item.status) + " · " + sessionDate(item && (item.lastEventAt || item.createdAt));
      button.appendChild(meta);
      button.addEventListener("click", function () {
        if (item && typeof item.id === "string" && item.id.length > 0) setCurrentChat(item.id);
      });
      li.appendChild(button);
      var closeButton = document.createElement("button");
      closeButton.type = "button";
      closeButton.className = "button resume-button";
      closeButton.textContent = "Close";
      closeButton.setAttribute("aria-label", "Close chat: " + (item && typeof item.agentEntry === "string" && item.agentEntry.length > 0 ? item.agentEntry : "Default agent"));
      closeButton.addEventListener("click", function () {
        if (item && typeof item.id === "string" && item.id.length > 0) closeChatById(item.id);
      });
      li.appendChild(closeButton);
    });
  } catch (err) {
    setText("chat-list-state", "Could not load open chats: " + err.message);
  }
}

function syncAgentSelectFromEntry() {
  var select = byId("chat-agent-select");
  var entryEl = byId("chat-agent-entry");
  if (!select || !entryEl) return;
  var value = entryEl.value.trim();
  var found = false;
  for (var i = 0; i < select.options.length; i += 1) {
    if (select.options[i].value === value) { found = true; break; }
  }
  select.value = found ? value : "";
}

async function startNewChat(opts) {
  opts = opts || {};
  var entryEl = byId("chat-agent-entry");
  var modeEl = byId("chat-mode");
  var entry = typeof opts.agentEntry === "string" ? opts.agentEntry.trim() : entryEl ? entryEl.value.trim() : "";
  var payload = {};
  if (entry.length > 0) payload.agentEntry = entry;
  payload.mode = typeof opts.mode === "string" && opts.mode.length > 0 ? opts.mode : modeEl ? modeEl.value : "ask";
  if (typeof opts.cwd === "string" && opts.cwd.length > 0) payload.cwd = opts.cwd;
  setText("chat-form-state", "Starting chat…");
  try {
    var record = await postJson("/v1/chat", payload);
    setText("chat-form-state", "");
    if (record && typeof record.id === "string" && record.id.length > 0) {
      setCurrentChat(record.id);
      if (window.dxSetThreadTitle) {
        window.dxSetThreadTitle(typeof opts.title === "string" && opts.title.length > 0 ? opts.title : "New chat");
      }
      loadChats();
      if (typeof opts.note === "string" && opts.note.length > 0) appendChatSystem(opts.note);
      var input = byId("chat-input");
      if (input) input.focus();
      return record;
    }
    setText("chat-form-state", "Chat started but its id was not understood. The open chats list may show it.");
    loadChats();
    return null;
  } catch (err) {
    setText("chat-form-state", "Could not start chat: " + err.message);
    return null;
  }
}

function resumeSessionInChat(item) {
  switchTab("chat");
  var validModes = ["plan", "ask", "edit", "auto", "restricted"];
  var modeEl = byId("chat-mode");
  var entryEl = byId("chat-agent-entry");
  var mode = item && typeof item.mode === "string" && validModes.indexOf(item.mode) >= 0
    ? item.mode
    : modeEl ? modeEl.value : "ask";
  if (modeEl) modeEl.value = mode;
  if (entryEl && typeof item.agentEntry === "string") entryEl.value = item.agentEntry;
  syncAgentSelectFromEntry();
  startNewChat({
    cwd: typeof item.projectPath === "string" ? item.projectPath : "",
    agentEntry: typeof item.agentEntry === "string" ? item.agentEntry : "",
    mode: mode,
    note: "Continuing saved session",
    title: sessionTitle(item),
  });
}

async function closeChatById(chatId) {
  try {
    await deleteJson("/v1/chat/" + encodeURIComponent(chatId));
    if (currentChatId === chatId) {
      closeChatSource();
      currentChatId = null;
      currentChatRecord = null;
      chatBusy = false;
      queuedChatText = null;
      pendingApprovalCards = [];
      var transcript = byId("chat-transcript");
      clearChatTranscript();
      setText("chat-status-line", "Chat closed.");
      updateChatComposer();
    }
    loadChats();
  } catch (err) {
    setText("chat-form-state", "Could not close chat: " + err.message);
  }
}

async function stopCurrentChat() {
  if (!currentChatId) return;
  try {
    await postJson("/v1/chat/" + encodeURIComponent(currentChatId) + "/stop", {});
    appendChatSystem("Stop requested.");
    refreshCurrentChatRecord();
  } catch (err) {
    appendChatSystem("Could not stop run: " + err.message);
  }
}

async function undoCurrentChat() {
  if (!currentChatId) {
    appendChatSystem("No active chat to undo in.");
    return;
  }
  try {
    await postJson("/v1/chat/" + encodeURIComponent(currentChatId) + "/undo", {});
  } catch (err) {
    appendChatSystem("Undo could not be sent: " + err.message);
  }
}

function dxComposerApi() {
  return window.dxComposer || null;
}

function dxHasAttachments() {
  var api = dxComposerApi();
  if (api && typeof api.getAttachments === "function") {
    var list = api.getAttachments();
    return Array.isArray(list) && list.length > 0;
  }
  return false;
}

function dxComposeChatText() {
  var api = dxComposerApi();
  if (api && typeof api.getComposedText === "function") return api.getComposedText();
  var input = byId("chat-input");
  return { text: input ? input.value : "", truncated: false };
}

function dxAttachmentDisplayText(trimmed) {
  var api = dxComposerApi();
  var names = [];
  if (api && typeof api.getAttachments === "function") {
    var list = api.getAttachments();
    if (Array.isArray(list)) {
      list.forEach(function (att) {
        if (att && typeof att.name === "string" && att.name.length > 0) names.push(att.name);
      });
    }
  }
  if (names.length === 0) return trimmed;
  return trimmed + NL + "[Attachments: " + names.join(", ") + "]";
}

function dxClearComposer() {
  var api = dxComposerApi();
  if (api && typeof api.clear === "function") { api.clear(); return; }
  var input = byId("chat-attach");
  if (input) input.value = "";
}

async function sendComposedChatText(composedText, displayText) {
  if (!currentChatId) return false;
  try {
    await postJson("/v1/chat/" + encodeURIComponent(currentChatId) + "/messages", { text: composedText });
    appendChatUser(displayText);
    chatBusy = true;
    updateChatComposer();
    refreshCurrentChatRecord();
    return true;
  } catch (err) {
    if (err && err.status === 409) {
      chatBusy = true;
      updateChatComposer();
      appendChatSystem("This chat is busy. Use Steer (stop + send) or Queue.");
    } else {
      appendChatSystem("Message could not be sent: " + err.message);
    }
    return false;
  }
}

function splitCommandWords(text) {
  var cleaned = text.split(TAB_CHAR).join(" ");
  var parts = cleaned.split(" ");
  var words = [];
  parts.forEach(function (part) {
    if (part.length > 0) words.push(part);
  });
  return words;
}

function renderCostLine() {
  if (!lastChatResult) {
    appendChatSystem("No result yet in this chat, so there is no cost to show.");
    return;
  }
  var changed = journalChangedOf(lastChatResult);
  var session = typeof lastChatResult.sessionId === "string" && lastChatResult.sessionId.length > 0 ? lastChatResult.sessionId : "not reported";
  var journalText = changed === null ? "journal not reported" : changed + " file(s) changed (journaled)";
  if (typeof lastChatResult.costMinor === "number" && isFinite(lastChatResult.costMinor)) {
    appendChatSystem("Last run cost: " + lastChatResult.costMinor + " minor units. Session: " + session + ". Journal: " + journalText + ".");
  } else {
    appendChatSystem("Cost was not measured for this run. Session: " + session + ". Journal: " + journalText + ".");
  }
}

function handleSlashCommand(trimmed) {
  var words = splitCommandWords(trimmed);
  var cmd = words.length > 0 ? words[0].toLowerCase() : "";
  if (cmd === "/help") {
    appendChatSystem("Commands: /help shows this list. /new starts a new chat. /clear clears this transcript view. /mode <mode> sets the mode (plan, ask, edit, auto, restricted) for the next chat. /agent <entry> sets the agent entry for the next chat. /cost shows the last run cost, session, and journal summary. /doctor opens Settings. /undo undoes the last journaled run in this chat. /threads opens saved threads.");
    return;
  }
  if (cmd === "/new") {
    startNewChat({});
    return;
  }
  if (cmd === "/clear") {
    var transcript = byId("chat-transcript");
    clearChatTranscript();
    appendChatSystem("Transcript cleared.");
    return;
  }
  if (cmd === "/mode") {
    var mode = words.length > 1 ? words[1].toLowerCase() : "";
    var validModes = ["plan", "ask", "edit", "auto", "restricted"];
    if (validModes.indexOf(mode) >= 0) {
      var modeEl = byId("chat-mode");
      if (modeEl) modeEl.value = mode;
      appendChatSystem("Mode set to " + mode + " for the next chat." + (currentChatId ? " The current chat keeps its mode." : ""));
    } else {
      appendChatSystem("Usage: /mode <plan|ask|edit|auto|restricted>.");
    }
    return;
  }
  if (cmd === "/agent") {
    var entry = words.slice(1).join(" ");
    var entryEl = byId("chat-agent-entry");
    if (entryEl) entryEl.value = entry;
    syncAgentSelectFromEntry();
    appendChatSystem(entry.length > 0 ? "Agent entry set for the next chat: " + entry : "Agent entry cleared; the default flagship will be used for the next chat.");
    return;
  }
  if (cmd === "/cost") {
    renderCostLine();
    return;
  }
  if (cmd === "/doctor") {
    switchTab("settings");
    return;
  }
  if (cmd === "/undo") {
    undoCurrentChat();
    return;
  }
  if (cmd === "/threads") {
    switchTab("threads");
    return;
  }
  appendChatSystem("Unknown command: " + cmd + ". Try /help.");
}

async function waitForChatReady() {
  // The harness answers task commands with not_started until its
  // started event lands, so a just-created chat must reach "ready"
  // before the first message is sent.
  for (var attempt = 0; attempt < 40; attempt += 1) {
    try {
      var record = await fetchJson("/v1/chat/" + encodeURIComponent(currentChatId));
      currentChatRecord = record;
      if (record && record.status === "ready") return true;
      if (!record || record.status === "error") return false;
    } catch (err) {
      return false;
    }
    await new Promise(function (resolve) { setTimeout(resolve, 250); });
  }
  return false;
}

async function submitChatForm(event) {
  event.preventDefault();
  var input = byId("chat-input");
  var raw = input.value;
  var trimmed = raw.trim();
  if (trimmed.length === 0) {
    setText("chat-form-state", "Type a message first.");
    return;
  }
  if (trimmed.charAt(0) === "/" && trimmed.indexOf(NL) < 0 && !dxHasAttachments()) {
    input.value = "";
    handleSlashCommand(trimmed);
    return;
  }
  if (chatBusy) {
    setText("chat-form-state", "This chat is busy. Use Steer (stop + send) or Queue.");
    return;
  }
  var display = dxAttachmentDisplayText(trimmed);
  var composed = dxComposeChatText();
  if (!currentChatId) {
    var created = await startNewChat({});
    if (!created) return;
  }
  if (!currentChatRecord || currentChatRecord.status === "starting") {
    setText("chat-form-state", "Waiting for the chat to start…");
    var readyOk = await waitForChatReady();
    setText("chat-form-state", "");
    if (!readyOk) {
      appendChatSystem("The chat did not become ready, so the message was not sent. It is still in the composer.");
      return;
    }
  }
  var sent = await sendComposedChatText(composed.text, display);
  if (sent) {
    input.value = "";
    dxClearComposer();
    if (composed.truncated) appendChatSystem("Attachment content was truncated to fit the message size limit.");
  }
}

async function steerChat() {
  var input = byId("chat-input");
  var raw = input.value;
  if (raw.trim().length === 0) {
    setText("chat-form-state", "Type the steering message first.");
    return;
  }
  if (!currentChatId) {
    setText("chat-form-state", "Start a chat first, then steer it.");
    return;
  }
  var display = dxAttachmentDisplayText(raw.trim());
  var composed = dxComposeChatText();
  try {
    await postJson("/v1/chat/" + encodeURIComponent(currentChatId) + "/stop", {});
  } catch (err) {
    appendChatSystem("Could not stop the current run: " + err.message);
    return;
  }
  var sent = await sendComposedChatText(composed.text, display);
  if (sent) {
    input.value = "";
    dxClearComposer();
  } else {
    setText("chat-form-state", "The steering message was not sent and is still in the composer.");
  }
}

function queueChatText() {
  var input = byId("chat-input");
  var raw = input.value;
  if (raw.trim().length === 0) {
    setText("chat-form-state", "Type the message to queue first.");
    return;
  }
  var display = dxAttachmentDisplayText(raw.trim());
  var composed = dxComposeChatText();
  queuedChatText = { text: composed.text, display: display };
  input.value = "";
  dxClearComposer();
  setText("chat-form-state", "Queued. It will be sent when the current run finishes.");
}

/* ------------------------------ tabs + desktop actions ------------------------------ */

function switchTab(name) {
  var buttons = document.querySelectorAll(".tab-button");
  buttons.forEach(function (btn) {
    var selected = btn.getAttribute("data-tab") === name;
    btn.setAttribute("aria-selected", selected ? "true" : "false");
    btn.setAttribute("role", "tab");
    btn.tabIndex = selected ? 0 : -1;
  });
  var activeEl = document.activeElement;
  ["chat", "threads", "agents", "tasks", "settings"].forEach(function (tab) {
    var panel = byId("tab-" + tab);
    if (!panel) return;
    var hiding = tab !== name;
    if (hiding && activeEl && panel.contains(activeEl)) {
      var selectedBtn = document.querySelector('.tab-button[data-tab="' + name + '"]');
      if (selectedBtn) selectedBtn.focus();
    }
    panel.hidden = hiding;
    panel.setAttribute("role", "tabpanel");
  });
}

window.addEventListener("message", function (event) {
  if (event.origin !== window.location.origin) return;
  var data = event.data;
  if (!data || typeof data !== "object" || data.type !== "agentstore-desktop") return;
  if (data.action === "new-chat") {
    switchTab("chat");
    startNewChat({}).then(function () {
      var input = byId("chat-input");
      if (input) input.focus();
    });
  } else if (data.action === "focus-composer") {
    switchTab("chat");
    var composer = byId("chat-input");
    if (composer) composer.focus();
  } else if (data.action === "reload") {
    window.location.reload();
  }
});

/* ------------------------------ status ------------------------------ */

function renderStatus(status) {
  var paired = Boolean(status && status.paired);
  setText("status-paired", paired ? "Paired" : "Not paired");
  setText("status-cloud", status && status.cloudReachable ? "Reachable" : "Not reachable right now");
  setText("status-cloud-url", status && typeof status.cloudBaseUrl === "string" ? status.cloudBaseUrl : "Not reported");
  setText("status-local-count", status && typeof status.localAgents === "number" ? String(status.localAgents) : "Not reported");
  var policyState = status && status.policy && typeof status.policy.state === "string" ? status.policy.state : "unknown";
  setText("status-policy-state", policyState);
  setText("header-policy-chip", "Policy: " + policyState);
  var deviceState = status && status.device && typeof status.device.state === "string" ? status.device.state : "unknown";
  setText("status-device-state", status && status.device && typeof status.device.deviceId === "string"
    ? deviceState + " (" + status.device.deviceId + ")"
    : deviceState);
  setText("header-device-chip", "Device: " + deviceState);
  setText("status-sessions-count", status && status.sessions && typeof status.sessions.count === "number" ? String(status.sessions.count) : "Not reported");
  setText("status-core-version", status && typeof status.version === "string" ? status.version : "Not reported");
  setText("core-status-pill", "Core: " + (paired ? "paired" : "not paired"));
  setText("agents-note", paired ? "" : "Not paired yet. Pair this machine from a terminal (see Settings), then your cloud catalog will appear here.");

  var notPaired = byId("not-paired");
  var pairedContent = byId("paired-content");
  if (paired) {
    notPaired.hidden = true;
    pairedContent.hidden = false;
    setText("status-summary", "Paired. Your catalog and local projects are listed in the Agents tab.");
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
    }
    loadLocalAgents();
  } catch (err) {
    setText("status-summary", "Could not load Local Core status: " + err.message + " Choose “Check again” to retry.");
    setText("status-paired", "Unknown");
    setText("status-cloud", "Unknown");
    setText("core-status-pill", "Core: unknown");
  }
  // Threads are device-local (no pairing needed), so always refresh them.
  loadSessions();
  // Recent tasks are device-local too, so always refresh them.
  loadTasks();
  // Open chats are device-local too, so always refresh them.
  loadChats();
}

byId("retry-button").addEventListener("click", function () {
  loadStatus();
});

byId("task-form").addEventListener("submit", function (event) {
  startTaskFromForm(event);
});

byId("task-stop").addEventListener("click", function () {
  stopCurrentTask();
});

byId("chat-form").addEventListener("submit", function (event) {
  submitChatForm(event);
});

byId("chat-new").addEventListener("click", function () {
  switchTab("chat");
  startNewChat({});
});

byId("chat-stop").addEventListener("click", function () {
  stopCurrentChat();
});

byId("chat-undo").addEventListener("click", function () {
  undoCurrentChat();
});

byId("chat-close").addEventListener("click", function () {
  if (currentChatId) closeChatById(currentChatId);
});

byId("chat-steer").addEventListener("click", function () {
  steerChat();
});

byId("chat-queue").addEventListener("click", function () {
  queueChatText();
});

byId("chat-agent-select").addEventListener("change", function () {
  var select = byId("chat-agent-select");
  var entryEl = byId("chat-agent-entry");
  if (select && entryEl) entryEl.value = select.value;
});

byId("chat-agent-entry").addEventListener("input", function () {
  syncAgentSelectFromEntry();
});

document.querySelectorAll(".tab-button").forEach(function (btn) {
  btn.addEventListener("click", function () {
    switchTab(btn.getAttribute("data-tab"));
  });
});

var navSearch = byId("nav-search");
if (navSearch) {
  navSearch.addEventListener("click", function () {
    var input = byId("threads-search-input");
    if (input) input.focus();
  });
}

byId("core-token-form").addEventListener("submit", function (event) {
  event.preventDefault();
  var input = byId("core-token-input");
  var value = input ? input.value.trim() : "";
  if (!value) {
    setText("core-token-state", "Enter the Local Core token first.");
    return;
  }
  coreToken = value;
  storeCoreTokenInSession(value);
  if (input) input.value = "";
  hideCoreTokenPrompt();
  loadStatus();
});

initCoreToken();

${sidebarFragment.js}
${headerPickersFragment.js}
${threadsSearchFragment.js}
${transcriptFragment.js}
${diffsFragment.js}
${keyboardFragment.js}
${emptyStatesFragment.js}
${composerFragment.js}
${approvalsFragment.js}
${settingsFragment.js}
${agentsViewFragment.js}
${tasksActivityFragment.js}
${homeHeroFragment.js}
${homeSuggestionsFragment.js}
${homeWiringFragment.js}

/* ---------------- fragment integration adapters ---------------- */

async function loadChatChanges(runId) {
  var panel = byId("chat-changes-panel");
  var toggle = byId("chat-changes-toggle");
  if (!panel) return;
  try {
    var payload = await fetchJson("/v1/journal/" + encodeURIComponent(runId));
    panel.hidden = false;
    if (toggle) toggle.setAttribute("aria-expanded", "true");
    if (window.dxRenderChanges) window.dxRenderChanges(panel, payload);
    if (window.dxSetThreadStats && payload && Array.isArray(payload.changes)) {
      var addedTotal = 0;
      var removedTotal = 0;
      var countedAny = false;
      payload.changes.forEach(function (change) {
        if (!change || typeof change !== "object") return;
        var hasCounts = typeof change.addedLines === "number" || typeof change.removedLines === "number";
        if (hasCounts) {
          if (typeof change.addedLines === "number") { addedTotal += change.addedLines; countedAny = true; }
          if (typeof change.removedLines === "number") { removedTotal += change.removedLines; countedAny = true; }
        } else if (Array.isArray(change.lines)) {
          change.lines.forEach(function (line) {
            if (line && line.type === "add") { addedTotal += 1; countedAny = true; }
            if (line && line.type === "del") { removedTotal += 1; countedAny = true; }
          });
        }
      });
      window.dxSetThreadStats(countedAny ? { added: addedTotal, removed: removedTotal } : {});
    }
  } catch (err) {
    panel.hidden = false;
    if (toggle) toggle.setAttribute("aria-expanded", "true");
    if (window.dxRenderChanges) window.dxRenderChanges(panel, null);
  }
}

document.addEventListener("dx-resume-session", function (event) {
  var d = event.detail || {};
  if (typeof d.sessionId !== "string" || d.sessionId.length === 0) return;
  resumeSessionInChat({
    id: d.sessionId,
    agentEntry: typeof d.entry === "string" ? d.entry : "",
    projectPath: typeof d.cwd === "string" ? d.cwd : "",
  });
});

document.addEventListener("dx-undo-request", function () {
  undoCurrentChat();
});

var dxChangesToggleEl = byId("chat-changes-toggle");
if (dxChangesToggleEl) {
  dxChangesToggleEl.addEventListener("click", function () {
    var panel = byId("chat-changes-panel");
    if (!panel) return;
    panel.hidden = !panel.hidden;
    dxChangesToggleEl.setAttribute("aria-expanded", panel.hidden ? "false" : "true");
  });
}

var dxTabNavEl = document.querySelector(".tab-bar");
if (dxTabNavEl) {
  dxTabNavEl.addEventListener("keydown", function (event) {
    var names = ["chat", "threads", "agents", "tasks", "settings"];
    var sel = document.querySelector(".tab-button[aria-selected='true']");
    var current = sel ? names.indexOf(sel.getAttribute("data-tab")) : 0;
    if (current < 0) current = 0;
    var next = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") next = names[(current + 1) % names.length];
    else if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = names[(current + names.length - 1) % names.length];
    else if (event.key === "Home") next = names[0];
    else if (event.key === "End") next = names[names.length - 1];
    if (next === null) return;
    event.preventDefault();
    switchTab(next);
    var btn = document.querySelector('.tab-button[data-tab="' + next + '"]');
    if (btn) btn.focus();
  });
}

document.addEventListener("dx-use-agent", function (event) {
  var d = event.detail || {};
  var entry = typeof d.entry === "string" ? d.entry.trim() : "";
  if (entry.length === 0) return;
  var entryEl = byId("chat-agent-entry");
  var looksLikePath = entry.indexOf("/") >= 0 || entry.indexOf(String.fromCharCode(92)) >= 0 || entry.slice(-3) === ".ts" || entry.slice(-3) === ".js" || entry.slice(-3) === ".py";
  if (looksLikePath && entryEl) {
    entryEl.value = entry;
    syncAgentSelectFromEntry();
    switchTab("chat");
    setText("chat-status-line", "Agent set for this chat: " + entry);
  } else {
    setText("chat-status-line", "“" + entry + "” is a catalog agent. Open it from the storefront to run it in the cloud.");
  }
});

var dxWinControlsEl = byId("win-controls");
try {
  var dxBridge = window.agentstoreDesktop;
  if (dxBridge && dxBridge.windowControls) {
    document.body.classList.add("win-controls-visible");
    if (dxWinControlsEl) dxWinControlsEl.hidden = false;
    var dxMinBtn = byId("win-min");
    var dxMaxBtn = byId("win-max");
    var dxCloseBtn = byId("win-close");
    if (dxMinBtn) dxMinBtn.addEventListener("click", function () { dxBridge.windowControls.minimize(); });
    if (dxMaxBtn) dxMaxBtn.addEventListener("click", function () { dxBridge.windowControls.toggleMaximize(); });
    if (dxCloseBtn) dxCloseBtn.addEventListener("click", function () { dxBridge.windowControls.close(); });
  }
} catch (err) { /* window controls are optional chrome */ }

initCoreToken();
updateChatComposer();
var chatInputForSend = byId("chat-input");
if (chatInputForSend) chatInputForSend.addEventListener("input", updateChatComposer);
loadStatus();
`;
