/**
 * UI fragment: home-wiring
 *
 * Small runtime wiring for Home; coordinator splices this js LAST in
 * app.js so the home-suggestions setters (window.dxHomeSetLatestLabel,
 * window.dxSetHomePrompt) already exist when this runs.
 *
 * Sidebar contract verified in sidebar-threads.ts: aside#dx-side,
 * #dx-side-open-heading ("Open chats"), #dx-side-threads-heading
 * ("Threads", inside the aside), #sidebar-sessions-list containing
 * .dx-side-group[data-project] rows with .dx-side-row-title and
 * .dx-side-resume buttons.
 *
 * Honest label mapping (text only, underlying data unchanged):
 * "Open chats" -> "Chats" and the "Threads" heading -> "Projects"
 * (the section lists saved sessions grouped by project).
 *
 * Event contract (from the home-suggestions fragment): listens for
 * "dx-home-action" on document with detail.action of
 * "resume-latest", "open-threads" or "open-settings".
 * No markup or styles; textContent only.
 */

export const FRAGMENT = {
  id: "home-wiring",
  html: "",
  css: "",
  js: `"use strict";
(function () {
  if (typeof document === "undefined") return;
  var win = typeof window !== "undefined" ? window : null;

  function textOf(el) {
    return el && typeof el.textContent === "string" ? el.textContent.trim() : "";
  }

  function attrOf(el, name) {
    if (!el || typeof el.getAttribute !== "function") return "";
    var value = el.getAttribute(name);
    return typeof value === "string" ? value.trim() : "";
  }

  function labelHeadings() {
    var openHeading = document.getElementById("dx-side-open-heading");
    if (openHeading) openHeading.textContent = "Chats";

    var aside = document.getElementById("dx-side");
    if (!aside && typeof document.querySelector === "function") {
      try { aside = document.querySelector("aside"); } catch (err) { aside = null; }
    }
    var found = false;
    if (aside && typeof aside.querySelectorAll === "function") {
      var headings = null;
      try { headings = aside.querySelectorAll("h1, h2, h3, h4, h5, h6"); } catch (err) { headings = null; }
      if (headings) {
        for (var i = 0; i < headings.length; i += 1) {
          if (textOf(headings[i]) === "Threads") {
            headings[i].textContent = "Projects";
            found = true;
            break;
          }
        }
      }
    }
    if (!found) {
      var threadsHeading = document.getElementById("dx-side-threads-heading");
      if (threadsHeading && textOf(threadsHeading) === "Threads") {
        threadsHeading.textContent = "Projects";
      }
    }
  }

  function basenameOf(path) {
    var raw = typeof path === "string" ? path.trim() : "";
    if (!raw) return "";
    var backslash = String.fromCharCode(92);
    var normalized = raw.split(backslash).join("/");
    while (normalized.length > 0 && normalized.charAt(normalized.length - 1) === "/") {
      normalized = normalized.slice(0, normalized.length - 1);
    }
    var idx = normalized.lastIndexOf("/");
    var name = idx >= 0 ? normalized.slice(idx + 1) : normalized;
    return name.trim();
  }

  function firstProjectName() {
    var group = null;
    var list = document.getElementById("sidebar-sessions-list");
    if (list && typeof list.querySelector === "function") {
      try { group = list.querySelector(".dx-side-group"); } catch (err) { group = null; }
    }
    if (!group && typeof document.querySelector === "function") {
      try { group = document.querySelector(".dx-side-group"); } catch (err) { group = null; }
    }
    if (!group) return "";
    return basenameOf(attrOf(group, "data-project"));
  }

  var latestDone = false;
  var promptDone = false;

  function trySetLatestLabel() {
    if (latestDone) return true;
    if (!win || typeof win.dxHomeSetLatestLabel !== "function") return false;
    var list = document.getElementById("sidebar-sessions-list");
    if (!list || typeof list.querySelector !== "function") return false;
    var titleEl = null;
    try { titleEl = list.querySelector(".dx-side-row-title"); } catch (err) { titleEl = null; }
    var title = textOf(titleEl);
    if (!title) title = attrOf(titleEl, "data-title");
    if (!title) {
      var row = titleEl && typeof titleEl.closest === "function" ? titleEl.closest(".dx-side-row") : null;
      if (!row) {
        try { row = list.querySelector(".dx-side-row"); } catch (err) { row = null; }
      }
      if (row) title = attrOf(row, "data-title") || attrOf(row, "data-session-title");
    }
    if (!title) return false;
    win.dxHomeSetLatestLabel(title);
    latestDone = true;
    return true;
  }

  function trySetHomePrompt() {
    if (promptDone) return true;
    if (!win || typeof win.dxSetHomePrompt !== "function") return false;
    var name = firstProjectName();
    if (!name) return false;
    var prompt = "What should we work on in " + name + "?";
    if (prompt.length > 80) prompt = prompt.slice(0, 80);
    win.dxSetHomePrompt(prompt);
    promptDone = true;
    return true;
  }

  var observer = null;
  var observerStarted = false;
  var mutationCount = 0;

  function needsLatest() {
    return Boolean(win && typeof win.dxHomeSetLatestLabel === "function");
  }

  function needsPrompt() {
    return Boolean(win && typeof win.dxSetHomePrompt === "function");
  }

  function allDone() {
    if (needsLatest() && !latestDone) return false;
    if (needsPrompt() && !promptDone) return false;
    return true;
  }

  function stopWatching() {
    if (observer && typeof observer.disconnect === "function") observer.disconnect();
  }

  function startWatching() {
    if (observerStarted) return;
    observerStarted = true;
    if (!needsLatest() && !needsPrompt()) return;
    if (typeof MutationObserver === "undefined") return;
    var list = document.getElementById("sidebar-sessions-list");
    if (!list || typeof list !== "object") return;
    observer = new MutationObserver(function (mutations) {
      mutationCount += mutations && mutations.length ? mutations.length : 1;
      trySetLatestLabel();
      trySetHomePrompt();
      if (allDone() || mutationCount >= 20) stopWatching();
    });
    if (observer && typeof observer.observe === "function") {
      observer.observe(list, { childList: true, subtree: true });
    }
  }

  function clickFirst(selector) {
    var btn = null;
    try { btn = document.querySelector(selector); } catch (err) { btn = null; }
    if (btn && typeof btn.click === "function") btn.click();
  }

  document.addEventListener("dx-home-action", function (event) {
    var detail = event ? event.detail : null;
    var action = detail && typeof detail.action === "string" ? detail.action : "";
    if (action === "resume-latest") {
      clickFirst(".dx-side-resume");
    } else if (action === "open-threads") {
      clickFirst('.tab-button[data-tab="threads"]');
    } else if (action === "open-settings") {
      clickFirst('.tab-button[data-tab="settings"]');
    }
  });

  function init() {
    labelHeadings();
    startWatching();
    trySetLatestLabel();
    trySetHomePrompt();
    if (allDone()) stopWatching();
  }

  init();
  if (document.readyState === "loading" && typeof document.addEventListener === "function") {
    document.addEventListener("DOMContentLoaded", init);
  }
})();
`,
} as const;
