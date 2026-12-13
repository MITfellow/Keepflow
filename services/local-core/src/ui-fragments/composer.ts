/**
 * UI fragment: composer enhancements for the Local Core shell.
 *
 * Assembled by the integrator into the shell served from `src/ui.ts`
 * (ids and limits reused from the existing composer section there:
 * `#chat-input`, `#chat-attach`, `#chat-attach-button`,
 * `#chat-attach-note`, the `byId`/`setText`/`isTextAttachment`
 * helpers, `pendingAttachments` semantics, and the 65,536-byte /
 * 100,000-char attachment budget with the 10,000-char server limit).
 *
 * Integrator wiring:
 * 1. Insert `html` inside `#chat-form`, immediately after `#chat-input`
 *    (the `.composer-anchor` wrapper makes the mention listbox overlay
 *    the composer; if inserted elsewhere the listbox still renders,
 *    in-flow above the anchor). The fragment toolbar row
 *    (`.dx-composer-toolbar`: mention hint left, char count right)
 *    renders directly under the textarea.
 * 2. Append `css` to the served stylesheet and `js` to the served
 *    script (after the base shell JS if both are kept). The fragment
 *    must own the `#chat-attach` change/read path: drop the legacy
 *    `readAttachment`/`onAttachmentsChosen`/`updateAttachNote`
 *    listeners when adopting it, or files will be read twice. The
 *    fragment binds `#chat-attach-button` only when no legacy
 *    `onAttachmentsChosen` global is present (existing bindOnce
 *    logic; until the coordinator rewires ui.ts the legacy attach
 *    path in ui.ts keeps working unchanged).
 * 3. Visual shell (CSS hooks only; this fragment moves no existing
 *    ui.ts nodes): class `dx-composer` on `#chat-form` (already in
 *    ui.ts) for the ONE rounded-20 card over its existing children
 *    (`#chat-input` top, hint/char-count row, bottom toolbar).
 *    Dense Codex metrics are intentional for mouse-driven desktop
 *    chrome: 36px circular attach/send, 32px pills, 28px chips
 *    (below the 44px floor elsewhere; focus-visible rings kept).
 *    Coordinator hooks (done in ui.ts: labels `visually-hidden`,
 *    attach label "+" with aria-label, send label "↑" with
 *    aria-label): still to add ONE wrapper
 *    `<div class="dx-composer-bottom-row">` around `.chat-controls`
 *    and `.chat-actions` inside `#chat-form`, DOM order: attach
 *    button first, then `.chat-controls`, then `.chat-actions`
 *    with `#chat-send` moved after stop/undo/close so tab order
 *    matches visual order. The CSS flattens both rows
 *    (display:contents) into that single flex row and orders
 *    attach, agent pills, secondary buttons, send (margin-left:
 *    auto). Without the wrapper the stacked rows stay dense and
 *    inline. Optional: rows="2" on `#chat-input` (CSS min-height
 *    is 48px either way). Optional class aliases on existing
 *    nodes only: `dx-composer-send` on `#chat-send` (never a
 *    second send button), `dx-composer-pill` on mode/model
 *    selects, `dx-composer-actions` on `.chat-actions`. Every
 *    `dx-*` class is paired with the legacy `composer-*` class
 *    so existing markup/tests keep working.
 * 4. Supply mention items before or after load by assigning
 *    `window.dxMentionItems = [{ label, kind, insert }, ...]`
 *    (integrator builds this from `GET /v1/local-agents`), or call
 *    `window.dxComposer.setMentionItems(items)` whenever the list
 *    refreshes. The array is re-read on every keystroke.
 * 5. On send (coordinator slice in ui.ts): call
 *    `window.dxComposer.getComposedText()` (expands pasted blocks,
 *    appends attachment contents and the same binary/too-large
 *    markers as ui.ts) or `getText()` + `getAttachments()`, then
 *    `window.dxComposer.clear()` after a successful send, and drop
 *    the legacy `pendingAttachments`/`composeChatText` path so
 *    files are not read or composed twice. The fragment never
 *    sends anything itself and never disables the send button;
 *    the 9,000-char hint is advisory (server limit remains 10,000).
 *
 * All dynamic strings are inserted with textContent only.
 */

export interface UiFragment {
  readonly id: string;
  readonly html: string;
  readonly css: string;
  readonly js: string;
}

const html = `<div class="composer-anchor dx-composer-anchor">
  <div id="composer-attachments" class="composer-attachments dx-composer-attachments" role="group" aria-label="Attached files" hidden></div>
  <div id="composer-pasted" class="composer-pasted dx-composer-pasted" role="group" aria-label="Pasted text blocks" hidden></div>
  <ul id="composer-mentions" class="composer-mentions dx-composer-mentions" role="listbox" aria-label="Mention suggestions" hidden></ul>
  <div class="dx-composer-toolbar">
    <span class="dx-composer-hint fine-print">@ to mention</span>
    <p id="composer-char-count" class="composer-char-count dx-composer-char-count fine-print"></p>
  </div>
</div>`;

