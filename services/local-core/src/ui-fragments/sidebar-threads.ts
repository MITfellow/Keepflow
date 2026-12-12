/**
 * UI fragment: Codex-like project-grouped thread sidebar (mock structure).
 *
 * Integration: REPLACE the `<aside class="chat-sidebar">` block in
 * SHELL_HTML (src/ui.ts) with this html, append css to APP_CSS, and
 * append js to APP_JS (it binds on load, so the fragment markup must be
 * present before APP_JS runs, exactly like the current sidebar).
 *
 * Existing host ids reused unchanged (APP_JS in ui.ts looks them up):
 *   #chat-new, #chat-list-state, #chat-list,
 *   #sidebar-sessions-state, #sidebar-sessions-list (the groups <ul>)
 * New fragment ids:
 *   #dx-side, #dx-side-search, #dx-side-empty,
 *   #dx-side-open-heading, #dx-side-threads-heading
 *   (group-label ids in the mock are placeholders; generate per project)
 *
 * Event contract: clicking a .dx-side-resume button dispatches
 * CustomEvent("dx-resume-session", { detail: { sessionId, entry, cwd } })
 * on document, read from data-session-id / data-entry / data-cwd on the
 * button (falling back to its .dx-side-row). Suggested tiny adapter in
 * ui.ts APP_JS (not wired yet, add at integration):
 *   document.addEventListener("dx-resume-session", function (event) {
 *     resumeSessionInChat({
 *       id: event.detail.sessionId,
 *       agentEntry: event.detail.entry,
 *       projectPath: event.detail.cwd,
 *     });
 *   });
 *
 * Rendering rows at integration: build DOM nodes and assign textContent
 * for every title/meta string (the pattern loadSessions already uses),
 * and set data-session-id / data-entry / data-cwd on each resume button.
 * Until loadSessions is retargeted to render grouped rows, it still
 * appends its flat rows into #sidebar-sessions-list and those rows keep
 * working (filter/resume fragment behaviour applies to .dx-side-row
 * rows only).
 */

export const html = `<aside class="chat-sidebar dx-side" id="dx-side" aria-label="Open chats and saved threads">
  <p><button type="button" id="chat-new" class="button button--primary">New chat</button></p>
  <div class="field dx-side-search-field">
    <label for="dx-side-search">Search threads</label>
    <input id="dx-side-search" class="dx-side-search" type="search" name="dx-side-search" placeholder="Search by title or project" autocomplete="off" maxlength="120" aria-controls="chat-list sidebar-sessions-list">
  </div>
  <section class="dx-side-section" aria-labelledby="dx-side-open-heading">
    <h3 id="dx-side-open-heading" class="transcript-title dx-side-heading">Open chats</h3>
    <p id="chat-list-state" role="status" aria-live="polite">1 open chat:</p>
    <ul id="chat-list" class="agent-list dx-side-list">
      <li class="dx-side-row dx-side-row--active" aria-current="true" data-chat-id="example-chat-1">
        <button type="button" class="dx-side-open session-open" data-chat-id="example-chat-1">
          <span class="dx-side-row-title">Default agent</span>
          <span class="dx-side-row-meta agent-path">Ready · Dec 12</span>
        </button>
        <span class="status-chip dx-side-badge">Open</span>
      </li>
    </ul>
  </section>
  <section class="dx-side-section" aria-labelledby="dx-side-threads-heading">
    <h3 id="dx-side-threads-heading" class="transcript-title dx-side-heading">Threads</h3>
    <p id="sidebar-sessions-state" role="status" aria-live="polite">2 threads saved on this device:</p>
    <ul id="sidebar-sessions-list" class="agent-list dx-side-groups">
      <li class="dx-side-group" data-project="example-project">
        <h4 id="dx-side-group-example-project" class="dx-side-group-label">example-project</h4>
        <ul class="agent-list dx-side-list" aria-labelledby="dx-side-group-example-project">
          <li class="dx-side-row" data-project="example-project" data-session-id="example-session-1" data-entry="agents/flagship.ts" data-cwd="C:/example/example-project">
            <button type="button" class="dx-side-open session-open" data-session-id="example-session-1">
              <span class="dx-side-row-title">Fix flaky login test</span>
              <span class="dx-side-row-meta agent-path">example-project · Dec 12 · 24 messages</span>
            </button>
            <button type="button" class="button resume-button dx-side-resume" data-session-id="example-session-1" data-entry="agents/flagship.ts" data-cwd="C:/example/example-project">Resume in chat</button>
          </li>
          <li class="dx-side-row" data-project="example-project" data-session-id="example-session-2" data-entry="agents/flagship.ts" data-cwd="C:/example/example-project">
            <button type="button" class="dx-side-open session-open" data-session-id="example-session-2">
              <span class="dx-side-row-title">Refactor session store</span>
              <span class="dx-side-row-meta agent-path">example-project · Dec 10 · 8 messages</span>
            </button>
            <button type="button" class="button resume-button dx-side-resume" data-session-id="example-session-2" data-entry="agents/flagship.ts" data-cwd="C:/example/example-project">Resume in chat</button>
          </li>
        </ul>
      </li>
      <li class="dx-side-group" data-project="another-project">
        <h4 id="dx-side-group-another-project" class="dx-side-group-label">another-project</h4>
        <ul class="agent-list dx-side-list" aria-labelledby="dx-side-group-another-project">
          <li class="dx-side-row" data-project="another-project" data-session-id="example-session-3" data-entry="agents/flagship.ts" data-cwd="C:/example/another-project">
            <button type="button" class="dx-side-open session-open" data-session-id="example-session-3">
              <span class="dx-side-row-title">Add settings page</span>
              <span class="dx-side-row-meta agent-path">another-project · Dec 9 · 3 messages</span>
            </button>
            <button type="button" class="button resume-button dx-side-resume" data-session-id="example-session-3" data-entry="agents/flagship.ts" data-cwd="C:/example/another-project">Resume in chat</button>
          </li>
        </ul>
      </li>
    </ul>
  </section>
  <p id="dx-side-empty" class="fine-print dx-side-empty" role="status" aria-live="polite" hidden>No threads match your search. Clear the search to see all threads.</p>
</aside>`;

