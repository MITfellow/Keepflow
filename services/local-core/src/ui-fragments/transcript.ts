/**
 * Transcript fragment (`id: "transcript"`) for the Local Core desktop shell.
 *
 * Reuses the ids and class names already rendered by `../ui.ts` — the
 * `chat-transcript` container, the `chat-message--*` kind classes,
 * `chat-details` lines, and `task-line` rows — so this fragment can replace
 * or augment that rendering without renaming the targets other code uses.
 * Dynamic text is always assigned through `textContent`, never inserted as
 * markup, so untrusted message and tool text cannot inject elements.
 *
 * Kinds for `window.dxAppendMessage(kind, text, options?)`:
 * - `user` — right-aligned bubble (own messages pin the view to latest).
 * - `assistant` — full-width plain block.
 * - `system` / `error` — centred muted line / error line.
 * - `tool` — consecutive tool lines group under one collapsed
 *   `details.dx-tool-group` whose summary carries the line count.
 * - `result` — summary card. A journaled-files count is read from a numeric
 *   third argument, or from `journalChanged` / `journal` / `filesChanged`
 *   on an options object (mirroring `journalChangedOf` in ui.ts); an
 *   event-like object may also be passed as `text`.
 * Any non-tool/non-result kind passed `{ verbose: true }` is wrapped in a
 * collapsed `details.dx-verbose` instead.
 *
 * Scroll-hold: appending sticks to the latest message only while the reader
 * is at (or near) the bottom. Scrolling up shows the "Latest" pill
 * (`#chat-transcript-latest`); new messages then leave the position alone
 * until the pill (or a new user message) jumps back to the bottom.
 */

const html = `<div class="dx-transcript-wrap">
  <div id="chat-transcript" class="chat-transcript dx-transcript" role="log" aria-live="polite" aria-label="Chat transcript"><p id="chat-transcript-empty" class="dx-transcript-empty">No messages yet.</p></div>
  <button type="button" id="chat-transcript-latest" class="dx-latest-pill" hidden>↓ Latest</button>
</div>`;

const css = `.dx-transcript-wrap { position: relative; min-width: 0; }
.dx-transcript-wrap .dx-transcript {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  min-height: 8rem;
  max-height: 36rem;
  overflow-y: auto;
  margin-bottom: 1rem;
  padding: 0.25rem;
}
.dx-transcript-empty { align-self: center; margin: 1rem auto; color: var(--muted, #515154); text-align: center; }
.dx-msg {
  max-width: 88%;
  margin: 0;
  padding: 0.625rem 0.875rem;
  border: 1px solid var(--border, #d2d2d7);
  border-radius: 12px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.dx-msg--user { align-self: flex-end; background: var(--inset, #f5f5f7); color: var(--ink, #1d1d1f); border-bottom-right-radius: 4px; }
.dx-msg--assistant { align-self: stretch; max-width: none; padding: 0.625rem 0; border: 0; border-radius: 0; background: transparent; }
.dx-msg--system { align-self: stretch; max-width: none; padding: 0.25rem 0; border: 0; background: none; color: var(--muted, #515154); font-size: 0.875rem; text-align: center; }
.dx-msg--error { align-self: stretch; max-width: none; border-color: var(--danger-ink, #b3261e); background: var(--paper, #ffffff); color: var(--danger-ink, #b3261e); }
.dx-tool-group,
.dx-verbose {
  align-self: stretch;
  border: 1px solid var(--border, #d2d2d7);
  border-radius: 12px;
  padding: 0.5rem 0.875rem;
  background: var(--paper, #ffffff);
}
.dx-tool-group summary,
.dx-verbose summary {
  display: flex;
  align-items: center;
  min-height: 44px;
  cursor: pointer;
  font-weight: 600;
}
.dx-tool-line {
  margin: 0;
  padding: 0.375rem 0;
  border-top: 1px solid var(--border, #d2d2d7);
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.875rem;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.dx-tool-line:first-child { border-top: 0; }
.dx-verbose .dx-msg--user { margin-left: auto; }
.dx-result-card {
  align-self: stretch;
  border: 1px solid var(--border-strong, #86868b);
  border-radius: 12px;
  padding: 1rem;
  background: var(--paper, #ffffff);
}
.dx-result-body { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.dx-result-journal {
  display: inline-block;
  margin: 0.75rem 0 0;
  padding: 0.25rem 0.75rem;
  border: 1px solid var(--border-strong, #86868b);
  border-radius: 999px;
  background: var(--inset, #f5f5f7);
  font-weight: 600;
}
.dx-latest-pill {
  position: absolute;
  right: 0.75rem;
  bottom: 0.75rem;
  z-index: 2;
  min-height: 44px;
  padding: 0.5rem 1rem;
  border: 1px solid var(--ink, #1d1d1f);
  border-radius: 999px;
  background: var(--ink, #1d1d1f);
  color: var(--paper, #ffffff);
  font: inherit;
  font-weight: 600;
  cursor: pointer;
}
.dx-latest-pill:hover { background: #3a3a3c; }
.dx-transcript-wrap :focus-visible { outline: 3px solid var(--accent, #0066cc); outline-offset: 2px; }
.dx-transcript-wrap [hidden] { display: none !important; }
@media (max-width: 767px) {
  .dx-msg--user { max-width: 94%; }
  .dx-result-card { padding: 0.75rem; }
  .dx-transcript-wrap .dx-transcript { max-height: 28rem; }
}
@media (prefers-reduced-motion: reduce) {
  .dx-transcript-wrap .dx-transcript { scroll-behavior: auto; }
}
`;

