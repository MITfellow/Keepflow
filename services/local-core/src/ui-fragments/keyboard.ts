/**
 * Keyboard shortcuts fragment (docs/design/desktop-interactions.md §6,
 * plus §1.5 approval keys, §2.1 Enter rule and §2.10 history recall).
 *
 * Composer ids verified in services/local-core/src/ui.ts: form#chat-form
 * (:84), textarea#chat-input (:87), submit button#chat-send (:115), and
 * #chat-queue shown instead of Send while a chat is busy. Legacy approval
 * cards in ui.ts use .approval-card; the new desktop card uses
 * .dx-approval-card — both are matched. The task brief overrides §6 in
 * two places and wins: Cmd/Ctrl+Shift+O = new chat (dispatches
 * dx-new-chat) and Cmd/Ctrl+K = focus search, or the composer.
 *
 * Browser JS is a template-string constant like APP_JS in ui.ts, so it
 * is kept free of backticks, ${} and backslash escapes on purpose. It
 * reads window.dxComposerHistory (maintained by the composer fragment;
 * sent text is also recorded here, de-duplicated, so recall works with
 * the parts that exist today). No dependencies. A11Y-04/A11Y-09: the
 * first keydown check stands down when an earlier (nearer-target)
 * handler already preventDefaulted the key, and while the shortcuts
 * dialog is open Tab/Shift+Tab are trapped inside its panel.
 */

