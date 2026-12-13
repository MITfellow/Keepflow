/**
 * Diffs fragment (desktop-ui-spec §3.5): right-panel "Changes" section.
 *
 * Presentational only — the backend journal read endpoint that supplies a
 * `journalRun` is a coordinator follow-up; this fragment renders whatever
 * the host passes to `window.dxRenderChanges(el, journalRun)`, where
 * `journalRun = { runId, changes: [{ path, kind, beforeSize?, afterSize? }],
 * protectedTouched }` (an optional per-change `diff` string or `lines`
 * array, and an optional `conflicts` list, are rendered when a host
 * supplies them). The Undo button dispatches a bubbling
 * `dx-undo-request` CustomEvent with `detail: { runId }` and performs no
 * mutation itself.
 *
 * Visual parity (Codex windows thread, part-6 images 8-9): the section
 * reads as the "N file(s) changed" card — a summary line, one quiet row
 * per file (kind chip, path, byte-size delta in green/red, plus exact
 * +adds/-dels line counts only when the host supplied real diff lines),
 * an expandable diff pre per row, and a neutral 32px Undo pill at
 * the header right. Undo still only dispatches `dx-undo-request`.
 *
 * Every host- or journal-supplied string is inserted with `textContent`
 * nodes only (never HTML injection on file content), matching the shell
 * contract in `../ui.ts`. The JS string avoids template literals and
 * backslash escapes so it can be concatenated into the served `app.js`
 * template string the way `APP_JS` in `../ui.ts` is built.
 */
