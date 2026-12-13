/**
 * UI fragment: threads-search.
 *
 * A search box that filters the already-rendered thread rows in the
 * shell (see ui.ts `loadSessions()`: `#sessions-list` in the Threads
 * tab and `#sidebar-sessions-list` in the chat sidebar) by title,
 * project path, and agent entry. Filtering is client-side over the
 * `/v1/sessions` data the integrator has already fetched and cached
 * on `window.dxThreadsCache`; this fragment makes no network calls
 * and never re-renders rows, so each row's existing click handlers
 * (open transcript / resume in chat) stay attached. Matching rows
 * stay visible; non-matching `<li>` rows get the `hidden` property.
 *
 * Integrator contract
 * -------------------
 * Inbound (the integrator provides):
 * - `window.dxThreadsCache`: array of
 *   `{ id, title, projectPath, agentEntry, status }` (all strings),
 *   in the same order the rows were rendered. Refreshed whenever
 *   `/v1/sessions` is re-fetched. Optional but recommended: set
 *   `data-thread-id` (the thread id) on each rendered `<li>` or its
 *   `.session-open` button so rows resolve to cache entries exactly.
 *   Without it, rows are resolved by rendered title text, then by
 *   row position. If the cache is absent entirely, rows are matched
 *   against their own rendered text (title + meta line) instead.
 *
 * Outbound (this fragment provides):
 * - `window.dxThreadsSearch`: `{ apply, clear, focus }`.
 *   `apply()` re-runs the current query against the rendered rows
 *   (call after re-rendering the lists, though a MutationObserver
 *   on both lists also re-applies automatically). `clear()` empties
 *   the input and re-applies immediately. `focus()` focuses the
 *   input and selects its text.
 * - `window.dxThreadsSearchApply`: alias for `apply()`.
 *
 * Search semantics: case-insensitive; the query is split on
 * whitespace and every term must appear in the combined
 * title + projectPath + agentEntry text of one thread.
 *
 * Keyboard: Ctrl/Cmd+K focuses the search input (ignored while the
 * user is typing in any other input, textarea, select, or editable
 * element, so the chat composer keeps its own shortcuts). Escape
 * inside the search input clears the query; Escape again (empty
 * input) blurs it. Input events are debounced by 120 ms; clear,
 * Escape, and `apply()` run immediately.
 *
 * All dynamic text (count line, empty state) is written with
 * textContent only. No dependencies.
 */

/** Shape of one entry in the integrator-provided `window.dxThreadsCache`. */
export interface DxThreadCacheEntry {
  id: string;
  title: string;
  projectPath: string;
  agentEntry: string;
  status: string;
}

/** Shape every UI fragment in this folder must export. */
export interface UiFragment {
  id: string;
  html: string;
  css: string;
  js: string;
}

const THREADS_SEARCH_HTML = `<div class="threads-search" data-threads-search>
  <div class="threads-search-field">
    <label class="threads-search-label" for="threads-search-input">Search threads</label>
    <input id="threads-search-input" class="threads-search-input" type="search" maxlength="200" placeholder="Search by title, project, or agent" autocomplete="off" spellcheck="false" aria-describedby="threads-search-count threads-search-hint" aria-keyshortcuts="Control+K Meta+K">
    <button id="threads-search-clear" class="threads-search-clear" type="button" hidden>Clear</button>
  </div>
  <p id="threads-search-count" class="threads-search-count" role="status" aria-live="polite">No threads loaded yet.</p>
  <p id="threads-search-hint" class="threads-search-hint">Press Ctrl+K (Cmd+K on Mac) to search. Esc clears.</p>
  <p id="threads-search-empty" class="threads-search-empty" role="status" hidden></p>
</div>`;