export const FRAGMENT = {
  id: "keyboard",
  html: `<div id="dx-keyboard-dialog" class="dx-keyboard-dialog" hidden>
  <div class="dx-keyboard-panel" role="dialog" aria-modal="true" aria-labelledby="dx-keyboard-dialog-title" tabindex="-1">
    <h2 id="dx-keyboard-dialog-title" class="dx-keyboard-title">Keyboard shortcuts</h2>
    <dl class="dx-keyboard-list">
      <div>
        <dt><kbd>Ctrl</kbd>+<kbd>Enter</kbd></dt>
        <dd>Send the message (<kbd>⌘</kbd>+<kbd>Enter</kbd> on a Mac). Enter alone starts a new line. While a run is going, this queues the message.</dd>
      </div>
      <div>
        <dt><kbd>Ctrl</kbd>+<kbd>K</kbd></dt>
        <dd>Focus the search box, or the message box if there is no search box (<kbd>⌘</kbd>+<kbd>K</kbd> on a Mac).</dd>
      </div>
      <div>
        <dt><kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>O</kbd></dt>
        <dd>Start a new chat (<kbd>⌘</kbd>+<kbd>Shift</kbd>+<kbd>O</kbd> on a Mac).</dd>
      </div>
      <div>
        <dt><kbd>?</kbd></dt>
        <dd>Show these shortcuts. Works when you are not typing in a box.</dd>
      </div>
      <div>
        <dt><kbd>Esc</kbd></dt>
        <dd>Close a dialog or menu. If nothing is open, leave the box you are typing in.</dd>
      </div>
      <div>
        <dt><kbd>Y</kbd> <kbd>N</kbd> <kbd>T</kbd> <kbd>P</kbd></dt>
        <dd>On an approval card: <kbd>Y</kbd> approve once, <kbd>N</kbd> deny, <kbd>T</kbd> approve for this task, <kbd>P</kbd> approve for this project. These keys do nothing while you are typing.</dd>
      </div>
      <div>
        <dt><kbd>↑</kbd></dt>
        <dd>In an empty message box, bring back your last sent message.</dd>
      </div>
    </dl>
    <button type="button" id="dx-keyboard-dialog-close" class="dx-keyboard-close">Close</button>
  </div>
</div>`,
  css: `.dx-keyboard-dialog {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
  background: rgb(0 0 0 / 45%);
}

.dx-keyboard-dialog[hidden] { display: none !important; }

.dx-keyboard-panel {
  background: var(--paper, #ffffff);
  color: var(--ink, #1d1d1f);
  border: 1px solid var(--border-strong, #86868b);
  border-radius: 12px;
  padding: 1.25rem;
  width: 100%;
  max-width: 32rem;
  max-height: calc(100vh - 2rem);
  overflow-y: auto;
}

.dx-keyboard-title { margin: 0 0 1rem; }

.dx-keyboard-list {
  display: grid;
  gap: 0.625rem;
  margin: 0 0 1.25rem;
}

.dx-keyboard-list div {
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem 1rem;
}

.dx-keyboard-list dt { font-weight: 600; min-width: 9rem; }
.dx-keyboard-list dd { margin: 0; flex: 1 1 14rem; overflow-wrap: anywhere; }

.dx-keyboard-panel kbd {
  background: var(--inset, #f5f5f7);
  border: 1px solid var(--border, #d2d2d7);
  border-radius: 6px;
  padding: 0.125rem 0.375rem;
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.875rem;
  white-space: nowrap;
}

.dx-keyboard-close {
  min-height: 44px;
  padding: 0.5rem 1rem;
  border-radius: 10px;
  border: 1px solid var(--ink, #1d1d1f);
  background: var(--paper, #ffffff);
  color: var(--ink, #1d1d1f);
  font: inherit;
  cursor: pointer;
}

.dx-keyboard-close:hover { background: var(--inset, #f5f5f7); }

.dx-keyboard-close:focus-visible { outline: 3px solid var(--accent, #0066cc); outline-offset: 2px; }

.home-suggestion:focus-visible { outline: 3px solid var(--accent, #0066cc); outline-offset: 2px; }

/* Exact-UI pass (W1-6): proper modal sheet — grouped hairline rows,
   keycap chips, quiet secondary Close. Markup/focus trap unchanged. */
.dx-keyboard-panel { border-radius: 16px; border-color: var(--border, #d2d2d7); padding: 20px 22px; box-shadow: 0 12px 40px rgb(0 0 0 / 18%); }
.dx-keyboard-title { font-size: 15px; font-weight: 600; margin: 0 0 6px; }
.dx-keyboard-list { gap: 0; margin: 0 0 16px; }
.dx-keyboard-list div { padding: 9px 0; border-top: 1px solid var(--border, #d2d2d7); align-items: baseline; }
.dx-keyboard-list div:first-child { border-top: 0; }
.dx-keyboard-list dt { font-size: 13.5px; font-weight: 500; }
.dx-keyboard-list dd { font-size: 13.5px; line-height: 1.45; color: var(--muted, #515154); }
.dx-keyboard-panel kbd {
  border-radius: 6px; box-shadow: 0 1px 0 var(--border, #d2d2d7);
  font-size: 12px; padding: 2px 6px; background: var(--inset, #f5f5f7);
}
.dx-keyboard-close { border-color: var(--border, #d2d2d7); font-size: 13.5px; font-weight: 500; }
@media (max-width: 560px) {
  .dx-keyboard-list dt { min-width: 0; flex: 1 1 100%; }
  .dx-keyboard-close { width: 100%; }
}
`,
  js: `"use strict";
(function () {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  if (window.__dxKeyboardInstalled) return;
  window.__dxKeyboardInstalled = true;

  var DIALOG_ID = "dx-keyboard-dialog";
  var CLOSE_ID = "dx-keyboard-dialog-close";
  var lastFocusBeforeDialog = null;

  function byId(id) {
    return document.getElementById(id);
  }

  function composerInput() {
    var el = byId("chat-input");
    if (el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT")) return el;
    return document.querySelector("textarea[data-dx-composer], .dx-composer textarea, #dx-composer-input, textarea.dx-composer-input");
  }

  function isTypingTarget(target) {
    var node = target;
    if (!node || typeof node !== "object") return false;
    if (node.nodeType !== 1) node = node.parentElement || null;
    if (!node || typeof node.tagName !== "string") return false;
    if (node.isContentEditable) return true;
    var tag = node.tagName.toLowerCase();
    if (tag === "textarea" || tag === "select") return true;
    if (tag === "input") {
      var type = String(node.type || "text").toLowerCase();
      return type !== "button" && type !== "submit" && type !== "checkbox" && type !== "radio" && type !== "file" && type !== "range" && type !== "color" && type !== "image" && type !== "reset";
    }
    return false;
  }

  function isShown(el) {
    if (!el || el.hidden) return false;
    if (el.classList && el.classList.contains("hidden")) return false;
    if (typeof el.closest === "function" && el.closest("[hidden]")) return false;
    return true;
  }

  function isVisiblyShown(el) {
    if (!isShown(el)) return false;
    // isShown misses CSS-only hiding (display:none on the element or an
    // ancestor, e.g. a collapsed sidebar or a tab panel hidden by class).
    // Fall back to isShown when computed style is unavailable (stubs).
    if (typeof window.getComputedStyle !== "function") return true;
    var node = el;
    var depth = 0;
    while (node && depth < 20) {
      var style = null;
      try { style = window.getComputedStyle(node); } catch (err) { return true; }
      if (style && (style.display === "none" || style.visibility === "hidden")) return false;
      var parent = node.parentElement || null;
      if (!parent || parent === node) break;
      node = parent;
      depth += 1;
    }
    return true;
  }

  function focusEl(el) {
    if (el && typeof el.focus === "function") {
      try { el.focus(); } catch (err) { /* not focusable */ }
    }
  }

  function dialogEl() {
    return byId(DIALOG_ID);
  }

  function dialogOpen() {
    var d = dialogEl();
    return Boolean(d && !d.hidden);
  }

  function openShortcuts() {
    var d = dialogEl();
    if (!d || !d.hidden) return;
    var active = document.activeElement;
    lastFocusBeforeDialog = active && active !== document.body ? active : null;
    d.hidden = false;
    var closeBtn = byId(CLOSE_ID);
    if (closeBtn) { focusEl(closeBtn); return; }
    focusEl(d.querySelector('[role="dialog"]'));
  }

  function closeShortcuts() {
    var d = dialogEl();
    if (!d || d.hidden) return;
    d.hidden = true;
    var restore = lastFocusBeforeDialog;
    lastFocusBeforeDialog = null;
    if (restore && document.contains(restore)) focusEl(restore);
  }

  function dialogPanel() {
    var d = dialogEl();
    if (!d) return null;
    var panel = null;
    try {
      if (typeof d.querySelector === "function") panel = d.querySelector('[role="dialog"]');
    } catch (err) { panel = null; }
    return panel || d;
  }

  function trapFocusables() {
    var panel = dialogPanel();
    var list = [];
    if (panel && typeof panel.querySelectorAll === "function") {
      var nodes = null;
      try {
        nodes = panel.querySelectorAll('a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])');
      } catch (err) { nodes = null; }
      if (nodes) {
        for (var i = 0; i < nodes.length; i += 1) {
          var el = nodes[i];
          if (!el || el.disabled) continue;
          if (el.tagName === "INPUT" && String(el.type || "").toLowerCase() === "hidden") continue;
          if (typeof el.getAttribute === "function" && el.getAttribute("tabindex") === "-1") continue;
          if (!isShown(el)) continue;
          if (list.indexOf(el) === -1) list.push(el);
        }
      }
    }
    var closeBtn = byId(CLOSE_ID);
    if (closeBtn && list.indexOf(closeBtn) === -1) list.push(closeBtn);
    return list;
  }

  function trapTab(event) {
    var list = trapFocusables();
    if (!list.length) {
      event.preventDefault();
      focusEl(dialogPanel());
      return;
    }
    var active = document.activeElement;
    var index = list.indexOf(active);
    if (event.shiftKey) {
      if (index <= 0) {
        event.preventDefault();
        focusEl(list[list.length - 1]);
      }
      return;
    }
    if (index === -1 || index === list.length - 1) {
      event.preventDefault();
      focusEl(list[0]);
    }
  }

  function closeMenuEl(menu) {
    menu.hidden = true;
    if (menu.classList) {
      menu.classList.remove("open");
      menu.classList.remove("is-open");
      menu.classList.remove("dx-open");
      menu.classList.remove("show");
    }
  }

  function closeDialogsOrMenus() {
    var dialogs = document.querySelectorAll('[role="dialog"], [aria-modal="true"]');
    for (var i = 0; i < dialogs.length; i += 1) {
      var dlg = dialogs[i];
      if (!isShown(dlg)) continue;
      if (dlg.id === DIALOG_ID) continue;
      dlg.hidden = true;
      if (dlg.classList) { dlg.classList.remove("open"); dlg.classList.remove("is-open"); }
      var wrap = typeof dlg.closest === "function" ? dlg.closest(".dx-dialog") : null;
      if (wrap && wrap !== dlg) wrap.hidden = true;
      return true;
    }
    var menus = document.querySelectorAll('[role="menu"], .dx-menu, .dx-completion-menu, .dx-completion, [data-dx-menu]');
    for (var j = 0; j < menus.length; j += 1) {
      var menu = menus[j];
      if (!isShown(menu)) continue;
      closeMenuEl(menu);
      return true;
    }
    return false;
  }

  function openMenuPresent() {
    var menus = document.querySelectorAll('[role="menu"], .dx-menu, .dx-completion-menu, .dx-completion, [data-dx-menu]');
    for (var i = 0; i < menus.length; i += 1) {
      if (isShown(menus[i])) return true;
    }
    return false;
  }

  function historyText(entry) {
    if (typeof entry === "string") return entry;
    if (entry && typeof entry === "object") {
      if (typeof entry.text === "string") return entry.text;
      if (typeof entry.body === "string") return entry.body;
      if (typeof entry.value === "string") return entry.value;
    }
    return "";
  }

  function recordHistory(text) {
    var trimmed = String(text || "").trim();
    if (!trimmed) return;
    try {
      if (!Array.isArray(window.dxComposerHistory)) window.dxComposerHistory = [];
      var history = window.dxComposerHistory;
      if (history[history.length - 1] !== trimmed) history.push(trimmed);
    } catch (err) { /* history is best-effort only */ }
  }

  function sendComposer() {
    var composer = composerInput();
    if (!composer || typeof composer.value !== "string" || composer.value.trim() === "") return false;
    recordHistory(composer.value);
    var queueBtn = byId("chat-queue");
    if (queueBtn && !queueBtn.hidden && !queueBtn.disabled) { queueBtn.click(); return true; }
    var form = composer.form || byId("chat-form") || (typeof composer.closest === "function" ? composer.closest("form") : null);
    if (form && typeof form.requestSubmit === "function") {
      try { form.requestSubmit(); return true; } catch (err) { /* fall through to the buttons below */ }
    }
    var sendBtn = byId("chat-send");
    if (sendBtn && !sendBtn.disabled && typeof sendBtn.click === "function") { sendBtn.click(); return true; }
    if (form) {
      var scoped = form.querySelector('button[type="submit"], [data-dx-send]');
      if (scoped && !scoped.disabled && typeof scoped.click === "function") { scoped.click(); return true; }
      try { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); return true; } catch (err) { return false; }
    }
    return false;
  }

  function focusSearchEl(el) {
    focusEl(el);
    if (typeof el.select === "function") {
      try { el.select(); } catch (err) { /* selection is best-effort */ }
    }
    return true;
  }

  function focusSearchOrComposer() {
    // Home (Chat tab): the sidebar search (#dx-side-search) is the
    // persistent visible search surface, so it wins over the
    // threads-search input. The generic query below returns DOM order
    // and can otherwise land on the Threads-tab input first.
    var sideSearch = byId("dx-side-search");
    if (sideSearch && !sideSearch.disabled && isVisiblyShown(sideSearch)) {
      return focusSearchEl(sideSearch);
    }
    var candidates = document.querySelectorAll('input[type="search"], #dx-search, [data-dx-search], input[name="search"], #search-input, .dx-search input, input[data-dx-search]');
    for (var i = 0; i < candidates.length; i += 1) {
      var el = candidates[i];
      if (!el || el.disabled || !isVisiblyShown(el)) continue;
      return focusSearchEl(el);
    }
    var composer = composerInput();
    if (composer) { focusEl(composer); return true; }
    return false;
  }

  function recallLastSent() {
    var composer = composerInput();
    if (!composer || typeof composer.value !== "string" || composer.value !== "") return false;
    if (openMenuPresent()) return false;
    var history = window.dxComposerHistory;
    if (!Array.isArray(history) || history.length === 0) return false;
    var text = historyText(history[history.length - 1]);
    if (!text) return false;
    composer.value = text;
    focusEl(composer);
    try {
      if (typeof composer.setSelectionRange === "function") composer.setSelectionRange(text.length, text.length);
    } catch (err) { /* caret placement is best-effort */ }
    try { composer.dispatchEvent(new Event("input", { bubbles: true })); } catch (err) { /* listeners are best-effort */ }
    return true;
  }

  function approvalDecisionKey(btn) {
    var decision = "";
    if (typeof btn.getAttribute === "function") {
      decision = btn.getAttribute("data-dx-decision") || btn.getAttribute("data-decision") || btn.getAttribute("data-approval-decision") || "";
    }
    decision = String(decision || btn.value || "").toLowerCase();
    if (decision === "once" || decision === "y" || decision === "approve" || decision === "approve-once") return "y";
    if (decision === "deny" || decision === "n") return "n";
    if (decision === "task" || decision === "t") return "t";
    if (decision === "project" || decision === "p") return "p";
    var text = String(btn.textContent || "").trim().toLowerCase();
    if (text.indexOf("deny") >= 0) return "n";
    if (text.indexOf("this task") >= 0) return "t";
    if (text.indexOf("this project") >= 0) return "p";
    if (text.indexOf("approve once") >= 0 || text.indexOf("once") >= 0 || text === "approve") return "y";
    return "";
  }

  function triggerApprovalKey(key) {
    var card = document.querySelector(".dx-approval-card, .approval-card");
    if (!card) return false;
    var buttons = card.querySelectorAll("button, [role='button']");
    for (var i = 0; i < buttons.length; i += 1) {
      var btn = buttons[i];
      if (!btn || btn.disabled) continue;
      if (typeof btn.getAttribute === "function" && btn.getAttribute("aria-disabled") === "true") continue;
      if (approvalDecisionKey(btn) !== key) continue;
      if (typeof btn.click === "function") { btn.click(); return true; }
      if (typeof btn.dispatchEvent === "function") {
        try { btn.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })); return true; } catch (err) { return false; }
      }
    }
    return false;
  }

  function dispatchNewChat() {
    try {
      document.dispatchEvent(new CustomEvent("dx-new-chat", { bubbles: true, cancelable: true }));
    } catch (err) {
      try { document.dispatchEvent(new Event("dx-new-chat", { bubbles: true, cancelable: true })); } catch (ignored) { /* nothing else to try */ }
    }
  }

  function onKeydown(event) {
    // A handler nearer the target (e.g. an approval card's own keys in
    // approvals.ts, or a menu handler in composer.ts) already acted on
    // this key and preventDefaulted it. Standing down here -- before
    // any handling -- stops one keypress deciding two things (A11Y-04):
    // a card-handled Esc must not also close a menu or blur, and a
    // card-handled Y/N/T/P must not also click a second approval.
    if (!event || event.defaultPrevented) return;
    if (typeof event.key !== "string" || event.key === "") return;
    var key = event.key;
    var lower = key.length === 1 ? key.toLowerCase() : "";
    var code = typeof event.code === "string" ? event.code : "";
    var mod = Boolean(event.metaKey || event.ctrlKey);

    if (key === "Escape" || key === "Esc") {
      if (dialogOpen()) { event.preventDefault(); closeShortcuts(); return; }
      if (closeDialogsOrMenus()) { event.preventDefault(); return; }
      var active = document.activeElement;
      if (active && active !== document.body && typeof active.blur === "function") {
        event.preventDefault();
        active.blur();
      }
      return;
    }

    if (dialogOpen()) {
      // A11Y-09: aria-modal dialog -- keep Tab inside the panel (it
      // cycles the Close button and any other focusables in the panel).
      if (key === "Tab") trapTab(event);
      return;
    }

    var isEnter = key === "Enter" || code === "Enter" || code === "NumpadEnter";
    if (mod && isEnter) {
      var composerForSend = composerInput();
      var typingElsewhere = isTypingTarget(event.target) && event.target !== composerForSend;
      if (composerForSend && !typingElsewhere && typeof composerForSend.value === "string" && composerForSend.value.trim() !== "") {
        if (sendComposer()) event.preventDefault();
      }
      return;
    }

    if (mod && event.shiftKey && (lower === "o" || code === "KeyO")) {
      event.preventDefault();
      dispatchNewChat();
      return;
    }

    if (mod && (lower === "k" || code === "KeyK")) {
      event.preventDefault();
      focusSearchOrComposer();
      return;
    }

    if (key === "ArrowUp" && !mod && !event.altKey && !event.shiftKey) {
      var composerForRecall = composerInput();
      if (composerForRecall && (event.target === composerForRecall || document.activeElement === composerForRecall)) {
        if (recallLastSent()) event.preventDefault();
      }
      return;
    }

    if (key === "?" && !mod && !event.altKey) {
      if (!isTypingTarget(event.target)) {
        event.preventDefault();
        openShortcuts();
      }
      return;
    }

    if (mod || event.altKey) return;
    if (lower !== "y" && lower !== "n" && lower !== "t" && lower !== "p") return;
    if (isTypingTarget(event.target)) return;
    if (triggerApprovalKey(lower)) event.preventDefault();
  }

  function initDialog() {
    var d = dialogEl();
    if (!d) return;
    try {
      // Keep the dialog labelled by its heading even if the static
      // markup is edited later (aria-labelledby already points at
      // dx-keyboard-dialog-title in FRAGMENT.html).
      var panel = dialogPanel();
      var titleEl = byId("dx-keyboard-dialog-title");
      if (panel && titleEl && titleEl.id && typeof panel.setAttribute === "function") {
        panel.setAttribute("aria-labelledby", titleEl.id);
      }
    } catch (err) { /* labelledby is declarative in the fragment HTML */ }
    var closeBtn = byId(CLOSE_ID);
    if (closeBtn) closeBtn.addEventListener("click", function () { closeShortcuts(); });
    d.addEventListener("click", function (event) {
      if (event.target === d) closeShortcuts();
    });
    d.addEventListener("keydown", function (event) {
      if (!event || event.key !== "Tab" || event.defaultPrevented) return;
      trapTab(event);
    });
  }

  document.addEventListener("keydown", onKeydown);
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initDialog);
  } else {
    initDialog();
  }
})();
`,
};
