/**
 * Header pickers fragment: thread title slot, agent select,
 * model/effort select, and the location/context/cost/diffstat chips
 * for the thread-header row at the top of chat main (title at the
 * left, agent/model controls and quiet chips after it, with the
 * shell's Changes toggle outside this fragment to the right).
 *
 * Integrator wiring: insert `html` into that thread-header row,
 * append `css` to the stylesheet, and append `js` to the served
 * script. The fragment is standalone in that row and assumes no
 * site-header (or other header) ancestor. This fragment reuses
 * the composer controls in ui.ts by id (`chat-agent-select`,
 * `chat-agent-entry`, `chat-mode`) and never duplicates those ids; the
 * header agent select is `dx-header-agent-select`.
 *
 * Contracts:
 * - Changing the header or composer agent control dispatches
 *   `dx-agent-change` on window with detail `{ value, agentEntry, source }`
 *   (`value`/`agentEntry` is the agent entry path, "" for the default
 *   flagship). Listening for `dx-agent-change` and applying its detail
 *   updates the header select, the composer select, and the composer
 *   entry input without re-dispatching.
 * - Changing the composer mode select dispatches `dx-mode-change` on
 *   window with detail `{ value, mode, effort, source }`. Applying a
 *   `dx-mode-change` detail sets `chat-mode` from `mode` (ask/plan/edit/
 *   auto/restricted) and the model/effort select from `effort`
 *   (fast/balanced/deep), without re-dispatching.
 * - `window.dxSetCostChip(text)` sets the cost chip value (for example
 *   `dxSetCostChip("$0.01")` renders "Cost: $0.01"); an empty or
 *   non-string value resets it to the honest em-dash default. It also
 *   accepts `{ cost, context, text }`. `window.dxSetContextChip(text)`
 *   does the same for the context chip. No numbers are invented here.
 * - `window.dxSetThreadTitle(text)` sets the thread title slot
 *   (`dx-header-thread-title`, default "New chat") with textContent only;
 *   an empty or non-string value resets it to "New chat". This fragment
 *   adds no Open/Hand off/Commit actions: those need real shell handlers,
 *   so the shell owns them outside this fragment.
 * - `window.dxSetThreadStats({ added, removed })` shows the plain-text
 *   diffstat chip (`dx-header-thread-stats`, for example "+889 -0") only
 *   when the shell supplies real non-negative integer line counts
 *   (numbers or numeric strings). When no valid count is supplied the
 *   chip stays hidden; counts are never invented here.
 *
 * The model/effort select is disabled with the title
 * "set by agent manifest in this build": this fragment makes no backend
 * call and applying an effort backend-side is the integrator's job. If
 * the integrator enables the select, its change dispatches
 * `dx-mode-change` like the composer mode select.
 *
 * All dynamic text is assigned with textContent only.
 */

export interface UiFragment {
  readonly id: string;
  readonly html: string;
  readonly css: string;
  readonly js: string;
}

const HTML = `<div class="dx-header-pickers" role="group" aria-label="Current thread">
  <div class="dx-hp-title-slot">
    <h2 id="dx-header-thread-title" class="dx-hp-thread-title" aria-live="polite">New chat</h2>
  </div>
  <div class="dx-hp-chips" role="group" aria-label="Thread changes">
    <span id="dx-header-thread-stats" class="dx-hp-chip dx-hp-stats" title="Lines added and removed in this thread" hidden></span>
  </div>
</div>
`;

const CSS = `.dx-header-pickers {
  display: flex;
  flex-direction: row;
  flex-wrap: nowrap;
  align-items: center;
  gap: 8px;
  flex: 1;
  min-width: 0;
}

.dx-header-pickers [hidden] {
  display: none !important;
}

.dx-hp-title-slot {
  display: flex;
  align-items: center;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 32px;
}

.dx-hp-thread-title {
  display: block;
  margin: 0;
  max-width: 100%;
  min-width: 0;
  min-height: 32px;
  overflow: hidden;
  border: 0;
  background: transparent;
  color: var(--ink, #1d1d1f);
  font-size: 14px;
  font-weight: 600;
  line-height: 32px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dx-hp-chips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  flex: 0 1 auto;
  min-width: 0;
}

.dx-hp-chip {
  display: inline-flex;
  align-items: center;
  box-sizing: border-box;
  height: 28px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--muted, #515154);
  font-size: 12px;
  line-height: 1;
  white-space: nowrap;
}

.dx-hp-stats {
  color: var(--muted, #515154);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.dx-header-pickers :focus-visible {
  outline: 3px solid var(--accent, #0066cc);
  outline-offset: 2px;
}

.dx-hp-visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

@media (max-width: 860px) {
  .dx-header-pickers {
    flex-wrap: wrap;
  }

  .dx-hp-chips {
    flex-wrap: wrap;
  }
}
`;