export const FRAGMENT = {
  id: "diffs",
  html: `<section class="dx-changes" data-dx-changes aria-labelledby="dx-changes-heading">
  <div class="dx-changes-header">
    <h3 class="dx-changes-title" id="dx-changes-heading">Changes</h3>
    <button type="button" class="button dx-undo-button" data-dx-undo disabled aria-describedby="dx-changes-summary">Undo these changes</button>
  </div>
  <p class="dx-changes-summary" id="dx-changes-summary" data-dx-summary role="status" aria-live="polite">No file changes yet. Changes the agent makes will appear here.</p>
  <p class="dx-protected" data-dx-protected role="alert" hidden></p>
  <ul class="dx-changes-list" data-dx-list></ul>
  <div class="dx-conflicts" data-dx-conflicts hidden>
    <h4 class="dx-conflicts-title">Conflicts</h4>
    <ul class="dx-conflicts-list" data-dx-conflicts-list></ul>
  </div>
</section>
`,
  css: `.dx-changes :focus-visible { outline: 3px solid var(--accent, #0066cc); outline-offset: 2px; }
.dx-changes [hidden] { display: none !important; }

/* Codex completion card shape (part-6 images 8-9): hairline edge,
   large radius, quiet surface; tokens resolve from ui.ts :root. */
.dx-changes {
  min-width: 0;
  background: var(--paper, #ffffff);
  color: var(--ink, #1d1d1f);
  border: 1px solid var(--border, #d2d2d7);
  border-radius: 14px;
  padding: 10px 12px;
}

.dx-changes-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.5rem 0.75rem;
}

.dx-changes-title { margin: 0; font-size: 13px; font-weight: 600; line-height: 1.35; }

/* Neutral pill Undo at the card's header right, like the Codex card
   action. The click still only dispatches dx-undo-request (JS below);
   this rule never mutates files. */
.dx-undo-button {
  flex: 0 0 auto;
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 32px;
  padding: 0 12px;
  border: 1px solid var(--border-strong, #86868b);
  border-radius: 999px;
  background: var(--paper, #ffffff);
  color: var(--ink, #1d1d1f);
  font: inherit;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.4;
  cursor: pointer;
}

.dx-undo-button:hover { border-color: var(--ink, #1d1d1f); background: var(--inset, #f5f5f7); }

.dx-undo-button:disabled {
  border-color: var(--border, #d2d2d7);
  background: var(--paper, #ffffff);
  color: var(--muted, #515154);
  cursor: not-allowed;
}

.dx-changes-summary {
  margin: 0.5rem 0 0;
  color: var(--muted, #515154);
  font-size: 0.875rem;
  line-height: 1.45;
  overflow-wrap: anywhere;
}

/* "N file(s) changed" line takes full ink weight once a run has
   changes (toggled by dxRenderChanges); it carries the same text. */
.dx-changes-summary--has-changes {
  color: var(--ink, #1d1d1f);
  font-size: 0.9375rem;
  font-weight: 600;
}

.dx-protected {
  margin: 0.75rem 0 0;
  padding: 0.625rem 0.75rem;
  border-left: 3px solid var(--warn-ink, #7a4a00);
  border-radius: 8px;
  background: var(--warn-bg, #fdf3e3);
  color: var(--warn-ink, #7a4a00);
  font-size: 0.875rem;
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.dx-changes-list { list-style: none; margin: 0.75rem 0 0; padding: 0; }
.dx-change-row { border-top: 1px solid var(--border, #d2d2d7); }
.dx-change-row:first-child { border-top: 0; }

.dx-change-summary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.375rem 0.5rem;
  padding: 6px 0;
  font-size: 12.5px;
  cursor: pointer;
}

.dx-kind {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border: 1px solid var(--border-strong, #86868b);
  border-radius: 999px;
  background: var(--paper, #ffffff);
  color: var(--ink, #1d1d1f);
  font-size: 11px;
  font-weight: 600;
  line-height: 1.35;
  text-transform: capitalize;
  white-space: nowrap;
}

/* Kind tint only reinforces the written label; meaning never relies
   on colour alone. Created/added reads green, deleted/removed red,
   conflict uses the danger treatment. */
.dx-kind--created,
.dx-kind--added {
  border-color: var(--success-ink, #166534);
  color: var(--success-ink, #166534);
}

.dx-kind--deleted,
.dx-kind--removed {
  border-color: var(--danger-ink, #b3261e);
  color: var(--danger-ink, #b3261e);
}

.dx-kind--conflict {
  border-color: var(--danger-ink, #b3261e);
  background: var(--danger-bg, #fdecea);
  color: var(--danger-ink, #b3261e);
}

.dx-change-path {
  flex: 1 1 8rem;
  min-width: 0;
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 12.5px;
  overflow-wrap: anywhere;
}

.dx-size {
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 12.5px;
  color: var(--muted, #515154);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

/* The signed delta keeps its +/- glyphs, so colour only reinforces
   what the text already says (growth green, shrinkage red). */
.dx-size-delta--up {
  color: var(--success-ink, #166534);
  font-weight: 600;
}

.dx-size-delta--down {
  color: var(--danger-ink, #b3261e);
  font-weight: 600;
}

.dx-size-delta--flat { color: var(--muted, #515154); }

/* Exact +adds/-dels line counts, shown only when the host supplied
   real diff lines for the row (never derived from byte sizes). */
.dx-diff-counts {
  display: inline-flex;
  gap: 0.375rem;
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 12.5px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.dx-diff-add-count {
  color: var(--success-ink, #166534);
  font-weight: 600;
}

.dx-diff-del-count {
  color: var(--danger-ink, #b3261e);
  font-weight: 600;
}

.dx-change-status { font-size: 12.5px; color: var(--muted, #515154); }

.dx-diff {
  margin: 0 0 0.75rem;
  padding: 8px;
  background: var(--inset, #f5f5f7);
  border: 1px solid var(--border, #d2d2d7);
  border-radius: 8px;
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.5;
  max-height: 16rem;
  overflow-y: auto;
  scroll-behavior: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.dx-diff-empty { color: var(--muted, #515154); }
.dx-diff-line { display: block; padding: 0 0.375rem; border-radius: 4px; overflow-wrap: anywhere; }

/* Add/del rows: tinted fill plus an inset edge bar (no layout shift).
   The leading +/- glyph in the text itself carries the meaning. */
.dx-diff-add {
  background: var(--success-bg, #e6f4ea);
  box-shadow: inset 3px 0 0 var(--success-ink, #166534);
}

.dx-diff-del {
  background: var(--danger-bg, #fdecea);
  box-shadow: inset 3px 0 0 var(--danger-ink, #b3261e);
}

.dx-diff-hunk {
  background: var(--paper, #ffffff);
  color: var(--muted, #515154);
  font-weight: 600;
}

.dx-diff-note {
  display: block;
  margin-top: 0.25rem;
  color: var(--muted, #515154);
  font-size: 12px;
}

/* Dark theme: ui.ts defines no success or danger-bg vars, so the light
   fallback tints above would sit under light dark-theme ink (contrast
   about 1.0 to 2.4). These fragment-local overrides use dark tints that
   keep the same text readable; light rules above are unchanged. */
:root[data-theme="dark"] .dx-diff-add {
  background: #17301f;
  color: var(--ink, #f5f5f7);
  box-shadow: inset 3px 0 0 #86efac;
}
:root[data-theme="dark"] .dx-diff-del {
  background: #331c1c;
  color: var(--ink, #f5f5f7);
  box-shadow: inset 3px 0 0 var(--danger-ink, #ff8a80);
}
:root[data-theme="dark"] .dx-kind--created,
:root[data-theme="dark"] .dx-kind--added,
:root[data-theme="dark"] .dx-size-delta--up,
:root[data-theme="dark"] .dx-diff-add-count {
  border-color: #86efac;
  color: #86efac;
}
:root[data-theme="dark"] .dx-kind--conflict {
  background: #331c1c;
  color: var(--danger-ink, #ff8a80);
}
:root[data-theme="dark"] .dx-protected {
  border-left-color: #f5c86b;
  background: #33270f;
  color: #f5c86b;
}

.dx-conflicts {
  margin-top: 1rem;
  padding-top: 0.75rem;
  border-top: 1px solid var(--border, #d2d2d7);
}

.dx-conflicts-title { margin: 0 0 0.5rem; font-size: 1rem; line-height: 1.35; }
.dx-conflicts-list { list-style: none; margin: 0; padding: 0; }

.dx-conflict-row {
  padding: 0.375rem 0;
  border-top: 1px solid var(--border, #d2d2d7);
  font-size: 0.875rem;
  overflow-wrap: anywhere;
}

.dx-conflict-row:first-child { border-top: 0; }

.dx-conflict-path {
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  overflow-wrap: anywhere;
}

.dx-conflict-reason { display: block; color: var(--danger-ink, #b3261e); }

@media (prefers-reduced-motion: reduce) {
  .dx-diff { scroll-behavior: auto; }
  .dx-undo-button { transition: none; }
}

/* Exact-UI pass (W1-5): Undo exists only when a run has real changes.
   dxRenderChanges toggles --has-changes on the summary and disables the
   button when empty; hide the pill entirely in that state instead of
   showing a dead control beside the empty summary. */
.dx-changes:not(:has(.dx-changes-summary--has-changes)) .dx-undo-button { display: none; }
.dx-changes .dx-change-summary { padding: 8px 2px; border-radius: 8px; min-height: 36px; }
.dx-changes .dx-change-summary:hover { background: var(--inset, #f5f5f7); }
.dx-changes .dx-diff { border-radius: 10px; }
@media (max-width: 560px) {
  .dx-changes .dx-undo-button { min-height: 44px; }
  .dx-changes .dx-change-summary { min-height: 44px; }
}
`,
  js: `"use strict";

var DX_NL = String.fromCharCode(10);
var DX_CR = String.fromCharCode(13);
var DX_ARROW = String.fromCharCode(8594);
var DX_ELLIPSIS = String.fromCharCode(8230);
var DX_MAX_DIFF_LINES = 200;

function dxIsFiniteNumber(value) {
  return typeof value === "number" && isFinite(value);
}

function dxFormatBytes(size) {
  var magnitude = Math.abs(size);
  if (magnitude < 1024) return String(Math.round(magnitude)) + " B";
  if (magnitude < 1024 * 1024) return String(Math.round((magnitude / 1024) * 10) / 10) + " KiB";
  return String(Math.round((magnitude / (1024 * 1024)) * 10) / 10) + " MiB";
}

function dxSignedDelta(delta) {
  if (delta > 0) return "+" + dxFormatBytes(delta);
  if (delta < 0) return "-" + dxFormatBytes(delta);
  return "0 B";
}

function dxKindLabel(change) {
  var kind = change && typeof change.kind === "string" ? change.kind.trim() : "";
  return kind.length > 0 ? kind : "Changed";
}

function dxSizeText(change) {
  if (!change || typeof change !== "object") return "";
  var hasBefore = dxIsFiniteNumber(change.beforeSize);
  var hasAfter = dxIsFiniteNumber(change.afterSize);
  var kind = dxKindLabel(change).toLowerCase();
  if (hasBefore && hasAfter) {
    return (
      dxFormatBytes(change.beforeSize) +
      " " + DX_ARROW + " " +
      dxFormatBytes(change.afterSize) +
      " (" + dxSignedDelta(change.afterSize - change.beforeSize) + ")"
    );
  }
  if (hasAfter) {
    if (kind === "created" || kind === "create" || kind === "added" || kind === "add") {
      return dxSignedDelta(change.afterSize);
    }
    return dxFormatBytes(change.afterSize);
  }
  if (hasBefore) {
    if (kind === "deleted" || kind === "delete" || kind === "removed" || kind === "remove") {
      return dxSignedDelta(-change.beforeSize);
    }
    return dxFormatBytes(change.beforeSize);
  }
  return "";
}

function dxDeltaModifier(delta) {
  if (delta > 0) return "dx-size-delta--up";
  if (delta < 0) return "dx-size-delta--down";
  return "dx-size-delta--flat";
}

/* Size row as spans whose texts concatenate to exactly dxSizeText(change),
   so the signed delta can carry the green/red treatment without changing
   the readable text ("1.0 KiB -> 2.0 KiB (+1.0 KiB)" shown with an arrow). */
function dxSizeParts(change) {
  var parts = [];
  if (!change || typeof change !== "object") return parts;
  var hasBefore = dxIsFiniteNumber(change.beforeSize);
  var hasAfter = dxIsFiniteNumber(change.afterSize);
  var kind = dxKindLabel(change).toLowerCase();
  if (hasBefore && hasAfter) {
    var delta = change.afterSize - change.beforeSize;
    parts.push({ text: dxFormatBytes(change.beforeSize) + " ", cls: "dx-size-before" });
    parts.push({ text: DX_ARROW + " ", cls: "dx-size-arrow" });
    parts.push({ text: dxFormatBytes(change.afterSize) + " ", cls: "dx-size-after" });
    parts.push({ text: "(" + dxSignedDelta(delta) + ")", cls: "dx-size-delta " + dxDeltaModifier(delta) });
    return parts;
  }
  if (hasAfter) {
    if (kind === "created" || kind === "create" || kind === "added" || kind === "add") {
      parts.push({ text: dxSignedDelta(change.afterSize), cls: "dx-size-delta " + dxDeltaModifier(change.afterSize) });
    } else {
      parts.push({ text: dxFormatBytes(change.afterSize), cls: "dx-size-after" });
    }
    return parts;
  }
  if (hasBefore) {
    if (kind === "deleted" || kind === "delete" || kind === "removed" || kind === "remove") {
      parts.push({ text: dxSignedDelta(-change.beforeSize), cls: "dx-size-delta " + dxDeltaModifier(-change.beforeSize) });
    } else {
      parts.push({ text: dxFormatBytes(change.beforeSize), cls: "dx-size-before" });
    }
    return parts;
  }
  return parts;
}

function dxKindSuffix(change) {
  var kind = dxKindLabel(change).toLowerCase();
  var known = ["created", "added", "modified", "changed", "deleted", "removed", "conflict", "renamed"];
  for (var i = 0; i < known.length; i += 1) {
    if (kind === known[i]) return known[i];
  }
  return "";
}

function dxClassifyDiffLine(line) {
  var first = line.charAt(0);
  if (first === "+" && line.indexOf("+++") !== 0) return "add";
  if (first === "-" && line.indexOf("---") !== 0) return "del";
  if (first === "@") return "hunk";
  return "context";
}

function dxDiffLineFromItem(item) {
  if (typeof item === "string") return { text: item, kind: dxClassifyDiffLine(item) };
  if (!item || typeof item !== "object") return { text: "", kind: "context" };
  var text = typeof item.text === "string" ? item.text : typeof item.line === "string" ? item.line : "";
  var raw = typeof item.type === "string" ? item.type : typeof item.kind === "string" ? item.kind : "";
  var lowered = raw.trim().toLowerCase();
  var kind = "context";
  if (lowered === "add" || lowered === "added" || lowered === "+") kind = "add";
  else if (lowered === "del" || lowered === "deleted" || lowered === "remove" || lowered === "removed" || lowered === "-") kind = "del";
  else if (lowered === "hunk" || lowered === "@@") kind = "hunk";
  else kind = dxClassifyDiffLine(text);
  return { text: text, kind: kind };
}

function dxDiffLinesFor(change) {
  var lines = [];
  if (!change || typeof change !== "object") return lines;
  if (typeof change.diff === "string" && change.diff.length > 0) {
    change.diff.split(DX_NL).forEach(function (rawLine) {
      var line = rawLine.charAt(rawLine.length - 1) === DX_CR ? rawLine.slice(0, -1) : rawLine;
      lines.push({ text: line, kind: dxClassifyDiffLine(line) });
    });
    return lines;
  }
  if (Array.isArray(change.lines)) {
    change.lines.forEach(function (item) {
      lines.push(dxDiffLineFromItem(item));
    });
  }
  return lines;
}

/* Exact add/del line counts from supplied diff lines only. A change
   without diff/lines data counts 0/0 and the row shows no counts. */
function dxDiffLineCounts(change) {
  var counts = { add: 0, del: 0 };
  var lines = dxDiffLinesFor(change);
  for (var i = 0; i < lines.length; i += 1) {
    if (lines[i].kind === "add") counts.add += 1;
    else if (lines[i].kind === "del") counts.del += 1;
  }
  return counts;
}

function dxRenderDiffPre(change) {
  var pre = document.createElement("pre");
  var lines = dxDiffLinesFor(change);
  if (lines.length === 0) {
    pre.className = "dx-diff dx-diff-empty";
    pre.textContent = "Diff preview isn't available for this file yet. The change is listed above.";
    return pre;
  }
  pre.className = "dx-diff";
  var shown = lines.length > DX_MAX_DIFF_LINES ? lines.slice(0, DX_MAX_DIFF_LINES) : lines;
  shown.forEach(function (line) {
    var displayText = line.text;
    if (line.kind === "add" && displayText.charAt(0) !== "+") displayText = "+" + displayText;
    if (line.kind === "del" && displayText.charAt(0) !== "-") displayText = "-" + displayText;
    var span = document.createElement("span");
    span.className = "dx-diff-line dx-diff-" + line.kind;
    span.textContent = displayText.length > 0 ? displayText : " ";
    pre.appendChild(span);
  });
  if (lines.length > shown.length) {
    var note = document.createElement("span");
    note.className = "dx-diff-note";
    note.textContent = DX_ELLIPSIS + " " + (lines.length - shown.length) + " more lines not shown";
    pre.appendChild(note);
  }
  return pre;
}

function dxFind(el, selector) {
  if (!el || typeof el.querySelector !== "function") return null;
  try {
    return el.querySelector(selector);
  } catch (err) {
    return null;
  }
}

function dxSetSummaryChanged(summaryEl, hasChanges) {
  if (!summaryEl || !summaryEl.classList || typeof summaryEl.classList.toggle !== "function") return;
  summaryEl.classList.toggle("dx-changes-summary--has-changes", hasChanges === true);
}

function dxConflictItem(item) {
  if (typeof item === "string") return { path: item, reason: "" };
  if (!item || typeof item !== "object") return null;
  var path =
    typeof item.path === "string" && item.path.length > 0 ? item.path :
    typeof item.name === "string" && item.name.length > 0 ? item.name :
    typeof item.file === "string" && item.file.length > 0 ? item.file : "";
  var reason =
    typeof item.reason === "string" ? item.reason :
    typeof item.message === "string" ? item.message :
    typeof item.detail === "string" ? item.detail : "";
  return { path: path, reason: reason };
}

function dxConflictItems(journalRun, changes) {
  var items = [];
  var seen = {};
  function push(item) {
    if (!item) return;
    var path = typeof item.path === "string" && item.path.trim().length > 0 ? item.path.trim() : "(unknown path)";
    var reason = typeof item.reason === "string" ? item.reason.trim() : "";
    var key = path + String.fromCharCode(0) + reason;
    if (seen[key]) return;
    seen[key] = true;
    items.push({ path: path, reason: reason });
  }
  if (journalRun && Array.isArray(journalRun.conflicts)) {
    journalRun.conflicts.forEach(function (raw) {
      push(dxConflictItem(raw));
    });
  }
  if (items.length === 0 && Array.isArray(changes)) {
    changes.forEach(function (change) {
      if (dxKindLabel(change).toLowerCase() === "conflict") {
        push({
          path: typeof change.path === "string" ? change.path : "",
          reason:
            typeof change.reason === "string" ? change.reason :
            typeof change.message === "string" ? change.message : "",
        });
      }
    });
  }
  return items;
}

function dxAppendChange(listEl, change) {
  if (!listEl || !change || typeof change !== "object") return;
  var row = document.createElement("li");
  row.className = "dx-change-row";
  var details = document.createElement("details");
  details.className = "dx-change";
  var summary = document.createElement("summary");
  summary.className = "dx-change-summary";

  var kindEl = document.createElement("span");
  var kindSuffix = dxKindSuffix(change);
  kindEl.className = kindSuffix.length > 0 ? "dx-kind dx-kind--" + kindSuffix : "dx-kind";
  kindEl.textContent = dxKindLabel(change);
  summary.appendChild(kindEl);

  var pathEl = document.createElement("span");
  pathEl.className = "dx-change-path";
  pathEl.textContent =
    typeof change.path === "string" && change.path.trim().length > 0 ? change.path : "(unknown path)";
  summary.appendChild(pathEl);

  var sizeText = dxSizeText(change);
  if (sizeText.length > 0) {
    var sizeEl = document.createElement("span");
    sizeEl.className = "dx-size";
    dxSizeParts(change).forEach(function (part) {
      var partEl = document.createElement("span");
      partEl.className = part.cls;
      partEl.textContent = part.text;
      sizeEl.appendChild(partEl);
    });
    summary.appendChild(sizeEl);
  }

  /* Codex-style "+adds -dels" row counts, only from real diff lines. */
  var lineCounts = dxDiffLineCounts(change);
  if (lineCounts.add > 0 || lineCounts.del > 0) {
    var countsEl = document.createElement("span");
    countsEl.className = "dx-diff-counts";
    var addEl = document.createElement("span");
    addEl.className = "dx-diff-add-count";
    addEl.textContent = "+" + lineCounts.add;
    countsEl.appendChild(addEl);
    var delEl = document.createElement("span");
    delEl.className = "dx-diff-del-count";
    delEl.textContent = "-" + lineCounts.del;
    countsEl.appendChild(delEl);
    summary.appendChild(countsEl);
  }

  if (typeof change.status === "string" && change.status.trim().length > 0) {
    var statusEl = document.createElement("span");
    statusEl.className = "dx-change-status";
    statusEl.textContent = change.status.trim();
    summary.appendChild(statusEl);
  }

  details.appendChild(summary);
  details.appendChild(dxRenderDiffPre(change));
  row.appendChild(details);
  listEl.appendChild(row);
}

function dxAppendConflict(listEl, item) {
  if (!listEl || !item) return;
  var row = document.createElement("li");
  row.className = "dx-conflict-row";
  var pathEl = document.createElement("span");
  pathEl.className = "dx-conflict-path";
  pathEl.textContent = item.path;
  row.appendChild(pathEl);
  if (item.reason.length > 0) {
    var reasonEl = document.createElement("span");
    reasonEl.className = "dx-conflict-reason";
    reasonEl.textContent = item.reason;
    row.appendChild(reasonEl);
  }
  listEl.appendChild(row);
}

function dxRenderChanges(el, journalRun) {
  if (!el || typeof el.appendChild !== "function" || typeof el.querySelector !== "function") return;

  var summaryEl = dxFind(el, "[data-dx-summary]");
  var undoButton = dxFind(el, "[data-dx-undo]");
  var protectedEl = dxFind(el, "[data-dx-protected]");
  var listEl = dxFind(el, "[data-dx-list]");
  var conflictsWrap = dxFind(el, "[data-dx-conflicts]");
  var conflictsList = dxFind(el, "[data-dx-conflicts-list]");

  var hasRun = Boolean(journalRun && typeof journalRun === "object");
  var runId = hasRun && typeof journalRun.runId === "string" ? journalRun.runId : "";
  el.__dxRunId = runId;
  if (typeof el.setAttribute === "function") el.setAttribute("data-dx-run-id", runId);
  if (undoButton) {
    undoButton.__dxRunId = runId;
    if (typeof undoButton.setAttribute === "function") undoButton.setAttribute("data-dx-run-id", runId);
  }

  var changes = [];
  if (hasRun && Array.isArray(journalRun.changes)) {
    journalRun.changes.forEach(function (change) {
      if (change && typeof change === "object") changes.push(change);
    });
  }

  if (listEl) listEl.textContent = "";
  if (conflictsList) conflictsList.textContent = "";
  if (conflictsWrap) conflictsWrap.hidden = true;
  if (protectedEl) {
    protectedEl.hidden = true;
    protectedEl.textContent = "";
  }

  if (!hasRun) {
    if (summaryEl) summaryEl.textContent = "Change history isn't available for this run.";
    dxSetSummaryChanged(summaryEl, false);
    if (undoButton) undoButton.disabled = true;
    return;
  }

  if (summaryEl) {
    if (changes.length === 0) {
      summaryEl.textContent = "No file changes yet. Changes the agent makes will appear here.";
    } else {
      var countText = changes.length === 1 ? "1 file changed." : changes.length + " files changed.";
      summaryEl.textContent = runId.length > 0 ? "Run " + runId + ": " + countText : countText;
    }
    dxSetSummaryChanged(summaryEl, changes.length > 0);
  }

  var protectedCount = 0;
  if (dxIsFiniteNumber(journalRun.protectedTouched)) protectedCount = journalRun.protectedTouched;
  else if (journalRun.protectedTouched === true) protectedCount = 1;
  if (protectedEl && protectedCount > 0) {
    protectedEl.hidden = false;
    protectedEl.textContent =
      protectedCount === 1 ? "1 protected file was touched." : protectedCount + " protected files were touched.";
  }

  var conflicts = dxConflictItems(journalRun, changes);
  if (conflictsWrap) conflictsWrap.hidden = conflicts.length === 0;
  conflicts.forEach(function (item) {
    dxAppendConflict(conflictsList, item);
  });

  changes.forEach(function (change) {
    dxAppendChange(listEl, change);
  });

  if (undoButton) undoButton.disabled = changes.length === 0;
}

if (typeof window !== "undefined") {
  window.dxRenderChanges = dxRenderChanges;
}

(function dxBindUndo() {
  if (typeof document === "undefined") return;
  if (document.__dxUndoDelegateBound) return;
  document.__dxUndoDelegateBound = true;
  document.addEventListener("click", function (event) {
    var target = event ? event.target : null;
    if (!target || typeof target.closest !== "function") return;
    var button = target.closest("[data-dx-undo]");
    if (!button || button.disabled) return;
    var runId = "";
    if (typeof button.getAttribute === "function") runId = button.getAttribute("data-dx-run-id") || "";
    if (!runId && typeof button.__dxRunId === "string") runId = button.__dxRunId;
    if (!runId && typeof button.closest === "function") {
      var section = button.closest("[data-dx-changes]");
      if (section && typeof section.getAttribute === "function") runId = section.getAttribute("data-dx-run-id") || "";
      if (!runId && section && typeof section.__dxRunId === "string") runId = section.__dxRunId;
    }
    button.dispatchEvent(
      new CustomEvent("dx-undo-request", { bubbles: true, detail: { runId: runId } })
    );
  });
})();
`,
};