const js = `"use strict";
(function () {
  var dxRoot = typeof window !== "undefined" ? window : globalThis;
  var NL = String.fromCharCode(10);
  var dxStickToLatest = true;
  var dxBoundTranscript = null;
  var dxPillBound = false;

  function dxById(id) {
    return typeof document !== "undefined" ? document.getElementById(id) : null;
  }

  function dxTranscript() {
    return dxById("chat-transcript") || dxById("dx-transcript") || dxById("session-messages") || dxById("task-output");
  }

  function dxText(value) {
    if (typeof value === "string") return value;
    if (value === null || value === undefined) return "";
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    try {
      var encoded = JSON.stringify(value);
      return typeof encoded === "string" ? encoded : String(value);
    } catch (err) {
      return String(value);
    }
  }

  function dxKind(kind) {
    var k = typeof kind === "string" ? kind.trim().toLowerCase() : "";
    if (k === "human") return "user";
    if (k === "ai" || k === "model" || k === "bot") return "assistant";
    if (k === "info" || k === "status" || k === "notice") return "system";
    if (k === "exec" || k === "command" || k === "function") return "tool";
    if (k === "failure" || k === "warning" || k === "warn") return "error";
    if (k === "done") return "result";
    if (k === "user" || k === "assistant" || k === "system" || k === "tool" || k === "error" || k === "result") return k;
    return "system";
  }

  function dxOptions(arg) {
    if (typeof arg === "number" && isFinite(arg)) return { journalChanged: arg };
    if (arg && typeof arg === "object") return arg;
    return {};
  }

  /* Same shapes ui.ts accepts for a run result journal count. */
  function dxJournalChanged(source) {
    if (!source || typeof source !== "object") return null;
    if (typeof source.journalChanged === "number" && isFinite(source.journalChanged)) return source.journalChanged;
    if (typeof source.journal === "number" && isFinite(source.journal)) return source.journal;
    if (source.journal && typeof source.journal === "object" && typeof source.journal.changed === "number" && isFinite(source.journal.changed)) return source.journal.changed;
    if (typeof source.filesChanged === "number" && isFinite(source.filesChanged)) return source.filesChanged;
    return null;
  }

  function dxResultText(value, opts) {
    if (typeof value === "string" && value.length > 0) return value;
    if (value && typeof value === "object") {
      var parts = ["Result: " + (typeof value.status === "string" && value.status.length > 0 ? value.status : "finished") + "."];
      if (typeof value.sessionId === "string" && value.sessionId.length > 0) parts.push("Session: " + value.sessionId + ".");
      if (typeof value.runId === "string" && value.runId.length > 0) parts.push("Run: " + value.runId + ".");
      if (typeof value.steps === "number" && isFinite(value.steps)) parts.push("Steps: " + value.steps + ".");
      var out = "";
      if (value.output !== undefined && value.output !== null) out = dxText(value.output);
      else if (typeof value.text === "string") out = value.text;
      else if (typeof value.message === "string") out = value.message;
      if (out.length > 0) parts.push(out);
      return parts.join(" ");
    }
    if (opts && typeof opts.text === "string" && opts.text.length > 0) return opts.text;
    if (typeof value === "string") return value;
    return dxText(value);
  }

  function dxIsNearBottom(el) {
    if (!el) return true;
    return el.scrollHeight - el.scrollTop - el.clientHeight <= 48;
  }

  function dxHasOverflow(el) {
    return Boolean(el) && el.scrollHeight > el.clientHeight + 48;
  }

  function dxUpdatePill() {
    var pill = dxById("chat-transcript-latest");
    if (!pill) return;
    pill.hidden = dxStickToLatest || !dxHasOverflow(dxTranscript());
  }

  function dxScrollLatest(el) {
    var target = el || dxTranscript();
    if (!target) return false;
    try { target.scrollTop = target.scrollHeight; } catch (err) { /* read-only fake */ }
    dxStickToLatest = true;
    dxUpdatePill();
    return true;
  }

  function dxBind(el) {
    if (!el || dxBoundTranscript === el) return;
    dxBoundTranscript = el;
    el.addEventListener("scroll", function () {
      dxStickToLatest = dxIsNearBottom(el);
      dxUpdatePill();
    });
  }

  function dxBindPill() {
    if (dxPillBound) return;
    var pill = dxById("chat-transcript-latest");
    if (!pill) return;
    dxPillBound = true;
    pill.addEventListener("click", function () {
      dxScrollLatest(dxTranscript());
    });
  }

  function dxInit() {
    dxBind(dxTranscript());
    dxBindPill();
    dxUpdatePill();
  }

  function dxRemoveEmpty(transcript) {
    var empty = dxById("chat-transcript-empty");
    if (empty && empty.parentNode === transcript) empty.parentNode.removeChild(empty);
  }

  function dxVerboseLabel(kind, opts) {
    if (opts && typeof opts.summary === "string" && opts.summary.length > 0) return opts.summary;
    if (kind === "user") return "User details";
    if (kind === "assistant") return "Assistant details";
    if (kind === "error") return "Error details";
    return "Event details";
  }

  function dxWrapVerbose(kind, inner, opts) {
    if (!opts || opts.verbose !== true) return inner;
    var details = document.createElement("details");
    details.className = "chat-details dx-verbose";
    details.setAttribute("data-dx-kind", kind);
    var summary = document.createElement("summary");
    summary.textContent = dxVerboseLabel(kind, opts);
    details.appendChild(summary);
    details.appendChild(inner);
    return details;
  }

  function dxAppendTool(transcript, text) {
    var group = null;
    var lines = null;
    var summary = null;
    var last = transcript.children && transcript.children.length > 0 ? transcript.children[transcript.children.length - 1] : null;
    if (last && typeof last.tagName === "string" && last.tagName.toLowerCase() === "details" && last.classList && last.classList.contains("dx-tool-group")) {
      var foundLines = last.getElementsByClassName ? last.getElementsByClassName("dx-tool-lines") : null;
      var foundSummaries = last.getElementsByTagName ? last.getElementsByTagName("summary") : null;
      if (foundLines && foundLines.length > 0 && foundSummaries && foundSummaries.length > 0) {
        group = last;
        lines = foundLines[0];
        summary = foundSummaries[0];
      }
    }
    if (!group) {
      group = document.createElement("details");
      group.className = "chat-details dx-tool-group";
      group.setAttribute("data-dx-kind", "tool");
      summary = document.createElement("summary");
      lines = document.createElement("div");
      lines.className = "dx-tool-lines";
      group.appendChild(summary);
      group.appendChild(lines);
      transcript.appendChild(group);
    }
    var line = document.createElement("p");
    line.className = "task-line dx-tool-line";
    line.textContent = text;
    lines.appendChild(line);
    var count = lines.children.length;
    summary.textContent = count === 1 ? "Tool activity (1 line)" : "Tool activity (" + count + " lines)";
    return group;
  }

  function dxAppendResultCard(transcript, text, opts, rawValue) {
    var changed = dxJournalChanged(rawValue && typeof rawValue === "object" ? rawValue : null);
    if (changed === null) changed = dxJournalChanged(opts);
    var card = document.createElement("div");
    card.className = "dx-result-card";
    card.setAttribute("data-dx-kind", "result");
    var body = document.createElement("p");
    body.className = "dx-result-body";
    body.textContent = text.length > 0 ? text : "Result: finished.";
    card.appendChild(body);
    if (changed !== null) {
      var journal = document.createElement("p");
      journal.className = "dx-result-journal";
      journal.textContent = "Files changed (journaled): " + changed;
      card.appendChild(journal);
    }
    transcript.appendChild(card);
    return card;
  }

  function dxAppendMessage(kind, text, options) {
    var transcript = dxTranscript();
    if (!transcript) return null;
    dxBind(transcript);
    dxBindPill();
    var normalizedKind = dxKind(kind);
    var opts = dxOptions(options);
    var displayText = normalizedKind === "result" ? dxResultText(text, opts) : dxText(text);
    var wasStuck = dxStickToLatest || dxIsNearBottom(transcript);
    dxRemoveEmpty(transcript);
    var appended = null;
    if (normalizedKind === "tool") {
      appended = dxAppendTool(transcript, displayText);
    } else if (normalizedKind === "result") {
      appended = dxAppendResultCard(transcript, displayText, opts, text);
    } else {
      var className = normalizedKind === "user"
        ? "chat-message chat-message--user dx-msg dx-msg--user"
        : normalizedKind === "assistant"
          ? "chat-message chat-message--assistant dx-msg dx-msg--assistant"
          : normalizedKind === "error"
            ? "chat-message chat-message--error dx-msg dx-msg--error"
            : "chat-message chat-message--system dx-msg dx-msg--system";
      var line = document.createElement("div");
      line.className = className;
      line.setAttribute("data-dx-kind", normalizedKind);
      line.textContent = displayText;
      appended = dxWrapVerbose(normalizedKind, line, opts);
      transcript.appendChild(appended);
    }
    if (normalizedKind === "user" || wasStuck) {
      dxStickToLatest = true;
      try { transcript.scrollTop = transcript.scrollHeight; } catch (err) { /* read-only fake */ }
    } else {
      dxStickToLatest = false;
    }
    dxUpdatePill();
    return appended;
  }

  function dxClearTranscript() {
    var transcript = dxTranscript();
    if (!transcript) return false;
    dxBind(transcript);
    transcript.textContent = "";
    var empty = document.createElement("p");
    empty.id = "chat-transcript-empty";
    empty.className = "dx-transcript-empty";
    empty.textContent = "No messages yet.";
    transcript.appendChild(empty);
    dxStickToLatest = true;
    dxUpdatePill();
    return true;
  }

  dxRoot.dxAppendMessage = dxAppendMessage;
  dxRoot.dxAppendResult = function (text, options) { return dxAppendMessage("result", text, options); };
  dxRoot.dxScrollToLatest = function () { return dxScrollLatest(dxTranscript()); };
  dxRoot.dxClearTranscript = dxClearTranscript;
  dxRoot.dxInitTranscript = dxInit;

  if (typeof document !== "undefined") {
    if (document.readyState === "loading" && typeof document.addEventListener === "function") {
      document.addEventListener("DOMContentLoaded", dxInit);
    } else {
      dxInit();
    }
  }
})();
`;

export const FRAGMENT = { id: "transcript", html, css, js };