const THREADS_SEARCH_CSS = `.threads-search { margin: 0 0 12px; }
.threads-search .threads-search-field { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.threads-search .threads-search-label { flex: 1 1 100%; font-size: 12px; font-weight: 600; line-height: 1.35; }
.threads-search .threads-search-input {
  box-sizing: border-box;
  flex: 1 1 12rem;
  min-width: 0;
  height: 36px;
  min-height: 36px;
  padding: 0 10px;
  border: 1px solid var(--border, #d2d2d7);
  border-radius: 8px;
  background: var(--inset, #f5f5f7);
  color: var(--ink, #1d1d1f);
  font-family: inherit;
  font-size: 13px;
  line-height: 1.4;
}
.threads-search .threads-search-input:focus-visible { outline: 3px solid var(--accent, #0066cc); outline-offset: 2px; }
.threads-search .threads-search-clear {
  box-sizing: border-box;
  height: 36px;
  min-height: 36px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--ink, #1d1d1f);
  font-family: inherit;
  font-size: 12.5px;
  line-height: 1.4;
  cursor: pointer;
}
.threads-search .threads-search-clear:hover { background: var(--inset, #f5f5f7); }
.threads-search .threads-search-clear:focus-visible { outline: 3px solid var(--accent, #0066cc); outline-offset: 2px; }
.threads-search .threads-search-count { margin: 6px 0 0; color: var(--muted, #515154); font-size: 12px; line-height: 1.4; }
.threads-search .threads-search-hint { margin: 2px 0 0; color: var(--muted, #515154); font-size: 12px; line-height: 1.4; }
.threads-search .threads-search-empty { margin: 0; padding: 8px 0; color: var(--muted, #515154); font-size: 12.5px; line-height: 1.4; }
.threads-search [hidden] { display: none !important; }
/* Threads tab rows (ui.ts renders #sessions-list; this fragment styles it).
   Reference language: quiet hairline-separated rows, title first, one-line
   truncation, Resume as a quiet secondary action at the row end. */
#tab-threads .panel { border: 0; background: transparent; padding: 4px 0 0; }
#tab-threads h2 { font-size: 1.125rem; letter-spacing: -0.01em; margin: 0 0 4px; }
#tab-threads #sessions-state { margin: 0 0 12px; color: var(--muted, #515154); font-size: 12.5px; line-height: 1.4; }
#tab-threads .threads-search { margin: 0 0 6px; }
#tab-threads .threads-search .threads-search-label {
  position: absolute; width: 1px; height: 1px; overflow: hidden;
  clip: rect(0 0 0 0); clip-path: inset(50%); white-space: nowrap;
}
#tab-threads .threads-search .threads-search-input {
  height: 36px; min-height: 36px; border-radius: 10px; font-size: 13.5px;
  background: var(--paper, #ffffff);
}
#tab-threads .threads-search .threads-search-count { margin: 8px 0 0; }
#tab-threads .threads-search .threads-search-hint { margin: 1px 0 0; font-size: 12px; }
#tab-threads .threads-search .threads-search-empty {
  margin: 10px 0 0; padding: 16px 12px; border-radius: 10px; text-align: center;
}
#tab-threads #sessions-list li {
  display: flex; align-items: center; gap: 10px;
  padding: 8px 10px; border-top: 1px solid var(--border, #d2d2d7); border-radius: 10px;
}
#tab-threads #sessions-list li:first-child { border-top: 0; }
#tab-threads #sessions-list li:hover { background: var(--inset, #f5f5f7); }
#tab-threads .session-open {
  flex: 1 1 auto; min-width: 0; min-height: 44px; padding: 2px 0;
  font-size: 14px; line-height: 1.35; font-weight: 500;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
#tab-threads .session-open:hover { text-decoration: none; }
#tab-threads .session-open .agent-path {
  margin-top: 1px; font-size: 12.5px; font-weight: 400; line-height: 1.35;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
#tab-threads .session-open:focus-visible,
#tab-threads .resume-button:focus-visible { outline: 3px solid var(--accent, #0066cc); outline-offset: 2px; }
#tab-threads .resume-button {
  flex: 0 0 auto; margin-top: 0; min-height: 32px; padding: 0 12px;
  border: 1px solid var(--border, #d2d2d7); border-radius: 999px;
  background: var(--paper, #ffffff); color: var(--ink, #1d1d1f);
  font-size: 12.5px; font-weight: 500; white-space: nowrap;
}
#tab-threads .resume-button:hover { background: var(--inset, #f5f5f7); }
#tab-threads #session-transcript { margin-top: 14px; border-top: 1px solid var(--border, #d2d2d7); padding-top: 10px; }
#tab-threads #session-transcript-note,
#tab-threads #session-transcript-state { color: var(--muted, #515154); font-size: 12.5px; line-height: 1.4; }
@media (max-width: 560px) {
  #tab-threads #sessions-list li { flex-wrap: wrap; }
  #tab-threads .session-open { flex: 1 1 100%; }
  #tab-threads .resume-button { width: 100%; min-height: 44px; }
}`;