export const css = `.dx-side {
  min-width: 0;
}

.dx-side-search-field {
  margin-bottom: 0.75rem;
}

.dx-side-search {
  width: 100%;
}

.dx-side-section {
  min-width: 0;
}

.dx-side-heading {
  overflow-wrap: anywhere;
}

.dx-side-groups {
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

.dx-side-groups > .dx-side-group {
  border-top: 0;
  padding: 0;
}

.dx-side-group {
  min-width: 0;
}

.dx-side-group[hidden],
.dx-side-section[hidden],
.dx-side-row[hidden] {
  display: none !important;
}

.dx-side-group-label {
  font-size: 0.875rem;
  font-weight: 600;
  color: var(--muted, #515154);
  margin: 0 0 0.25rem;
  overflow-wrap: anywhere;
}

.dx-side-list {
  min-width: 0;
}

.dx-side-row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.5rem;
  min-width: 0;
}

.dx-side-row--active {
  background: var(--inset, #f5f5f7);
  border-radius: 8px;
}

.dx-side-row--active .dx-side-row-title {
  font-weight: 600;
}

.dx-side-open {
  flex: 1 1 10rem;
  width: auto;
  min-width: 0;
}

.dx-side-row-title {
  display: block;
  overflow-wrap: anywhere;
}

.dx-side-row-meta {
  display: block;
  color: var(--muted, #515154);
  font-size: 0.875rem;
  overflow-wrap: anywhere;
}

.dx-side-resume {
  flex: 0 0 auto;
}

.dx-side-list .resume-button {
  flex: 0 0 auto;
}

.dx-side-badge {
  flex: 0 0 auto;
  margin-left: 0;
}

.dx-side-empty {
  margin-top: 0.75rem;
  overflow-wrap: anywhere;
}

.dx-side :focus-visible {
  outline: 3px solid var(--accent, #0066cc);
  outline-offset: 2px;
}

@media (max-width: 860px) {
  .dx-side {
    padding: 0.75rem;
  }

  .dx-side-search-field {
    margin-bottom: 0.5rem;
  }

  .dx-side-groups {
    gap: 0.75rem;
    max-height: 18rem;
    overflow-y: auto;
  }

  .dx-side-row {
    flex-direction: column;
    align-items: stretch;
  }

  .dx-side-open {
    flex: 1 1 auto;
    width: 100%;
  }

  .dx-side-resume,
  .dx-side-list .resume-button {
    align-self: flex-start;
  }
}
`;

