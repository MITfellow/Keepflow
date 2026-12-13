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
  <button type="button" class="home-suggestion" data-home-action="resume-latest"><svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true" focusable="false"><path d="M2.5 3.5h11v7h-7l-4 3v-10z"/></svg><span class="home-suggestion-label">Continue your latest thread</span></button>
  <button type="button" class="home-suggestion" data-home-action="open-threads"><svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true" focusable="false"><path d="M3 4h10M3 8h10M3 12h6"/></svg><span class="home-suggestion-label">Browse saved threads</span></button>
  <button type="button" class="home-suggestion" data-home-action="open-settings"><svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true" focusable="false"><path d="M2.5 5h11M2.5 11h11"/><circle cx="6" cy="5" r="1.6"/><circle cx="10" cy="11" r="1.6"/></svg><span class="home-suggestion-label">Check connection in Settings</span></button>
</div>`;

const css = `.home-suggestions { display: none; flex-direction: column; }
.chat-main:has(#chat-transcript-empty) .home-suggestions { display: flex; flex-direction: column; }
.home-suggestion { display: flex; align-items: center; gap: 10px; border: 0; border-top: 1px solid var(--border, #d2d2d7); background: none; color: var(--muted, #6e6e73); font: inherit; font-size: 13px; padding: 10px 4px; min-height: 40px; text-align: left; cursor: pointer; }
.home-suggestion svg { flex: 0 0 auto; width: 16px; height: 16px; }
.home-suggestion-label { min-width: 0; overflow-wrap: anywhere; }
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
  function labelNode(btn) {
    if (!btn || typeof btn.querySelector !== "function") return null;
    return btn.querySelector(".home-suggestion-label");
  }
  function setButtonText(btn, text) {
    var label = labelNode(btn);
    if (label) {
      label.textContent = text;
      return;
    }
    btn.textContent = text;
  }
  function setLatestLabel(title) {
    var btn = firstButton(container());
    if (!btn) return;
    if (typeof title !== "string" || title.trim().length === 0) {
      setButtonText(btn, DEFAULT_LABEL);
      return;
    }
    setButtonText(btn, "Continue: " + title.trim().slice(0, MAX_TITLE_CHARS));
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
