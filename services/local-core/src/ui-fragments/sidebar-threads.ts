/**
 * UI fragment: Codex Home sidebar — projects and chats.
 *
 * Layout matches the reference Home screen: a "Projects" section whose
 * project rows are collapsed by default (outline folder icon + name,
 * no counts, no chevrons) and a "Chats" section whose rows are the chat
 * title only. Group expansion reveals thread titles; those rows open the
 * saved transcript on the Threads tab.
 *
 * Host ids reused unchanged by APP_JS in ui.ts:
 *   #chat-list-state, #chat-list,
 *   #sidebar-sessions-state, #sidebar-sessions-list (the groups <ul>)
 * Fragment ids: #dx-side, #dx-side-open-heading, #dx-side-threads-heading.
 *
 * No template literals, ${} or backslashes in the script (the fragment
 * script is itself spliced into APP_JS, a template string in ui.ts).
 */

export const html = `<aside class="chat-sidebar dx-side" id="dx-side" aria-label="Projects and chats">
  <section class="dx-side-section" aria-labelledby="dx-side-threads-heading">
    <h3 id="dx-side-threads-heading" class="transcript-title dx-side-heading">Projects</h3>
    <p id="sidebar-sessions-state" class="dx-side-state" role="status" aria-live="polite">No projects</p>
    <ul id="sidebar-sessions-list" class="agent-list dx-side-groups"></ul>
  </section>
  <section class="dx-side-section" aria-labelledby="dx-side-open-heading">
    <h3 id="dx-side-open-heading" class="transcript-title dx-side-heading">Chats</h3>
    <p id="chat-list-state" class="dx-side-state" role="status" aria-live="polite">No chats</p>
    <ul id="chat-list" class="agent-list dx-side-list"></ul>
  </section>
</aside>`;

export const css = `/* Codex Home density: 30-32px rows, 13px labels, hairline-free
   sections. The frame column owns the sidebar background, so the aside
   stays transparent. */
.chat-sidebar.dx-side {
  width: 100%;
  max-width: none;
  min-width: 0;
  background: transparent;
  padding: 4px 8px 8px;
}

.dx-side-section {
  min-width: 0;
}

.dx-side .dx-side-heading {
  font-size: 12px;
  font-weight: 500;
  line-height: 1.3;
  color: var(--muted, #515154);
  margin: 0;
  padding: 10px 8px 4px;
  overflow-wrap: anywhere;
}

.dx-side .dx-side-state {
  color: var(--muted, #515154);
  font-size: 13px;
  line-height: 1.4;
  margin: 0;
  padding: 0 8px 4px;
  overflow-wrap: anywhere;
}

.dx-side .dx-side-state:empty {
  display: none;
}

.dx-side-groups {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.dx-side .dx-side-group {
  min-width: 0;
  list-style: none;
}

.dx-side-group[hidden],
.dx-side-group-list[hidden] {
  display: none !important;
}

.dx-side .dx-side-group-label {
  margin: 0;
  font-size: 13px;
  font-weight: 500;
  line-height: 1.3;
}

.dx-side-group-toggle {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 32px;
  padding: 0 8px;
  border: 0;
  border-radius: 8px;
  background: none;
  color: var(--ink, #1d1d1f);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  text-align: left;
  cursor: pointer;
}

.dx-side-group-toggle:hover {
  background: var(--inset, #f5f5f7);
}

.dx-side-folder {
  position: relative;
  width: 16px;
  height: 16px;
  flex: 0 0 auto;
  color: var(--muted, #515154);
}

.dx-side-folder::before {
  content: "";
  position: absolute;
  left: 1.5px;
  top: 4.5px;
  width: 12px;
  height: 9px;
  border: 1.4px solid currentColor;
  border-radius: 2px;
}

.dx-side-folder::after {
  content: "";
  position: absolute;
  left: 2.5px;
  top: 2.5px;
  width: 6px;
  height: 3px;
  border: 1.4px solid currentColor;
  border-bottom: 0;
  border-radius: 2px 2px 0 0;
}

.dx-side-group-list {
  margin: 0;
  padding: 0 0 2px 18px;
  list-style: none;
}

.dx-side-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.dx-side-list li,
.dx-side-groups li {
  list-style: none;
}

.dx-side-row {
  display: flex;
  align-items: center;
  min-width: 0;
  border-radius: 8px;
}

.dx-side-row:hover {
  background: var(--inset, #f5f5f7);
}

.dx-side-row .dx-side-open,
.dx-side-list .session-open {
  flex: 1 1 auto;
  display: block;
  width: 100%;
  min-width: 0;
  min-height: 30px;
  padding: 0 8px;
  border: 0;
  border-radius: 8px;
  background: none;
  color: var(--ink, #1d1d1f);
  font: inherit;
  font-size: 13px;
  font-weight: 400;
  line-height: 1.35;
  text-align: left;
  cursor: pointer;
}

.dx-side-group-list .dx-side-row .dx-side-open {
  color: var(--muted, #515154);
}

.dx-side-group-list .dx-side-row .dx-side-open:hover {
  color: var(--ink, #1d1d1f);
}

.dx-side-row-title {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dx-side-row--active {
  background: var(--inset, #f5f5f7);
}

.dx-side .session-open:focus-visible,
.dx-side .dx-side-group-toggle:focus-visible {
  outline: 3px solid var(--accent, #0066cc);
  outline-offset: -2px;
}
`;

export const js = `"use strict";
(function () {
  var root = document.getElementById("dx-side");
  if (!root) return;

  root.addEventListener("click", function (event) {
    var target = event && event.target;
    if (!target || typeof target.closest !== "function") return;
    var toggle = target.closest(".dx-side-group-toggle");
    if (!toggle) return;
    var expanded = toggle.getAttribute("aria-expanded") === "true";
    toggle.setAttribute("aria-expanded", expanded ? "false" : "true");
    var listId = toggle.getAttribute("aria-controls");
    var list = listId ? document.getElementById(listId) : null;
    if (list) list.hidden = expanded;
  });
})();`;

export const FRAGMENT = { id: "sidebar-threads", html, css, js } as const;