// Vanilla browser JS in an IIFE, following the ui.ts APP_JS style:
// string concatenation only (no template literals), so this file can
// embed it in a template string safely. Exposes window.dxThreadsSearch
// and reads window.dxThreadsCache; see the header comment.
const THREADS_SEARCH_JS = `(function () {
  "use strict";
  if (window.dxThreadsSearch && window.dxThreadsSearch.__v === 1) return;

  var DEBOUNCE_MS = 120;
  var INPUT_ID = "threads-search-input";
  var CLEAR_ID = "threads-search-clear";
  var COUNT_ID = "threads-search-count";
  var EMPTY_ID = "threads-search-empty";
  var LIST_IDS = ["sessions-list", "sidebar-sessions-list"];

  var timer = null;
  var applying = false;
  var installed = false;

  function byId(id) {
    return document.getElementById(id);
  }

  function inputEl() {
    return byId(INPUT_ID);
  }

  function cacheEntries() {
    var cache = window.dxThreadsCache;
    return Array.isArray(cache) ? cache : null;
  }

  function textField(entry, key) {
    return entry && typeof entry[key] === "string" ? entry[key] : "";
  }

  function haystackFor(entry, row) {
    if (entry) {
      return (
        textField(entry, "title") + " " +
        textField(entry, "projectPath") + " " +
        textField(entry, "agentEntry")
      ).toLowerCase();
    }
    return row && typeof row.textContent === "string" ? row.textContent.toLowerCase() : "";
  }

  function queryTerms(raw) {
    var terms = [];
    var current = "";
    var value = typeof raw === "string" ? raw : "";
    for (var i = 0; i < value.length; i += 1) {
      var ch = value.charAt(i);
      if (ch === " " || ch === String.fromCharCode(9) || ch === String.fromCharCode(10) || ch === String.fromCharCode(13)) {
        if (current.length > 0) { terms.push(current.toLowerCase()); current = ""; }
      } else {
        current += ch;
      }
    }
    if (current.length > 0) terms.push(current.toLowerCase());
    return terms;
  }

  function matchesAll(haystack, terms) {
    for (var i = 0; i < terms.length; i += 1) {
      if (haystack.indexOf(terms[i]) < 0) return false;
    }
    return true;
  }

  function rowThreadId(row) {
    var direct = row.getAttribute("data-thread-id") || row.getAttribute("data-session-id") || row.getAttribute("data-id");
    if (direct) return direct;
    var el = row.querySelector("[data-thread-id],[data-session-id],[data-id]");
    if (!el) return "";
    return el.getAttribute("data-thread-id") || el.getAttribute("data-session-id") || el.getAttribute("data-id") || "";
  }

  function rowTitle(row) {
    var button = row.querySelector(".session-open") || row.querySelector("button");
    if (!button) return "";
    for (var i = 0; i < button.childNodes.length; i += 1) {
      var node = button.childNodes[i];
      if (node && node.nodeType === 3 && typeof node.nodeValue === "string") {
        return node.nodeValue.trim();
      }
    }
    return typeof button.textContent === "string" ? button.textContent.trim() : "";
  }

  function resolveEntry(row, index, entries, used) {
    if (!entries) return null;
    var i;
    var id = rowThreadId(row);
    if (id) {
      for (i = 0; i < entries.length; i += 1) {
        if (entries[i] && entries[i].id === id) { used.push(i); return entries[i]; }
      }
      return null;
    }
    var title = rowTitle(row);
    if (title) {
      var wanted = title === "(untitled)" ? "" : title;
      for (i = 0; i < entries.length; i += 1) {
        if (used.indexOf(i) >= 0) continue;
        if (entries[i] && textField(entries[i], "title").trim() === wanted) {
          used.push(i);
          return entries[i];
        }
      }
    }
    if (index >= 0 && index < entries.length && used.indexOf(index) < 0) {
      used.push(index);
      return entries[index];
    }
    return null;
  }

  function ensureObserved(list) {
    if (!list || list.__dxThreadsSearchObserved) return;
    if (typeof MutationObserver === "undefined") return;
    list.__dxThreadsSearchObserved = true;
    var observer = new MutationObserver(function () {
      if (!applying) applyFilter();
    });
    observer.observe(list, { childList: true });
  }

  function updateClearButton(input) {
    var clearButton = byId(CLEAR_ID);
    if (clearButton) clearButton.hidden = !input || input.value.length === 0;
  }

  function applyFilter() {
    if (applying) return;
    applying = true;
    try {
      var input = inputEl();
      var raw = input ? input.value : "";
      var terms = queryTerms(raw);
      var entries = cacheEntries();
      var sawList = false;
      var primaryTotal = 0;
      var primaryVisible = 0;

      LIST_IDS.forEach(function (listId) {
        var list = byId(listId);
        if (!list) return;
        ensureObserved(list);
        var used = [];
        var totalHere = 0;
        var visibleHere = 0;
        var rowIndex = 0;
        var rows = list.children;
        if (listId === "sidebar-sessions-list") {
          var groupedRows = list.querySelectorAll(".dx-side-row");
          if (groupedRows.length > 0) rows = groupedRows;
        }
        for (var r = 0; r < rows.length; r += 1) {
          var row = rows[r];
          if (!row || row.tagName !== "LI") continue;
          var entry = resolveEntry(row, rowIndex, entries, used);
          rowIndex += 1;
          totalHere += 1;
          var matched = matchesAll(haystackFor(entry, row), terms);
          row.hidden = !matched;
          if (matched) visibleHere += 1;
        }
        if (listId === "sidebar-sessions-list") {
          var groups = list.querySelectorAll(".dx-side-group");
          for (var g = 0; g < groups.length; g += 1) {
            var groupRows = groups[g].querySelectorAll(".dx-side-row");
            var anyVisible = false;
            for (var k = 0; k < groupRows.length; k += 1) {
              if (!groupRows[k].hidden) { anyVisible = true; break; }
            }
            groups[g].hidden = terms.length > 0 && !anyVisible;
          }
        }
        if (!sawList) {
          sawList = true;
          primaryTotal = totalHere;
          primaryVisible = visibleHere;
        }
      });

      var total = primaryTotal;
      var visible = primaryVisible;
      if (!sawList && entries) {
        total = entries.length;
        visible = 0;
        entries.forEach(function (entry) {
          if (matchesAll(haystackFor(entry, null), terms)) visible += 1;
        });
      }

      updateClearButton(input);

      var countEl = byId(COUNT_ID);
      if (countEl) {
        if (total === 0) {
          countEl.textContent = "No threads loaded yet.";
        } else if (terms.length === 0) {
          countEl.textContent = total === 1 ? "1 thread" : total + " threads";
        } else {
          countEl.textContent =
            "Showing " + visible + " of " + total + (total === 1 ? " thread" : " threads");
        }
      }

      var emptyEl = byId(EMPTY_ID);
      if (emptyEl) {
        if (terms.length > 0 && total > 0 && visible === 0) {
          emptyEl.textContent =
            "No threads match \\"" + raw.trim() + "\\". Clear the search to see all threads.";
          emptyEl.hidden = false;
        } else {
          emptyEl.textContent = "";
          emptyEl.hidden = true;
        }
      }
    } finally {
      applying = false;
    }
  }

  function cancelPending() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function clearSearch(focusAfter) {
    cancelPending();
    var input = inputEl();
    if (input) input.value = "";
    applyFilter();
    if (focusAfter && input && typeof input.focus === "function") input.focus();
  }

  function focusSearch() {
    var input = inputEl();
    if (!input) return;
    if (typeof input.focus === "function") input.focus();
    if (typeof input.select === "function") {
      try { input.select(); } catch (err) { /* selection unsupported */ }
    }
  }

  function onInput() {
    updateClearButton(inputEl());
    cancelPending();
    timer = setTimeout(function () {
      timer = null;
      applyFilter();
    }, DEBOUNCE_MS);
  }

  function onInputKeydown(event) {
    if (!event || event.key !== "Escape") return;
    var input = inputEl();
    if (input && input.value.length > 0) {
      event.preventDefault();
      clearSearch(false);
    } else if (input && typeof input.blur === "function") {
      input.blur();
    }
  }

  function isTypingTarget(target) {
    if (!target) return false;
    var tag = target.tagName ? String(target.tagName).toUpperCase() : "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    return target.isContentEditable === true;
  }

  function onDocumentKeydown(event) {
    if (!event || event.repeat) return;
    if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
    if (typeof event.key !== "string" || event.key.toLowerCase() !== "k") return;
    var input = inputEl();
    if (!input) return;
    if (isTypingTarget(event.target) && event.target !== input) return;
    event.preventDefault();
    focusSearch();
  }

  function init() {
    if (installed) return;
    var input = inputEl();
    if (!input) return;
    installed = true;
    input.addEventListener("input", onInput);
    input.addEventListener("keydown", onInputKeydown);
    var clearButton = byId(CLEAR_ID);
    if (clearButton) {
      clearButton.addEventListener("click", function () {
        clearSearch(true);
      });
    }
    document.addEventListener("keydown", onDocumentKeydown);
    LIST_IDS.forEach(function (listId) {
      var list = byId(listId);
      if (list) ensureObserved(list);
    });
    applyFilter();
  }

  window.dxThreadsSearch = {
    __v: 1,
    apply: applyFilter,
    clear: function () { clearSearch(true); },
    focus: focusSearch,
  };
  window.dxThreadsSearchApply = applyFilter;

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();`;

export const FRAGMENT: UiFragment = {
  id: "threads-search",
  html: THREADS_SEARCH_HTML,
  css: THREADS_SEARCH_CSS,
  js: THREADS_SEARCH_JS,
};
