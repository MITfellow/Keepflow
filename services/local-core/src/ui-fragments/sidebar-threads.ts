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
 *   (group-label / group-list ids in the mock are placeholders;
 *   generate dx-side-group-<project> and dx-side-group-list-<project>
 *   per project at integration)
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
 * for every title/meta/status string (the pattern loadSessions already
 * uses), and set data-session-id / data-entry / data-cwd on each resume
 * button. Row pattern: single dense line with the title first, then
 * inline meta text (agent · time) plus a status indicator made of an aria-hidden dot
 * span (.dx-side-dot) next to visible status text (.dx-side-status) —
 * colour is never the only carrier of status. Project group labels
 * are toggle buttons (.dx-side-group-toggle, aria-expanded +
 * aria-controls onto the group's list <ul>); a non-empty search
 * expands all groups so matches are visible. Until loadSessions is
 * retargeted to render grouped rows, it still appends its flat rows
 * into #sidebar-sessions-list / #chat-list; the CSS styles those flat
 * rows as compact rows too, while this fragment's own filter/resume
 * behaviour applies to .dx-side-row rows only (threads-search.ts owns
 * filtering of the flat lists — dx-side-search must not fight it).
 */

export const html = `<aside class="chat-sidebar dx-side" id="dx-side" aria-label="Open chats and saved threads">
  <p class="dx-side-new-wrap"><button type="button" id="chat-new" class="button button--primary dx-side-new">New chat</button></p>
  <div class="field dx-side-search-field">
    <label for="dx-side-search">Search threads</label>
    <input id="dx-side-search" class="dx-side-search" type="search" name="dx-side-search" placeholder="Search by title or project" autocomplete="off" spellcheck="false" maxlength="120" aria-controls="chat-list sidebar-sessions-list">
  </div>
  <section class="dx-side-section" aria-labelledby="dx-side-open-heading">
    <h3 id="dx-side-open-heading" class="transcript-title dx-side-heading">Open chats</h3>
    <p id="chat-list-state" class="dx-side-state" role="status" aria-live="polite">1 open chat:</p>
    <ul id="chat-list" class="agent-list dx-side-list">
      <li class="dx-side-row dx-side-row--active" aria-current="true" data-chat-id="example-chat-1">
        <button type="button" class="dx-side-open session-open" data-chat-id="example-chat-1">
          <span class="dx-side-row-title">Plan the release notes</span>
          <span class="dx-side-row-sub">
            <span class="dx-side-row-meta agent-path">Default agent · Dec 12</span>
            <span class="dx-side-status"><span class="dx-side-dot" aria-hidden="true"></span><span class="dx-side-status-text">Open</span></span>
          </span>
        </button>
      </li>
    </ul>
  </section>
  <section class="dx-side-section" aria-labelledby="dx-side-threads-heading">
    <h3 id="dx-side-threads-heading" class="transcript-title dx-side-heading">Threads</h3>
    <p id="sidebar-sessions-state" class="dx-side-state" role="status" aria-live="polite">2 threads saved on this device:</p>
    <ul id="sidebar-sessions-list" class="agent-list dx-side-groups">
      <li class="dx-side-group" data-project="example-project">
        <h4 id="dx-side-group-example-project" class="dx-side-group-label"><button type="button" class="dx-side-group-toggle" aria-expanded="true" aria-controls="dx-side-group-list-example-project"><span class="dx-side-group-name">example-project</span><span class="dx-side-group-caret" aria-hidden="true">▾</span></button></h4>
        <ul id="dx-side-group-list-example-project" class="agent-list dx-side-list dx-side-group-list" aria-labelledby="dx-side-group-example-project">
          <li class="dx-side-row" data-project="example-project" data-session-id="example-session-1" data-entry="agents/flagship.ts" data-cwd="C:/example/example-project">
            <button type="button" class="dx-side-open session-open" data-session-id="example-session-1">
              <span class="dx-side-row-title">Fix flaky login test</span>
              <span class="dx-side-row-sub">
                <span class="dx-side-row-meta agent-path">Default agent · Dec 12</span>
                <span class="dx-side-status"><span class="dx-side-dot dx-side-dot--saved" aria-hidden="true"></span><span class="dx-side-status-text">Saved</span></span>
              </span>
            </button>
            <button type="button" class="button resume-button dx-side-resume" data-session-id="example-session-1" data-entry="agents/flagship.ts" data-cwd="C:/example/example-project">Resume in chat</button>
          </li>
          <li class="dx-side-row" data-project="example-project" data-session-id="example-session-2" data-entry="agents/flagship.ts" data-cwd="C:/example/example-project">
            <button type="button" class="dx-side-open session-open" data-session-id="example-session-2">
              <span class="dx-side-row-title">Refactor session store</span>
              <span class="dx-side-row-sub">
                <span class="dx-side-row-meta agent-path">Default agent · Dec 10</span>
                <span class="dx-side-status"><span class="dx-side-dot dx-side-dot--saved" aria-hidden="true"></span><span class="dx-side-status-text">Saved</span></span>
              </span>
            </button>
            <button type="button" class="button resume-button dx-side-resume" data-session-id="example-session-2" data-entry="agents/flagship.ts" data-cwd="C:/example/example-project">Resume in chat</button>
          </li>
        </ul>
      </li>
      <li class="dx-side-group" data-project="another-project">
        <h4 id="dx-side-group-another-project" class="dx-side-group-label"><button type="button" class="dx-side-group-toggle" aria-expanded="true" aria-controls="dx-side-group-list-another-project"><span class="dx-side-group-name">another-project</span><span class="dx-side-group-caret" aria-hidden="true">▾</span></button></h4>
        <ul id="dx-side-group-list-another-project" class="agent-list dx-side-list dx-side-group-list" aria-labelledby="dx-side-group-another-project">
          <li class="dx-side-row" data-project="another-project" data-session-id="example-session-3" data-entry="agents/flagship.ts" data-cwd="C:/example/another-project">
            <button type="button" class="dx-side-open session-open" data-session-id="example-session-3">
              <span class="dx-side-row-title">Add settings page</span>
              <span class="dx-side-row-sub">
                <span class="dx-side-row-meta agent-path">Default agent · Dec 9</span>
                <span class="dx-side-status"><span class="dx-side-dot dx-side-dot--saved" aria-hidden="true"></span><span class="dx-side-status-text">Saved</span></span>
              </span>
            </button>
            <button type="button" class="button resume-button dx-side-resume" data-session-id="example-session-3" data-entry="agents/flagship.ts" data-cwd="C:/example/another-project">Resume in chat</button>
          </li>
        </ul>
      </li>
    </ul>
  </section>
  <p id="dx-side-empty" class="fine-print dx-side-empty" role="status" aria-live="polite" hidden>No threads match your search. Clear the search to see all threads.</p>
</aside>`;

export const css = `/* Dense 36px sidebar rows are the accepted Codex-density tradeoff (below the
   44px touch-target guideline, which still applies to primary actions).
   The frame column owns the sidebar background, so the aside stays transparent. */
.chat-sidebar.dx-side {
  width: 100%;
  max-width: none;
  min-width: 0;
  background: transparent;
  padding: 6px 8px;
}

.dx-side-new-wrap {
  margin: 0 0 8px;
}

.dx-side .dx-side-new {
  width: 100%;
  height: 40px;
  min-height: 40px;
  padding: 6px 8px;
  border: 1px solid var(--border, #d2d2d7);
  border-radius: 8px;
  background: var(--inset, #f5f5f7);
  color: var(--ink, #1d1d1f);
  font-size: 13px;
  font-weight: 600;
  line-height: 1.2;
  text-align: left;
  cursor: pointer;
}

.dx-side .dx-side-new:hover {
  background: var(--inset, #f5f5f7);
  background: color-mix(in srgb, var(--ink, #1d1d1f) 7%, var(--inset, #f5f5f7));
  border-color: var(--border-strong, #86868b);
}

.dx-side-search-field {
  margin-bottom: 8px;
}

.dx-side .dx-side-search-field label {
  font-size: 12px;
  font-weight: 600;
  line-height: 1.3;
  color: var(--muted, #515154);
  margin-bottom: 4px;
}

.dx-side .dx-side-search-field .dx-side-search {
  width: 100%;
  height: 36px;
  min-height: 36px;
  padding: 6px 8px;
  border: 1px solid var(--border, #d2d2d7);
  border-radius: 8px;
  background: var(--inset, #f5f5f7);
  color: var(--ink, #1d1d1f);
  font-size: 13px;
  line-height: 1.2;
}

.dx-side .dx-side-search-field .dx-side-search::placeholder {
  color: var(--muted, #515154);
}

.dx-side-section {
  min-width: 0;
}

.dx-side .dx-side-heading {
  font-size: 12px;
  font-weight: 600;
  line-height: 1.3;
  color: var(--muted, #515154);
  margin: 0;
  padding: 10px 8px 4px;
  overflow-wrap: anywhere;
}

.dx-side .dx-side-state {
  color: var(--muted, #515154);
  font-size: 12px;
  line-height: 1.4;
  margin: 0 0 6px;
  padding: 0 8px;
  overflow-wrap: anywhere;
}

.dx-side-groups {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.dx-side-groups > .dx-side-group {
  border-top: 0;
  padding: 0;
}

.dx-side-group {
  min-width: 0;
}

.dx-side-group[hidden],
.dx-side-group-list[hidden],
.dx-side-section[hidden],
.dx-side-row[hidden] {
  display: none !important;
}

.dx-side .dx-side-group-label {
  font-size: 12px;
  font-weight: 600;
  line-height: 1.3;
  color: var(--muted, #515154);
  margin: 0;
  padding: 10px 8px 4px;
  overflow-wrap: anywhere;
}

/* The group label supplies the 10px/8px/4px heading padding; the toggle
   stays flush inside it so the two do not stack into a tall heading block. */
.dx-side-group-toggle {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  min-height: 24px;
  padding: 2px 0;
  border: 0;
  border-radius: 8px;
  background: none;
  color: var(--muted, #515154);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.3;
  text-align: left;
  cursor: pointer;
}

.dx-side-group-toggle:hover {
  background: var(--inset, #f5f5f7);
}

.dx-side-group-name {
  min-width: 0;
  overflow-wrap: anywhere;
}

.dx-side-group-caret {
  flex: 0 0 auto;
  color: var(--muted, #515154);
  font-size: 10px;
  line-height: 1;
}

.dx-side-group-list {
  padding-left: 8px;
}

.dx-side-list {
  min-width: 0;
}

.dx-side .dx-side-list > li,
.dx-side .dx-side-group-list > li,
.dx-side .dx-side-groups > li:not(.dx-side-group) {
  border-top: 0;
  min-height: 36px;
  padding: 6px 8px;
  border-radius: 8px;
}

.dx-side .dx-side-list > li:hover,
.dx-side .dx-side-group-list > li:hover,
.dx-side .dx-side-groups > li:not(.dx-side-group):hover {
  background: var(--inset, #f5f5f7);
}

.dx-side .dx-side-list > li.dx-side-row--active,
.dx-side .dx-side-group-list > li.dx-side-row--active,
.dx-side .dx-side-list > li[aria-current="true"],
.dx-side .dx-side-group-list > li[aria-current="true"] {
  background: var(--inset-strong, var(--sidebar-active, #e9e9ee));
  border-radius: 8px;
  color: var(--ink, #1d1d1f);
}

.dx-side-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.dx-side-row--active .dx-side-row-title,
.dx-side-row[aria-current="true"] .dx-side-row-title {
  color: var(--ink, #1d1d1f);
}

.dx-side-list > li:not(.dx-side-row) .session-open {
  font-size: 13px;
  font-weight: 500;
  color: var(--ink, #1d1d1f);
}

.dx-side-list > li:not(.dx-side-row) .session-open .agent-path {
  color: var(--muted, #515154);
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dx-side-row .dx-side-open {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 8px;
  flex: 1 1 auto;
  width: auto;
  min-width: 0;
  min-height: 24px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--ink, #1d1d1f);
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.dx-side-row .dx-side-open:hover {
  text-decoration: none;
}

.dx-side-row .dx-side-row-title {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 500;
  line-height: 1.35;
  color: var(--ink, #1d1d1f);
}

.dx-side-row-sub {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 0 1 auto;
  min-width: 0;
  white-space: nowrap;
}

.dx-side-row .dx-side-row-meta {
  display: block;
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--muted, #515154);
  font-size: 12px;
  line-height: 1.35;
}

.dx-side-status {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
  color: var(--muted, #515154);
  font-size: 12px;
  line-height: 1.35;
  white-space: nowrap;
}

.dx-side-dot {
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--accent, #0066cc);
}

.dx-side-dot--saved {
  background: var(--muted, #515154);
}

.dx-side-row .dx-side-resume {
  position: absolute;
  top: 50%;
  right: 6px;
  transform: translateY(-50%);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  min-height: 32px;
  margin: 0;
  padding: 0 8px;
  border: 1px solid var(--border, #d2d2d7);
  border-radius: 6px;
  background: var(--paper, #ffffff);
  color: var(--ink, #1d1d1f);
  font-size: 12px;
  font-weight: 500;
  line-height: 1.2;
  white-space: nowrap;
  cursor: pointer;
  opacity: 0;
  transition: opacity 120ms ease;
}

.dx-side-row:hover .dx-side-resume,
.dx-side-row:focus-within .dx-side-resume,
.dx-side-resume:focus-visible {
  opacity: 1;
}

.dx-side-row .dx-side-resume:hover {
  background: var(--inset, #f5f5f7);
}

.dx-side-list .resume-button {
  flex: 0 0 auto;
  min-height: 32px;
  padding: 0 8px;
  border-radius: 6px;
  font-size: 12px;
}

.dx-side-groups > li:not(.dx-side-group) .resume-button {
  min-height: 32px;
  font-size: 12px;
  opacity: 0;
}

.dx-side-groups > li:not(.dx-side-group):hover .resume-button,
.dx-side-groups > li:not(.dx-side-group):focus-within .resume-button,
.dx-side-groups > li:not(.dx-side-group) .resume-button:focus-visible {
  opacity: 1;
}

@media (prefers-reduced-motion: reduce) {
  .dx-side-row .dx-side-resume {
    transition: none;
  }
}

.dx-side .dx-side-empty {
  margin-top: 8px;
  font-size: 12px;
  line-height: 1.4;
  color: var(--muted, #515154);
  overflow-wrap: anywhere;
}

.dx-side :focus-visible {
  outline: 3px solid var(--accent, #0066cc);
  outline-offset: 2px;
}

@media (max-width: 860px) {
  .chat-sidebar.dx-side {
    width: 100%;
    max-width: none;
    padding: 6px 8px;
  }

  .dx-side-search-field {
    margin-bottom: 8px;
  }

  .dx-side-groups {
    gap: 8px;
    max-height: 18rem;
    overflow-y: auto;
  }

  .dx-side-row .dx-side-open {
    flex: 1 1 auto;
    width: auto;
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

  function setGroupExpanded(toggle, expanded) {
    if (!toggle || typeof toggle.setAttribute !== "function") return;
    toggle.setAttribute("aria-expanded", expanded ? "true" : "false");
    var controls = typeof toggle.getAttribute === "function" ? toggle.getAttribute("aria-controls") : "";
    var list = controls ? document.getElementById(controls) : null;
    if (!list && typeof toggle.closest === "function") {
      var group = toggle.closest(".dx-side-group");
      list = group && typeof group.querySelector === "function" ? group.querySelector(".dx-side-group-list") : null;
    }
    if (list) list.hidden = !expanded;
    var caret = typeof toggle.querySelector === "function" ? toggle.querySelector(".dx-side-group-caret") : null;
    if (caret) caret.textContent = expanded ? String.fromCharCode(9662) : String.fromCharCode(9656);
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
      if (query.length > 0) {
        var groupToggle = typeof groups[g].querySelector === "function" ? groups[g].querySelector(".dx-side-group-toggle") : null;
        setGroupExpanded(groupToggle, true);
      }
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
    search.addEventListener("keydown", function (event) {
      if (event && event.key === "Escape" && typeof search.value === "string" && search.value.length > 0) {
        search.value = "";
        applyFilter();
      }
    });
  }

  root.addEventListener("click", function (event) {
    var target = event.target;
    var toggle = target && typeof target.closest === "function" ? target.closest(".dx-side-group-toggle") : null;
    if (toggle && root.contains(toggle)) {
      var isExpanded = typeof toggle.getAttribute === "function" ? toggle.getAttribute("aria-expanded") === "true" : true;
      setGroupExpanded(toggle, !isExpanded);
      return;
    }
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