export const js = `"use strict";
(function () {
  var root = document.getElementById("dx-side");
  if (!root) return;

  var search = document.getElementById("dx-side-search");
  var empty = document.getElementById("dx-side-empty");
  var threadsRoot = document.getElementById("sidebar-sessions-list");

  function attrOf(el, fallbackEl, name) {
    if (el && typeof el.getAttribute === "function") {
      var value = el.getAttribute(name);
      if (typeof value === "string" && value.length > 0) return value;
    }
    if (fallbackEl && typeof fallbackEl.getAttribute === "function") {
      var fallbackValue = fallbackEl.getAttribute(name);
      if (typeof fallbackValue === "string") return fallbackValue;
    }
    return "";
  }

  function rowHaystack(row) {
    var text = row && typeof row.textContent === "string" ? row.textContent : "";
    var project = attrOf(row, null, "data-project");
    var cwd = attrOf(row, null, "data-cwd");
    return (text + " " + project + " " + cwd).toLowerCase();
  }

  function applyFilter() {
    var query = search && typeof search.value === "string" ? search.value.trim().toLowerCase() : "";
    var rows = root.querySelectorAll(".dx-side-row");
    var threadRows = 0;
    var visibleThreadRows = 0;
    for (var i = 0; i < rows.length; i += 1) {
      var row = rows[i];
      var match = query.length === 0 || rowHaystack(row).indexOf(query) >= 0;
      row.hidden = !match;
      if (threadsRoot && threadsRoot.contains(row)) {
        threadRows += 1;
        if (match) visibleThreadRows += 1;
      }
    }

    var groups = root.querySelectorAll(".dx-side-group");
    for (var g = 0; g < groups.length; g += 1) {
      var groupRows = groups[g].querySelectorAll(".dx-side-row");
      var anyGroupRow = false;
      var anyVisibleInGroup = false;
      for (var r = 0; r < groupRows.length; r += 1) {
        anyGroupRow = true;
        if (!groupRows[r].hidden) anyVisibleInGroup = true;
      }
      groups[g].hidden = query.length > 0 && anyGroupRow && !anyVisibleInGroup;
    }

    var sections = root.querySelectorAll(".dx-side-section");
    for (var s = 0; s < sections.length; s += 1) {
      var sectionRows = sections[s].querySelectorAll(".dx-side-row");
      var anyVisibleInSection = false;
      for (var n = 0; n < sectionRows.length; n += 1) {
        if (!sectionRows[n].hidden) anyVisibleInSection = true;
      }
      sections[s].hidden = query.length > 0 && sectionRows.length > 0 && !anyVisibleInSection;
    }

    if (empty) {
      var showEmpty = query.length > 0 && threadRows > 0 && visibleThreadRows === 0;
      empty.hidden = !showEmpty;
      if (showEmpty) {
        empty.textContent = "No threads match your search. Clear the search to see all threads.";
      }
    }
  }

  if (search) {
    search.addEventListener("input", applyFilter);
  }

  root.addEventListener("click", function (event) {
    var target = event.target;
    var button = target && typeof target.closest === "function" ? target.closest(".dx-side-resume") : null;
    if (!button || !root.contains(button)) return;
    var row = typeof button.closest === "function" ? button.closest(".dx-side-row") : null;
    var sessionId = attrOf(button, row, "data-session-id");
    if (sessionId.length === 0) return;
    var entry = attrOf(button, row, "data-entry");
    var cwd = attrOf(button, row, "data-cwd");
    document.dispatchEvent(new CustomEvent("dx-resume-session", { detail: { sessionId: sessionId, entry: entry, cwd: cwd } }));
  });

  applyFilter();
})();
`;

export const FRAGMENT = { id: "sidebar-threads", html, css, js } as const;