const css = `.composer-anchor, .dx-composer-anchor { position: relative; }
.dx-composer { position: relative; border: 1px solid var(--border, #d2d2d7); border-radius: 20px; background: var(--paper, #ffffff); padding: 14px 14px 10px; }
.dx-composer--drag-over { border-color: var(--accent, #0066cc); background: var(--accent-soft, #e8f1fb); }
.dx-composer .field { margin: 0; }
.dx-composer .field label.visually-hidden, .dx-composer .visually-hidden, .dx-composer .dx-composer-visually-hidden { position: absolute !important; width: 1px; height: 1px; margin: 0; padding: 0; overflow: hidden; clip: rect(0 0 0 0); clip-path: inset(50%); border: 0; white-space: nowrap; }
.dx-composer #chat-input { display: block; width: 100%; border: 0; border-radius: 12px; background: transparent; resize: vertical; font-size: 14px; line-height: 1.5; font-family: inherit; color: inherit; min-height: 36px; height: auto; padding: 4px 4px 8px; }
.dx-composer #chat-input::placeholder { color: var(--muted, #515154); }
.dx-composer .chat-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 0; }
.dx-composer .chat-controls .field { display: flex; align-items: center; flex: 0 1 auto; min-width: 0; margin: 0; }
.dx-composer .chat-controls select { width: auto; min-width: 0; }
.dx-composer-pill { height: 32px; min-height: 32px; font-size: 13px; line-height: 1.2; padding: 0 28px 0 12px; border-radius: 999px; background: var(--inset, #f5f5f7); border: 1px solid transparent; color: var(--ink, #1d1d1f); width: auto; flex: none; overflow: hidden; text-overflow: ellipsis; }
.dx-composer #chat-mode, .dx-composer #chat-agent-select { height: 28px; min-height: 28px; font-size: 12.5px; line-height: 1.2; padding: 0 18px 0 0; border-radius: 0; background: transparent; border: 0; color: var(--ink, #1d1d1f); width: auto; flex: none; overflow: hidden; text-overflow: ellipsis; }
.dx-composer #chat-mode { max-width: 180px; }
.dx-composer #chat-agent-select { max-width: 180px; }
.dx-composer-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; min-height: 16px; margin-top: 2px; line-height: 1.4; }
.dx-composer-hint, .dx-composer .dx-composer-hint { color: var(--muted, #515154); font-size: 11px; line-height: 1.4; }
.dx-composer .chat-actions, .dx-composer-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 8px 0 0; }
.dx-composer .chat-actions [hidden] { display: none !important; }
.dx-composer #chat-attach-button, .dx-composer-attach { display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto; width: 28px; height: 28px; min-width: 28px; min-height: 28px; padding: 0; margin-right: 0; border: 0; border-radius: 8px; background: transparent; color: var(--muted, #515154); font-size: 18px; line-height: 1; cursor: pointer; }
.dx-composer #chat-attach-button:hover, .dx-composer-attach:hover { background: var(--inset, #f5f5f7); color: var(--ink, #1d1d1f); }
.dx-composer #chat-send, .dx-composer-send { display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto; width: 32px; height: 32px; min-width: 32px; min-height: 32px; padding: 0; margin-left: auto; border-radius: 50%; font-size: 16px; line-height: 1; cursor: pointer; }
.dx-composer #chat-send:disabled { background: var(--inset, #f5f5f7); color: var(--muted, #515154); border: 1px solid transparent; cursor: not-allowed; }
.dx-composer #chat-send:disabled:hover { background: var(--inset, #f5f5f7); }
:root[data-theme="dark"] .dx-composer #chat-send:disabled { background: #3a3a3f; color: #d1d1d6; }
.dx-composer .chat-actions #chat-stop, .dx-composer .chat-actions #chat-undo, .dx-composer .chat-actions #chat-close, .dx-composer .chat-actions #chat-queue, .dx-composer .chat-actions #chat-steer { height: 32px; min-height: 32px; padding: 0 12px; font-size: 13px; line-height: 1.2; border-radius: 999px; background: var(--inset, #f5f5f7); border: 1px solid transparent; color: var(--ink, #1d1d1f); flex: 0 0 auto; cursor: pointer; }
.dx-composer-bottom-row, .dx-composer-toolbar-row { display: flex; flex-wrap: nowrap; align-items: center; gap: 8px; margin-top: 8px; }
.dx-composer-bottom-row .chat-controls, .dx-composer-bottom-row .chat-actions, .dx-composer-toolbar-row .chat-controls, .dx-composer-toolbar-row .chat-actions { display: contents; }
.dx-composer-bottom-row .chat-controls .field, .dx-composer-toolbar-row .chat-controls .field { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 8px 0 10px; border: 1px solid var(--border, #d2d2d7); border-radius: 999px; background: transparent; flex: 0 0 auto; min-width: 0; }
.dx-composer .dx-pill-icon { flex: 0 0 auto; color: var(--muted, #515154); }
:root[data-theme="dark"] .dx-composer-bottom-row .chat-controls .field { border-color: rgba(255,255,255,0.12); }
.dx-composer-bottom-row .chat-controls .field:focus-within { border-color: var(--border-strong, #86868b); }
.dx-composer-bottom-row .field:has(#chat-mode), .dx-composer-toolbar-row .field:has(#chat-mode) { order: 2; }
.dx-composer-bottom-row .field:has(#chat-agent-select), .dx-composer-toolbar-row .field:has(#chat-agent-select) { order: 3; }
.dx-composer-bottom-row #chat-attach-button, .dx-composer-toolbar-row #chat-attach-button { order: 1; }
.dx-composer-bottom-row #chat-queue, .dx-composer-bottom-row #chat-steer, .dx-composer-bottom-row #chat-stop, .dx-composer-bottom-row #chat-undo, .dx-composer-bottom-row #chat-close, .dx-composer-toolbar-row #chat-queue, .dx-composer-toolbar-row #chat-steer, .dx-composer-toolbar-row #chat-stop, .dx-composer-toolbar-row #chat-undo, .dx-composer-toolbar-row #chat-close { order: 5; }
.dx-composer-bottom-row #chat-send, .dx-composer-toolbar-row #chat-send { order: 6; }
.dx-composer #chat-attach-note { margin: 4px 0 0; font-size: 11px; line-height: 1.4; }
.dx-composer #chat-attach-note:empty, .dx-composer #chat-form-state:empty { display: none; }
.dx-composer #chat-form-state { margin: 4px 0 0; }
.composer-attachments, .dx-composer-attachments { display: flex; flex-wrap: wrap; gap: 0.5rem; margin: 0 0 0.5rem; }
.composer-pasted, .dx-composer-pasted { display: flex; flex-direction: column; gap: 0.5rem; margin: 0 0 0.5rem; }
.composer-attachments[hidden], .dx-composer-attachments[hidden], .composer-pasted[hidden], .dx-composer-pasted[hidden], .composer-mentions[hidden], .dx-composer-mentions[hidden], .composer-paste-preview[hidden], .dx-composer-paste-preview[hidden] { display: none !important; }
.composer-paste-block, .dx-composer-paste-block { display: flex; flex-direction: column; gap: 0.375rem; min-width: 0; }
.composer-chip, .dx-composer-chip { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; height: 28px; min-height: 28px; padding: 0 4px 0 10px; border: 1px solid var(--border-strong, #86868b); border-radius: 999px; background: var(--inset, #f5f5f7); color: var(--ink, #1d1d1f); font-size: 12px; line-height: 1.2; max-width: 100%; }
.composer-paste-block .composer-chip, .dx-composer-paste-block .dx-composer-chip { align-self: flex-start; height: auto; min-height: 28px; padding-right: 4px; }
.composer-chip-name, .dx-composer-chip-name { font-weight: 600; overflow-wrap: anywhere; }
.composer-chip-size, .dx-composer-chip-size { color: var(--muted, #515154); white-space: nowrap; }
.composer-chip-note, .dx-composer-chip-note { color: var(--danger-ink, #b3261e); font-weight: 600; white-space: nowrap; }
.composer-chip-remove, .dx-composer-chip-remove { display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto; width: 24px; height: 24px; min-width: 24px; min-height: 24px; padding: 0; border: 1px solid transparent; border-radius: 999px; background: none; color: inherit; font: inherit; font-size: 14px; line-height: 1; cursor: pointer; }
.composer-chip-remove:hover, .dx-composer-chip-remove:hover { background: var(--paper, #ffffff); border-color: var(--border, #d2d2d7); }
.composer-paste-toggle, .dx-composer-paste-toggle { min-height: 24px; padding: 2px 4px; border: 0; background: none; color: inherit; font: inherit; font-size: 12px; font-weight: 600; text-align: left; cursor: pointer; overflow-wrap: anywhere; }
.composer-paste-preview, .dx-composer-paste-preview { margin: 0; max-height: 12rem; overflow: auto; padding: 0.625rem; border: 1px solid var(--border, #d2d2d7); border-radius: 8px; background: var(--paper, #ffffff); color: var(--ink, #1d1d1f); font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; font-size: 0.875rem; white-space: pre-wrap; overflow-wrap: anywhere; }
.composer-mentions, .dx-composer-mentions { position: absolute; left: 0; right: 0; bottom: 100%; z-index: 30; margin: 0 0 6px; padding: 4px; list-style: none; max-height: 16rem; overflow-y: auto; background: var(--paper, #ffffff); border: 1px solid var(--border-strong, #86868b); border-radius: 12px; font-size: 13px; }
.composer-mention-option, .dx-composer-mention-option { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-height: 32px; padding: 8px 10px; border-radius: 8px; font-size: 13px; line-height: 1.35; cursor: pointer; overflow-wrap: anywhere; }
.composer-mention-option--active, .dx-composer-mention-option--active { background: var(--inset, #f5f5f7); }
.composer-mention-label, .dx-composer-mention-label { font-weight: 600; font-size: 13px; border-radius: 999px; padding: 2px 8px; background: var(--accent-soft, #e9eefc); color: var(--accent, #0066cc); }
.composer-mention-kind, .dx-composer-mention-kind { color: var(--muted, #515154); font-size: 12px; }
.composer-char-count, .dx-composer-char-count { margin: 0 0 0 auto; font-size: 11px; line-height: 1.4; color: var(--muted, #515154); }
.dx-composer .composer-char-count, .dx-composer .dx-composer-char-count { margin: 0 0 0 auto; font-size: 11px; line-height: 1.4; color: var(--muted, #515154); }
.composer-char-count--over, .dx-composer-char-count--over, .dx-composer .composer-char-count--over, .dx-composer .dx-composer-char-count--over { color: var(--danger-ink, #b3261e); font-weight: 600; }
.composer-chip-remove:focus-visible, .dx-composer-chip-remove:focus-visible, .composer-paste-toggle:focus-visible, .dx-composer-paste-toggle:focus-visible, .dx-composer #chat-input:focus-visible, .dx-composer #chat-mode:focus-visible, .dx-composer #chat-agent-select:focus-visible, .dx-composer #chat-send:focus-visible, .dx-composer-send:focus-visible, .dx-composer #chat-attach-button:focus-visible, .dx-composer #chat-stop:focus-visible, .dx-composer #chat-undo:focus-visible, .dx-composer #chat-close:focus-visible, .dx-composer #chat-queue:focus-visible, .dx-composer #chat-steer:focus-visible { outline: 3px solid var(--accent, #0066cc); outline-offset: 2px; }
`;

