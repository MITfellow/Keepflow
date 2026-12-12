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
 *    in-flow above the anchor).
 * 2. Append `css` to the served stylesheet and `js` to the served
 *    script (after the base shell JS if both are kept). The fragment
 *    must own the `#chat-attach` change/read path: drop the legacy
 *    `readAttachment`/`onAttachmentsChosen`/`updateAttachNote`
 *    listeners when adopting it, or files will be read twice. The
 *    fragment binds `#chat-attach-button` only when no legacy
 *    `onAttachmentsChosen` global is present.
 * 3. Supply mention items before or after load by assigning
 *    `window.dxMentionItems = [{ label, kind, insert }, ...]`
 *    (integrator builds this from `GET /v1/local-agents`), or call
 *    `window.dxComposer.setMentionItems(items)` whenever the list
 *    refreshes. The array is re-read on every keystroke.
 * 4. On send, use `window.dxComposer.getComposedText()` (expands
 *    pasted blocks, appends attachment contents and the same
 *    binary/too-large markers as ui.ts) or `getText()` +
 *    `getAttachments()`, then call `window.dxComposer.clear()`
 *    after a successful send. The fragment never sends anything
 *    itself and never disables the send button; the 9,000-char
 *    hint is advisory (the server limit remains 10,000).
 *
 * All dynamic strings are inserted with textContent only.
 */

export interface UiFragment {
  readonly id: string;
  readonly html: string;
  readonly css: string;
  readonly js: string;
}

const html = `<div class="composer-anchor">
  <div id="composer-attachments" class="composer-attachments" role="group" aria-label="Attached files" hidden></div>
  <div id="composer-pasted" class="composer-pasted" role="group" aria-label="Pasted text blocks" hidden></div>
  <ul id="composer-mentions" class="composer-mentions" role="listbox" aria-label="Mention suggestions" hidden></ul>
  <p id="composer-char-count" class="composer-char-count fine-print" role="status" aria-live="polite"></p>
</div>`;

const css = `.composer-anchor { position: relative; }
.composer-attachments { display: flex; flex-wrap: wrap; gap: 0.5rem; margin: 0 0 0.5rem; }
.composer-pasted { display: flex; flex-direction: column; gap: 0.5rem; margin: 0 0 0.5rem; }
.composer-attachments[hidden], .composer-pasted[hidden], .composer-mentions[hidden], .composer-paste-preview[hidden] { display: none !important; }
.composer-paste-block { display: flex; flex-direction: column; gap: 0.375rem; min-width: 0; }
.composer-chip { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 0.375rem; min-height: 44px; padding: 0.25rem 0.375rem 0.25rem 0.75rem; border: 1px solid var(--border-strong, #86868b); border-radius: 999px; background: var(--inset, #f5f5f7); color: var(--ink, #1d1d1f); font-size: 0.875rem; max-width: 100%; }
.composer-paste-block .composer-chip { align-self: flex-start; padding-right: 0.375rem; }
.composer-chip-name { font-weight: 600; overflow-wrap: anywhere; }
.composer-chip-size { color: var(--muted, #515154); white-space: nowrap; }
.composer-chip-note { color: var(--danger-ink, #b3261e); font-weight: 600; white-space: nowrap; }
.composer-chip-remove { display: inline-flex; align-items: center; justify-content: center; min-width: 44px; min-height: 44px; padding: 0.25rem; border: 1px solid transparent; border-radius: 999px; background: none; color: inherit; font: inherit; font-size: 1.125rem; line-height: 1; cursor: pointer; }
.composer-chip-remove:hover { background: var(--paper, #ffffff); border-color: var(--border, #d2d2d7); }
.composer-paste-toggle { min-height: 44px; padding: 0.25rem; border: 0; background: none; color: inherit; font: inherit; font-weight: 600; text-align: left; cursor: pointer; overflow-wrap: anywhere; }
.composer-paste-preview { margin: 0; max-height: 12rem; overflow: auto; padding: 0.625rem; border: 1px solid var(--border, #d2d2d7); border-radius: 8px; background: var(--paper, #ffffff); color: var(--ink, #1d1d1f); font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; font-size: 0.875rem; white-space: pre-wrap; overflow-wrap: anywhere; }
.composer-mentions { position: absolute; left: 0; right: 0; bottom: 100%; z-index: 30; margin: 0 0 0.375rem; padding: 0.375rem; list-style: none; max-height: 16rem; overflow-y: auto; background: var(--paper, #ffffff); border: 1px solid var(--border-strong, #86868b); border-radius: 10px; }
.composer-mention-option { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.375rem; min-height: 44px; padding: 0.5rem 0.625rem; border-radius: 8px; cursor: pointer; overflow-wrap: anywhere; }
.composer-mention-option--active { background: var(--inset, #f5f5f7); outline: 2px solid var(--accent, #0066cc); outline-offset: -2px; }
.composer-mention-label { font-weight: 600; }
.composer-mention-kind { color: var(--muted, #515154); font-size: 0.875rem; }
.composer-char-count { margin: 0.25rem 0 0.75rem; font-size: 0.875rem; }
.composer-char-count--over { color: var(--danger-ink, #b3261e); font-weight: 600; }
.composer-chip-remove:focus-visible, .composer-paste-toggle:focus-visible { outline: 3px solid var(--accent, #0066cc); outline-offset: 2px; }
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
        chip.className = "composer-chip";

        var nameEl = document.createElement("span");
        nameEl.className = "composer-chip-name";
        nameEl.textContent = att.name;
        chip.appendChild(nameEl);

        var sizeEl = document.createElement("span");
        sizeEl.className = "composer-chip-size";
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
          noteEl.className = "composer-chip-note";
          noteEl.textContent = noteText;
          chip.appendChild(noteEl);
        }

        var removeButton = document.createElement("button");
        removeButton.type = "button";
        removeButton.className = "composer-chip-remove";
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
      wrap.className = "composer-paste-block";

      var head = document.createElement("span");
      head.className = "composer-chip composer-paste-chip";

      var previewId = "composer-paste-preview-" + block.id;
      var toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "composer-paste-toggle";
      toggle.textContent = block.placeholder;
      toggle.setAttribute("aria-expanded", block.expanded ? "true" : "false");
      toggle.setAttribute("aria-controls", previewId);
      toggle.setAttribute("aria-label", block.placeholder + " — show or hide pasted text");
      head.appendChild(toggle);

      var removeButton = document.createElement("button");
      removeButton.type = "button";
      removeButton.className = "composer-chip-remove";
      removeButton.textContent = "×";
      removeButton.setAttribute("aria-label", "Remove pasted text block");
      removeButton.addEventListener("click", function () {
        removePastedBlock(block);
      });
      head.appendChild(removeButton);
      wrap.appendChild(head);

      var preview = document.createElement("pre");
      preview.className = "composer-paste-preview";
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
    } else {
      el.textContent = count + " / " + COMPOSER_CHAR_LIMIT + " characters";
      el.classList.remove("composer-char-count--over");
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
      li.className = "composer-mention-option" + (idx === mentionActiveIndex ? " composer-mention-option--active" : "");
      li.id = "composer-mention-" + idx;
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", idx === mentionActiveIndex ? "true" : "false");
      li.setAttribute("data-index", String(idx));
      var labelEl = document.createElement("span");
      labelEl.className = "composer-mention-label";
      labelEl.textContent = item.label;
      li.appendChild(labelEl);
      if (item.kind.length > 0) {
        var kindEl = document.createElement("span");
        kindEl.className = "composer-mention-kind";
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
