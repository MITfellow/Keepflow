/**
 * UI fragment: home-suggestions
 *
 * Codex Home suggestion rows (real actions only; no fake/generated
 * suggestions). Rows sit under the composer and are visible only
 * while the home empty state is shown.
 *
 * COORDINATOR (required integration step in src/ui.ts):
 * Remove the static duplicate block currently in ui.ts (the
 * .home-suggestions div with ids home-resume-latest,
 * home-open-threads, home-open-settings, around ui.ts:143-147, plus
 * its inline CSS around ui.ts:530-533 and its per-button listeners
 * around ui.ts:2408-2418) and use this fragment's html/css/js
 * instead. Keeping both would render duplicate rows and double-
 * handle clicks. After adopting this fragment, ui.ts should listen
 * for the "dx-home-action" document event (detail.action is
 * "resume-latest" | "open-threads" | "open-settings") and call
 * window.dxHomeSetLatestLabel(titleOrNull) to refresh the first row.
 *
 * Browser contract (installed by FRAGMENT.js):
 *   - Clicking a row dispatches document CustomEvent
 *     "dx-home-action" { bubbles: true, detail: { action } } where
 *     action is the row's data-home-action value.
 *   - window.dxHomeSetLatestLabel(title|null): sets the first row's
 *     textContent to "Continue: <title>" (title trimmed, truncated
 *     to 60 chars) or back to the default label when title is null,
 *     empty, whitespace-only, or not a string.
 *
 * No dependencies. All dynamic text goes through textContent.
 */

const html = `<div class="home-suggestions" id="home-suggestions-fragment">
  <button type="button" class="home-suggestion" data-home-action="resume-latest">Continue your latest thread</button>
  <button type="button" class="home-suggestion" data-home-action="open-threads">Browse saved threads</button>
  <button type="button" class="home-suggestion" data-home-action="open-settings">Check connection in Settings</button>
</div>`;

const css = `.home-suggestions { display: none; flex-direction: column; }
.chat-main:has(#chat-transcript-empty) .home-suggestions { display: flex; flex-direction: column; }
.home-suggestion { border: 0; border-top: 1px solid var(--border, #d2d2d7); background: none; color: var(--muted, #6e6e73); font: inherit; font-size: 13px; padding: 10px 4px; min-height: 40px; text-align: left; cursor: pointer; }
.home-suggestion:hover { color: var(--ink, #1d1d1f); background: var(--inset, #f5f5f7); }
.home-suggestion:focus-visible { outline: 3px solid var(--accent, #0066cc); outline-offset: 2px; }
`;

const js = `(function () {
  "use strict";
  var DEFAULT_LABEL = "Continue your latest thread";
  var MAX_TITLE_CHARS = 60;
  function container() {
    return document.getElementById("home-suggestions-fragment");
  }
  function firstButton(root) {
    if (!root || typeof root.querySelector !== "function") return null;
    var btn = root.querySelector('[data-home-action="resume-latest"]');
    if (!btn) btn = root.querySelector("button");
    return btn || null;
  }
  function setLatestLabel(title) {
    var btn = firstButton(container());
    if (!btn) return;
    if (typeof title !== "string" || title.trim().length === 0) {
      btn.textContent = DEFAULT_LABEL;
      return;
    }
    btn.textContent = "Continue: " + title.trim().slice(0, MAX_TITLE_CHARS);
  }
  function onClick(event) {
    var root = (event && event.currentTarget) || container();
    var node = event ? event.target : null;
    while (node && node !== root) {
      if (node.getAttribute && typeof node.getAttribute === "function") {
        var action = node.getAttribute("data-home-action");
        if (action) {
          document.dispatchEvent(new CustomEvent("dx-home-action", { bubbles: true, detail: { action: action } }));
          return;
        }
      }
      node = node.parentNode;
    }
  }
  function bind() {
    var root = container();
    if (!root || typeof root.addEventListener !== "function") return;
    if (root.getAttribute && root.getAttribute("data-dx-home-bound") === "true") return;
    if (root.setAttribute) root.setAttribute("data-dx-home-bound", "true");
    root.addEventListener("click", onClick);
  }
  window.dxHomeSetLatestLabel = setLatestLabel;
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bind);
  } else {
    bind();
  }
})();
`;

export const FRAGMENT = {
  id: "home-suggestions",
  html,
  css,
  js,
} as const;