const js = `"use strict";
(function () {
  if (window.dxComposer) return;
  var NL = String.fromCharCode(10);
  var CR = String.fromCharCode(13);
  var COMPOSER_CHAR_LIMIT = 9000;
  var PASTE_CHAR_THRESHOLD = 2000;
  var PASTE_LINE_THRESHOLD = 20;
  var MAX_ATTACH_FILE_BYTES = 65536;
  var MAX_ATTACH_TOTAL_CHARS = 100000;
  var MAX_CHAT_TEXT_CHARS = 10000;
  var MAX_MENTION_ITEMS = 10;

  var attachments = [];
  var pastedBlocks = [];
  var attachCounter = 0;
  var pasteCounter = 0;

  var mentionMatches = [];
  var mentionActiveIndex = 0;
  var mentionContext = null;
  var mentionDismissedKey = "";
  var lastMentionKey = "";

  var legacyIsTextAttachment = typeof isTextAttachment === "function" ? isTextAttachment : null;
  var legacyAttachHandler = typeof window.onAttachmentsChosen === "function";

  function byId(id) { return document.getElementById(id); }
  function dxcInput() { return byId("chat-input"); }
  function dxcFileInput() { return byId("chat-attach"); }
  function setText(id, text) {
    var el = byId(id);
    if (el) el.textContent = text;
  }

  function isTextAttachment(file) {
    if (legacyIsTextAttachment) {
      try { return Boolean(legacyIsTextAttachment(file)); } catch (err) { /* fall through to local check */ }
    }
    var type = file && typeof file.type === "string" ? file.type : "";
    if (type.indexOf("text/") === 0) return true;
    var name = file && typeof file.name === "string" ? file.name.toLowerCase() : "";
    var exts = [".txt", ".md", ".markdown", ".json", ".csv", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rb", ".go", ".rs", ".java", ".c", ".h", ".cpp", ".html", ".css", ".xml", ".yaml", ".yml", ".toml", ".ini", ".log", ".sh"];
    for (var i = 0; i < exts.length; i += 1) {
      if (name.slice(-exts[i].length) === exts[i]) return true;
    }
    return false;
  }

  function formatSize(bytes) {
    var size = typeof bytes === "number" && isFinite(bytes) && bytes > 0 ? bytes : 0;
    if (size < 1024) return size + " B";
    if (size < 1024 * 1024) return Math.round(size / 102.4) / 10 + " KB";
    return Math.round(size / 104857.6) / 10 + " MB";
  }

  function countLines(text) {
    if (typeof text !== "string" || text.length === 0) return 0;
    var normalized = text.split(CR + NL).join(NL).split(CR).join(NL);
    var parts = normalized.split(NL);
    if (normalized.charAt(normalized.length - 1) === NL) parts.pop();
    return parts.length;
  }

  function updateAttachNote() {
    var note = byId("chat-attach-note");
    if (!note) return;
    if (attachments.length === 0) {
      note.textContent = "";
      return;
    }
    var sent = [];
    var held = [];
    attachments.forEach(function (att) {
      if (att.pending) return;
      if (att.binary || att.tooLarge || att.content === null) {
        held.push(att.name);
      } else {
        sent.push(att.name);
      }
    });
    var text = "";
    if (sent.length > 0) text = "Attached: " + sent.join(", ") + " — included when you send.";
    if (held.length > 0) {
      if (text.length > 0) text += " ";
      text += "Not sent: " + held.join(", ") + " (marked on the chip).";
    }
    note.textContent = text;
  }

  function renderAttachments() {
    var row = byId("composer-attachments");
    if (row) {
      row.textContent = "";
      row.hidden = attachments.length === 0;
      attachments.forEach(function (att) {
        var chip = document.createElement("span");
        chip.className = "composer-chip dx-composer-chip";

        var nameEl = document.createElement("span");
        nameEl.className = "composer-chip-name dx-composer-chip-name";
        nameEl.textContent = att.name;
        chip.appendChild(nameEl);

        var sizeEl = document.createElement("span");
        sizeEl.className = "composer-chip-size dx-composer-chip-size";
        sizeEl.textContent = formatSize(att.size);
        chip.appendChild(sizeEl);

        var noteText = "";
        if (att.pending) {
          noteText = "reading…";
        } else if (att.binary) {
          noteText = "binary, not sent";
        } else if (att.tooLarge) {
          noteText = "too large, not sent";
        }
        if (noteText.length > 0) {
          var noteEl = document.createElement("span");
          noteEl.className = "composer-chip-note dx-composer-chip-note";
          noteEl.textContent = noteText;
          chip.appendChild(noteEl);
        }

        var removeButton = document.createElement("button");
        removeButton.type = "button";
        removeButton.className = "composer-chip-remove dx-composer-chip-remove";
        removeButton.textContent = "×";
        removeButton.setAttribute("aria-label", "Remove " + att.name);
        removeButton.addEventListener("click", function () {
          removeAttachment(att);
        });
        chip.appendChild(removeButton);

        row.appendChild(chip);
      });
    }
    updateAttachNote();
  }

  function removeAttachment(att) {
    var index = attachments.indexOf(att);
    if (index >= 0) attachments.splice(index, 1);
    var fileInput = dxcFileInput();
    if (fileInput) fileInput.value = "";
    renderAttachments();
  }

  function addAttachmentFile(file) {
    if (!file) return;
    attachCounter += 1;
    var name = typeof file.name === "string" && file.name.length > 0 ? file.name : "attachment";
    var size = typeof file.size === "number" ? file.size : 0;
    var textLike = isTextAttachment(file);
    var entry = {
      id: "attach-" + attachCounter,
      name: name,
      size: size,
      type: typeof file.type === "string" ? file.type : "",
      binary: !textLike,
      tooLarge: Boolean(textLike && size > MAX_ATTACH_FILE_BYTES),
      content: null,
      pending: false,
    };
    attachments.push(entry);
    if (!textLike || size > MAX_ATTACH_FILE_BYTES) {
      renderAttachments();
      return;
    }
    entry.pending = true;
    renderAttachments();
    var reader = new FileReader();
    reader.onload = function () {
      entry.content = String(reader.result || "");
      entry.pending = false;
      renderAttachments();
    };
    reader.onerror = function () {
      entry.content = null;
      entry.binary = true;
      entry.pending = false;
      renderAttachments();
    };
    reader.readAsText(file);
  }

  function onAttachmentsChosen() {
    var input = dxcFileInput();
    if (!input || !input.files) return;
    for (var i = 0; i < input.files.length; i += 1) addAttachmentFile(input.files[i]);
  }

  function renderPastedBlocks() {
    var row = byId("composer-pasted");
    if (!row) return;
    row.textContent = "";
    row.hidden = pastedBlocks.length === 0;
    pastedBlocks.forEach(function (block) {
      var wrap = document.createElement("div");
      wrap.className = "composer-paste-block dx-composer-paste-block";

      var head = document.createElement("span");
      head.className = "composer-chip composer-paste-chip dx-composer-chip dx-composer-paste-chip";

      var previewId = "composer-paste-preview-" + block.id;
      var toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "composer-paste-toggle dx-composer-paste-toggle";
      toggle.textContent = block.placeholder;
      toggle.setAttribute("aria-expanded", block.expanded ? "true" : "false");
      toggle.setAttribute("aria-controls", previewId);
      toggle.setAttribute("aria-label", block.placeholder + " — show or hide pasted text");
      head.appendChild(toggle);

      var removeButton = document.createElement("button");
      removeButton.type = "button";
      removeButton.className = "composer-chip-remove dx-composer-chip-remove";
      removeButton.textContent = "×";
      removeButton.setAttribute("aria-label", "Remove pasted text block");
      removeButton.addEventListener("click", function () {
        removePastedBlock(block);
      });
      head.appendChild(removeButton);
      wrap.appendChild(head);

      var preview = document.createElement("pre");
      preview.className = "composer-paste-preview dx-composer-paste-preview";
      preview.id = previewId;
      preview.hidden = !block.expanded;
      preview.textContent = block.text;
      wrap.appendChild(preview);

      toggle.addEventListener("click", function () {
        block.expanded = !block.expanded;
        preview.hidden = !block.expanded;
        toggle.setAttribute("aria-expanded", block.expanded ? "true" : "false");
      });

      row.appendChild(wrap);
    });
  }

  function removePastedBlock(block) {
    var index = pastedBlocks.indexOf(block);
    if (index >= 0) pastedBlocks.splice(index, 1);
    var input = dxcInput();
    if (input) {
      var at = input.value.indexOf(block.placeholder);
      if (at >= 0) {
        input.value = input.value.slice(0, at) + input.value.slice(at + block.placeholder.length);
      }
      if (typeof input.setSelectionRange === "function" && typeof input.selectionStart === "number") {
        try { input.setSelectionRange(input.selectionStart, input.selectionStart); } catch (err) { /* selection unavailable */ }
      }
      if (typeof input.focus === "function") input.focus();
    }
    renderPastedBlocks();
    updateCharCount();
  }

  function syncPastedBlocks() {
    var input = dxcInput();
    if (!input) return false;
    var value = input.value;
    var from = 0;
    var kept = [];
    pastedBlocks.forEach(function (block) {
      var idx = value.indexOf(block.placeholder, from);
      if (idx >= 0) {
        kept.push(block);
        from = idx + block.placeholder.length;
      }
    });
    if (kept.length === pastedBlocks.length) return false;
    pastedBlocks.length = 0;
    kept.forEach(function (block) { pastedBlocks.push(block); });
    renderPastedBlocks();
    return true;
  }

  function effectiveLength() {
    var input = dxcInput();
    var value = input ? input.value : "";
    var len = value.length;
    var from = 0;
    pastedBlocks.forEach(function (block) {
      var idx = value.indexOf(block.placeholder, from);
      if (idx >= 0) {
        len += block.text.length - block.placeholder.length;
        from = idx + block.placeholder.length;
      }
    });
    return len;
  }

  function updateCharCount() {
    var el = byId("composer-char-count");
    if (!el) return;
    var count = effectiveLength();
    if (count >= COMPOSER_CHAR_LIMIT) {
      el.textContent = count + " / " + COMPOSER_CHAR_LIMIT + " characters — limit reached. Shorten the message before sending.";
      el.classList.add("composer-char-count--over");
      el.classList.add("dx-composer-char-count--over");
    } else {
      el.textContent = count + " / " + COMPOSER_CHAR_LIMIT + " characters";
      el.classList.remove("composer-char-count--over");
      el.classList.remove("dx-composer-char-count--over");
    }
  }

  function expandPastedText(text) {
    var out = typeof text === "string" ? text : dxcInput() ? dxcInput().value : "";
    var from = 0;
    pastedBlocks.forEach(function (block) {
      var idx = out.indexOf(block.placeholder, from);
      if (idx >= 0) {
        out = out.slice(0, idx) + block.text + out.slice(idx + block.placeholder.length);
        from = idx + block.text.length;
      }
    });
    return out;
  }

  function getComposedText() {
    var input = dxcInput();
    var text = expandPastedText(input ? input.value : "");
    var truncated = false;
    attachments.forEach(function (att) {
      if (att.pending) return;
      if (att.content === null) {
        text += att.tooLarge
          ? NL + NL + "[Attachment: " + att.name + " (too large, not sent)]"
          : NL + NL + "[Attachment: " + att.name + " (binary, not sent)]";
        return;
      }
      var header = NL + NL + "[Attachment: " + att.name + "]" + NL;
      var budget = Math.min(MAX_ATTACH_TOTAL_CHARS, MAX_CHAT_TEXT_CHARS);
      var room = budget - text.length - header.length;
      if (room <= 0) {
        text += NL + "[Attachment omitted: size limit reached]";
        truncated = true;
        return;
      }
      if (att.content.length > room) {
        text += header + att.content.slice(0, room) + NL + "[Attachment truncated: size limit reached]";
        truncated = true;
      } else {
        text += header + att.content;
      }
    });
    if (text.length > MAX_CHAT_TEXT_CHARS) {
      text = text.slice(0, MAX_CHAT_TEXT_CHARS - 64) + NL + "[Message truncated to the 10000 character limit]";
      truncated = true;
    }
    return { text: text, truncated: truncated };
  }

  function clearComposer() {
    attachments.length = 0;
    pastedBlocks.length = 0;
    var fileInput = dxcFileInput();
    if (fileInput) fileInput.value = "";
    var input = dxcInput();
    if (input) input.value = "";
    closeMention();
    renderAttachments();
    renderPastedBlocks();
    updateCharCount();
  }

  function normalizeMentionItems(raw) {
    if (!Array.isArray(raw)) return [];
    var out = [];
    raw.forEach(function (item) {
      if (!item || typeof item !== "object") return;
      if (typeof item.label !== "string" || item.label.trim().length === 0) return;
      var label = item.label;
      var insert = typeof item.insert === "string" && item.insert.length > 0
        ? item.insert
        : label.charAt(0) === "@" ? label : "@" + label;
      out.push({
        label: label,
        kind: typeof item.kind === "string" ? item.kind : "",
        insert: insert,
      });
    });
    return out;
  }

  function findMentionContext(value, cursor) {
    if (typeof value !== "string" || typeof cursor !== "number" || cursor < 0) return null;
    var end = Math.min(cursor, value.length);
    var i = end - 1;
    while (i >= 0) {
      var ch = value.charAt(i);
      if (ch === "@") {
        if (i === 0) return { start: i, query: value.slice(i + 1, end) };
        var before = value.charAt(i - 1);
        if (before === " " || before === NL || before === CR || before === String.fromCharCode(9)) {
          return { start: i, query: value.slice(i + 1, end) };
        }
        return null;
      }
      if (ch === " " || ch === NL || ch === CR || ch === String.fromCharCode(9)) return null;
      i -= 1;
    }
    return null;
  }

  function closeMention() {
    mentionContext = null;
    mentionMatches = [];
    mentionActiveIndex = 0;
    lastMentionKey = "";
    var list = byId("composer-mentions");
    if (list) {
      list.hidden = true;
      list.textContent = "";
    }
    var input = dxcInput();
    if (input) {
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-activedescendant");
    }
  }

  function renderMentions() {
    var list = byId("composer-mentions");
    if (!list) return;
    list.textContent = "";
    if (!mentionContext || mentionMatches.length === 0) {
      list.hidden = true;
      var input = dxcInput();
      if (input) {
        input.setAttribute("aria-expanded", "false");
        input.removeAttribute("aria-activedescendant");
      }
      return;
    }
    mentionMatches.forEach(function (item, idx) {
      var li = document.createElement("li");
      li.className = "composer-mention-option dx-composer-mention-option" + (idx === mentionActiveIndex ? " composer-mention-option--active dx-composer-mention-option--active" : "");
      li.id = "composer-mention-" + idx;
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", idx === mentionActiveIndex ? "true" : "false");
      li.setAttribute("data-index", String(idx));
      var labelEl = document.createElement("span");
      labelEl.className = "composer-mention-label dx-composer-mention-label";
      labelEl.textContent = item.label;
      li.appendChild(labelEl);
      if (item.kind.length > 0) {
        var kindEl = document.createElement("span");
        kindEl.className = "composer-mention-kind dx-composer-mention-kind";
        kindEl.textContent = " · " + item.kind;
        li.appendChild(kindEl);
      }
      list.appendChild(li);
    });
    list.hidden = false;
    var activeInput = dxcInput();
    if (activeInput) {
      activeInput.setAttribute("aria-expanded", "true");
      activeInput.setAttribute("aria-controls", "composer-mentions");
      activeInput.setAttribute("aria-activedescendant", "composer-mention-" + mentionActiveIndex);
    }
  }

  function updateMentions() {
    var input = dxcInput();
    if (!input) return;
    var cursor = typeof input.selectionStart === "number" ? input.selectionStart : input.value.length;
    var ctx = findMentionContext(input.value, cursor);
    if (!ctx) {
      mentionDismissedKey = "";
      closeMention();
      return;
    }
    mentionContext = ctx;
    var key = ctx.start + ":" + ctx.query;
    if (key === mentionDismissedKey) {
      mentionMatches = [];
      renderMentions();
      return;
    }
    if (key !== lastMentionKey) {
      mentionActiveIndex = 0;
      lastMentionKey = key;
    }
    var q = ctx.query.toLowerCase();
    var items = normalizeMentionItems(window.dxMentionItems);
    mentionMatches = items.filter(function (item) {
      var bare = item.label.charAt(0) === "@" ? item.label.slice(1).toLowerCase() : item.label.toLowerCase();
      var haystack = (item.label + " " + item.kind).toLowerCase();
      return q.length === 0 || bare.indexOf(q) >= 0 || haystack.indexOf(q) >= 0;
    }).slice(0, MAX_MENTION_ITEMS);
    if (mentionActiveIndex >= mentionMatches.length) mentionActiveIndex = 0;
    renderMentions();
  }

  function setMentionItems(items) {
    window.dxMentionItems = Array.isArray(items) ? items.slice() : [];
    updateMentions();
  }

  function insertMention(item) {
    var input = dxcInput();
    if (!input || !mentionContext || !item) return;
    var start = mentionContext.start;
    var end = typeof input.selectionStart === "number" ? input.selectionStart : input.value.length;
    var insertText = item.insert;
    var lastChar = insertText.charAt(insertText.length - 1);
    var suffix = lastChar === " " || lastChar === NL ? "" : " ";
    input.value = input.value.slice(0, start) + insertText + suffix + input.value.slice(end);
    var caret = start + insertText.length + suffix.length;
    try { input.setSelectionRange(caret, caret); } catch (err) { /* selection unavailable */ }
    closeMention();
    if (typeof input.focus === "function") input.focus();
    syncPastedBlocks();
    updateCharCount();
  }

  function onComposerKeydown(event) {
    if (!mentionContext || mentionMatches.length === 0) return;
    var list = byId("composer-mentions");
    if (!list || list.hidden) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      mentionActiveIndex = (mentionActiveIndex + 1) % mentionMatches.length;
      renderMentions();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      mentionActiveIndex = (mentionActiveIndex + mentionMatches.length - 1) % mentionMatches.length;
      renderMentions();
    } else if (event.key === "Enter") {
      var item = mentionMatches[mentionActiveIndex];
      if (item) {
        event.preventDefault();
        insertMention(item);
      }
    } else if (event.key === "Escape") {
      event.preventDefault();
      mentionDismissedKey = mentionContext.start + ":" + mentionContext.query;
      closeMention();
    }
  }

  function onMentionMouseDown(event) {
    var list = byId("composer-mentions");
    if (!list) return;
    var node = event.target;
    while (node && node !== list) {
      if (node.getAttribute && node.getAttribute("role") === "option") break;
      node = node.parentNode;
    }
    if (!node || node === list) return;
    var idx = Number(node.getAttribute("data-index"));
    var item = mentionMatches[idx];
    if (!item) return;
    event.preventDefault();
    insertMention(item);
  }

  function insertPastedBlock(text, lines) {
    var input = dxcInput();
    if (!input) return;
    pasteCounter += 1;
    var block = {
      id: String(pasteCounter),
      text: text,
      lines: lines,
      placeholder: "[pasted text " + lines + " lines]",
      expanded: false,
    };
    pastedBlocks.push(block);
    var start = typeof input.selectionStart === "number" ? input.selectionStart : input.value.length;
    var end = typeof input.selectionEnd === "number" ? input.selectionEnd : start;
    input.value = input.value.slice(0, start) + block.placeholder + input.value.slice(end);
    var caret = start + block.placeholder.length;
    try { input.setSelectionRange(caret, caret); } catch (err) { /* selection unavailable */ }
    renderPastedBlocks();
    updateCharCount();
    updateMentions();
  }

  function clipboardFiles(event) {
    var out = [];
    var dt = event.clipboardData || event.dataTransfer;
    if (dt && dt.files) {
      for (var i = 0; i < dt.files.length; i += 1) out.push(dt.files[i]);
    }
    return out;
  }

  function onComposerPaste(event) {
    var files = clipboardFiles(event);
    var handledFiles = false;
    if (files.length > 0) {
      files.forEach(function (file) { addAttachmentFile(file); });
      handledFiles = true;
    }
    var text = "";
    if (event.clipboardData && typeof event.clipboardData.getData === "function") {
      text = event.clipboardData.getData("text/plain");
    }
    if (typeof text !== "string" || text.length === 0) {
      if (handledFiles) event.preventDefault();
      return;
    }
    var lines = countLines(text);
    if (text.length > PASTE_CHAR_THRESHOLD || lines > PASTE_LINE_THRESHOLD) {
      event.preventDefault();
      insertPastedBlock(text, lines);
    } else if (handledFiles) {
      event.preventDefault();
    }
  }

  function onComposerDrop(event) {
    var files = clipboardFiles(event);
    if (files.length === 0) return;
    event.preventDefault();
    files.forEach(function (file) { addAttachmentFile(file); });
  }

  function onComposerInput() {
    syncPastedBlocks();
    updateCharCount();
    updateMentions();
  }

  function bindOnce(el, eventName, handler) {
    if (!el) return;
    var bound = el.getAttribute("data-dx-composer-bound") || "";
    var parts = bound.length > 0 ? bound.split(",") : [];
    if (parts.indexOf(eventName) >= 0) return;
    parts.push(eventName);
    el.setAttribute("data-dx-composer-bound", parts.join(","));
    el.addEventListener(eventName, handler);
  }

  function init() {
    if (!Array.isArray(window.dxMentionItems)) window.dxMentionItems = [];
    window.dxComposerAttachments = attachments;
    window.dxPastedBlocks = pastedBlocks;

    var input = dxcInput();
    if (input) {
      input.setAttribute("data-dx-composer", "true");
      if (input.classList && typeof input.classList.add === "function") input.classList.add("dx-composer-input");
      input.setAttribute("aria-controls", "composer-mentions");
      if (input.getAttribute("aria-expanded") === null) input.setAttribute("aria-expanded", "false");
      bindOnce(input, "input", onComposerInput);
      bindOnce(input, "keydown", onComposerKeydown);
      bindOnce(input, "paste", onComposerPaste);
      bindOnce(input, "drop", onComposerDrop);
      bindOnce(input, "dragover", function (event) { event.preventDefault(); });
      bindOnce(input, "click", updateMentions);
      bindOnce(input, "blur", function () { closeMention(); });
    }

    var fileInput = dxcFileInput();
    if (fileInput) bindOnce(fileInput, "change", onAttachmentsChosen);

    if (!legacyAttachHandler) {
      var attachButton = byId("chat-attach-button");
      if (attachButton) {
        bindOnce(attachButton, "click", function () {
          var picker = dxcFileInput();
          if (picker) picker.click();
        });
      }
    }

    var list = byId("composer-mentions");
    if (list) bindOnce(list, "mousedown", onMentionMouseDown);

    renderAttachments();
    renderPastedBlocks();
    updateCharCount();
  }

  window.dxComposer = {
    charLimit: COMPOSER_CHAR_LIMIT,
    pasteCharThreshold: PASTE_CHAR_THRESHOLD,
    pasteLineThreshold: PASTE_LINE_THRESHOLD,
    getAttachments: function () {
      return attachments.map(function (att) {
        return {
          id: att.id, name: att.name, size: att.size, type: att.type,
          binary: att.binary, tooLarge: att.tooLarge, pending: att.pending, content: att.content,
        };
      });
    },
    getPastedBlocks: function () {
      return pastedBlocks.map(function (block) {
        return { id: block.id, lines: block.lines, placeholder: block.placeholder, text: block.text };
      });
    },
    expandPastedText: expandPastedText,
    getText: function () { return expandPastedText(); },
    getComposedText: getComposedText,
    composeText: getComposedText,
    clear: clearComposer,
    setMentionItems: setMentionItems,
    refreshMentions: updateMentions,
    closeMention: closeMention,
    isMentionOpen: function () {
      var list = byId("composer-mentions");
      return Boolean(list && !list.hidden && mentionMatches.length > 0);
    },
    updateCharCount: updateCharCount,
    effectiveLength: effectiveLength,
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
`;

export const FRAGMENT: UiFragment = {
  id: "composer",
  html,
  css,
  js,
};