const JS = `(function () {
"use strict";

var HEADER_AGENT_ID = "dx-header-agent-select";
var MODEL_ID = "dx-header-model-select";
var COMPOSER_AGENT_ID = "chat-agent-select";
var COMPOSER_ENTRY_ID = "chat-agent-entry";
var COMPOSER_MODE_ID = "chat-mode";
var CONTEXT_CHIP_ID = "dx-header-context-chip";
var COST_CHIP_ID = "dx-header-cost-chip";
var THREAD_TITLE_ID = "dx-header-thread-title";
var THREAD_STATS_ID = "dx-header-thread-stats";
var DEFAULT_THREAD_TITLE = "New chat";
var CHAT_MODES = ["ask", "plan", "edit", "auto", "restricted"];
var EFFORTS = ["fast", "balanced", "deep"];
var syncingAgent = false;
var syncingMode = false;

function byId(id) {
  return document.getElementById(id);
}

function includes(list, value) {
  return list.indexOf(value) >= 0;
}

function optionValue(select, value) {
  if (!select) return "";
  for (var i = 0; i < select.options.length; i += 1) {
    if (select.options[i].value === value) return value;
  }
  return "";
}

/* Mirror the composer agent options (populated by ui.ts from the local
 * agent projects) into the header select, keeping the header selection
 * aligned with the composer selection. */
function copyComposerOptions() {
  var composer = byId(COMPOSER_AGENT_ID);
  var header = byId(HEADER_AGENT_ID);
  if (!composer || !header) return;
  header.textContent = "";
  for (var i = 0; i < composer.options.length; i += 1) {
    var option = document.createElement("option");
    option.value = composer.options[i].value;
    option.textContent = composer.options[i].textContent;
    header.appendChild(option);
  }
  header.value = optionValue(header, composer.value);
}

function applyAgent(value, source, updateEntry, shouldDispatch) {
  if (syncingAgent) return;
  syncingAgent = true;
  try {
    var entryValue = typeof value === "string" ? value.trim() : "";
    var entry = byId(COMPOSER_ENTRY_ID);
    var composer = byId(COMPOSER_AGENT_ID);
    var header = byId(HEADER_AGENT_ID);
    if (composer && header) copyComposerOptions();
    if (entry && updateEntry) entry.value = entryValue;
    if (composer) composer.value = optionValue(composer, entryValue);
    if (header) header.value = optionValue(header, entryValue);
    if (shouldDispatch) {
      window.dispatchEvent(new CustomEvent("dx-agent-change", {
        detail: { value: entryValue, agentEntry: entryValue, source: source },
      }));
    }
  } finally {
    syncingAgent = false;
  }
}

function agentValueFromDetail(detail) {
  if (typeof detail === "string") return detail;
  if (detail && typeof detail === "object") {
    if (typeof detail.agentEntry === "string") return detail.agentEntry;
    if (typeof detail.value === "string") return detail.value;
  }
  return null;
}

function currentChatMode() {
  var el = byId(COMPOSER_MODE_ID);
  return el && includes(CHAT_MODES, el.value) ? el.value : "ask";
}

function currentEffort() {
  var el = byId(MODEL_ID);
  return el && includes(EFFORTS, el.value) ? el.value : "balanced";
}

function dispatchMode(value, source) {
  window.dispatchEvent(new CustomEvent("dx-mode-change", {
    detail: { value: value, mode: currentChatMode(), effort: currentEffort(), source: source },
  }));
}

function applyModeFromDetail(detail) {
  var modeCandidate = null;
  var effortCandidate = null;
  if (typeof detail === "string") {
    if (includes(CHAT_MODES, detail)) modeCandidate = detail;
    if (includes(EFFORTS, detail)) effortCandidate = detail;
  } else if (detail && typeof detail === "object") {
    if (typeof detail.mode === "string" && includes(CHAT_MODES, detail.mode)) {
      modeCandidate = detail.mode;
    } else if (typeof detail.value === "string" && includes(CHAT_MODES, detail.value)) {
      modeCandidate = detail.value;
    }
    if (typeof detail.effort === "string" && includes(EFFORTS, detail.effort)) {
      effortCandidate = detail.effort;
    } else if (typeof detail.value === "string" && includes(EFFORTS, detail.value)) {
      effortCandidate = detail.value;
    }
  }
  if (modeCandidate !== null) {
    var modeEl = byId(COMPOSER_MODE_ID);
    if (modeEl) modeEl.value = modeCandidate;
  }
  if (effortCandidate !== null) {
    var modelEl = byId(MODEL_ID);
    if (modelEl) modelEl.value = effortCandidate;
  }
}

function setChipValue(id, text) {
  var el = byId(id);
  if (!el) return;
  var value = typeof text === "string" ? text.trim() : "";
  el.textContent = value.length > 0 ? value : "—";
  var chip = el.parentNode;
  if (chip && chip.classList && chip.classList.contains("dx-hp-chip")) {
    chip.hidden = value.length === 0;
  }
}

function statCount(value) {
  var parsed = null;
  if (typeof value === "number") {
    parsed = value;
  } else if (typeof value === "string" && value.trim().length > 0) {
    parsed = Number(value.trim());
  }
  if (parsed === null || !isFinite(parsed) || parsed < 0 || Math.floor(parsed) !== parsed) {
    return null;
  }
  return parsed;
}

window.dxSetThreadTitle = function (text) {
  var el = byId(THREAD_TITLE_ID);
  if (!el) return;
  var value = typeof text === "string" ? text.trim() : "";
  var label = value.length > 0 ? value : DEFAULT_THREAD_TITLE;
  el.textContent = label;
  el.title = label;
};

window.dxSetThreadStats = function (stats) {
  var el = byId(THREAD_STATS_ID);
  if (!el) return;
  var added = null;
  var removed = null;
  if (stats && typeof stats === "object") {
    added = statCount(stats.added);
    removed = statCount(stats.removed);
  }
  if (added === null && removed === null) {
    el.textContent = "";
    el.hidden = true;
    return;
  }
  var text = "";
  if (added !== null) text = "+" + added;
  if (removed !== null) {
    if (text.length > 0) text = text + " ";
    text = text + "-" + removed;
  }
  el.textContent = text;
  el.hidden = false;
};

window.dxSetCostChip = function (text) {
  if (text && typeof text === "object") {
    if ("cost" in text) setChipValue(COST_CHIP_ID, text.cost);
    if ("context" in text) setChipValue(CONTEXT_CHIP_ID, text.context);
    if ("text" in text) setChipValue(COST_CHIP_ID, text.text);
    return;
  }
  setChipValue(COST_CHIP_ID, text);
};

window.dxSetContextChip = function (text) {
  if (text && typeof text === "object") {
    if ("context" in text) setChipValue(CONTEXT_CHIP_ID, text.context);
    if ("cost" in text) setChipValue(COST_CHIP_ID, text.cost);
    if ("text" in text) setChipValue(CONTEXT_CHIP_ID, text.text);
    return;
  }
  setChipValue(CONTEXT_CHIP_ID, text);
};

window.addEventListener("dx-agent-change", function (event) {
  if (syncingAgent) return;
  var value = agentValueFromDetail(event ? event.detail : null);
  if (value !== null) applyAgent(value, "dx-agent-change", true, false);
});

window.addEventListener("dx-mode-change", function (event) {
  if (syncingMode) return;
  applyModeFromDetail(event ? event.detail : null);
});

function init() {
  copyComposerOptions();

  var header = byId(HEADER_AGENT_ID);
  if (header) {
    header.addEventListener("change", function () {
      applyAgent(header.value, HEADER_AGENT_ID, true, true);
    });
  }

  var composer = byId(COMPOSER_AGENT_ID);
  if (composer) {
    composer.addEventListener("change", function () {
      applyAgent(composer.value, COMPOSER_AGENT_ID, true, true);
    });
    if (typeof MutationObserver !== "undefined") {
      var observer = new MutationObserver(function () {
        copyComposerOptions();
      });
      observer.observe(composer, { childList: true });
    }
  }

  var entry = byId(COMPOSER_ENTRY_ID);
  if (entry) {
    entry.addEventListener("input", function () {
      applyAgent(entry.value, COMPOSER_ENTRY_ID, false, true);
    });
  }

  var modeEl = byId(COMPOSER_MODE_ID);
  if (modeEl) {
    modeEl.addEventListener("change", function () {
      if (syncingMode) return;
      syncingMode = true;
      try {
        dispatchMode(currentChatMode(), COMPOSER_MODE_ID);
      } finally {
        syncingMode = false;
      }
    });
  }

  var modelEl = byId(MODEL_ID);
  if (modelEl) {
    /* Disabled in this build; this only fires if the integrator enables it. */
    modelEl.addEventListener("change", function () {
      if (syncingMode) return;
      syncingMode = true;
      try {
        dispatchMode(currentEffort(), MODEL_ID);
      } finally {
        syncingMode = false;
      }
    });
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}
})();
`;

export const FRAGMENT: UiFragment = {
  id: "header-pickers",
  html: HTML,
  css: CSS,
  js: JS,
};
