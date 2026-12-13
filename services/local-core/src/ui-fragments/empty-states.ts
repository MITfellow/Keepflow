/**
 * UI fragment: empty-states
 *
 * Copy source (read-only): docs/design/desktop-interactions.md §5.1,
 * S-01–S-12 (adapted: each S-sentence is split into title + body;
 * bracketed deck actions become actionLabel where the deck defines one).
 * Icon path data is inlined from docs/design/brand/icons/*.svg
 * (chat, agent, clock, zap, stop, shield-check, x, thread-list).
 * No external fetch, no dependencies.
 *
 * Browser contract (installed by FRAGMENT.js):
 *
 *   window.dxShowEmptyState(el, options) -> root Element
 *   window.dxEmptyStatePresets           -> { [variant]: preset }
 *   window.dxEmptyStateIcons             -> { [iconKey]: svgString }
 *
 * options: {
 *   variant?: string,        // preset key, merged UNDER explicit fields
 *   icon?: string,           // icon key ("chat"|"agent"|"clock"|"zap"|
 *                            //   "stop"|"shield"|"x"|"thread-list"|
 *                            //   "circle-slash") OR a trusted inline
 *                            //   "<svg…>…</svg>" string. Never pass
 *                            //   user-supplied markup here; strings are
 *                            //   DOMParser-parsed + sanitized, unknown
 *                            //   keys fall back to the circle-slash shape.
 *   title?: string,          // rendered via textContent
 *   body?: string,           // rendered via textContent
 *   actionLabel?: string,    // rendered via textContent; "" suppresses
 *   onAction?: () => void,   // action button renders ONLY when both
 *                            // actionLabel and onAction are present
 * }
 * el is required (TypeError otherwise); its children are replaced.
 * As shorthand, options may be a variant-name string.
 *
 * Integrator usage:
 *   dxShowEmptyState(el, { variant: "no-threads", onAction: openNewThread });
 *   dxShowEmptyState(el, { ...EMPTY_STATE_VARIANTS["offline-core"], onAction: retry });
 */

export type DxEmptyStateVariant =
  | "no-threads"
  | "home-no-chats"
  | "home-no-threads"
  | "no-agents"
  | "no-tasks"
  | "offline"
  | "offline-core"
  | "policy-expired"
  | "kill-switch"
  | "device-revoked"
  | "sandbox-unavailable";

export interface DxEmptyStateOptions {
  variant?: DxEmptyStateVariant | string;
  icon?: string;
  title?: string;
  body?: string;
  actionLabel?: string;
  onAction?: () => void;
}

export interface DxEmptyStatePreset {
  icon: string;
  title: string;
  body: string;
  actionLabel?: string;
}

/** Inline brand SVG strings (§5 icons), keyed as used by presets. */
export const DX_EMPTY_STATE_ICONS: Readonly<Record<string, string>> = {
  chat: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="12" rx="3.5"/><path d="M8 16.4v3.3L12 16.4"/></svg>',
  agent: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="6.8" r="3.1"/><path d="M12 9.9v2.7"/><path d="M12 12.6 6.9 16M12 12.6l5.1 3.4M12 12.6v3.6"/><circle cx="6.4" cy="17.2" r="1.7"/><circle cx="17.6" cy="17.2" r="1.7"/><circle cx="12" cy="17.8" r="1.7"/></svg>',
  clock: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.6"/><path d="M12 7.4V12l3.3 2"/></svg>',
  zap: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.2 3.4 5.6 13.6h5.3l-1 7 7.6-10.2h-5.3Z"/></svg>',
  stop: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2.2"/></svg>',
  shield: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.2 19 5.4v5.1c0 4.5-3 7.7-7 9.3-4-1.6-7-4.8-7-9.3V5.4L12 3.2Z"/><path d="m8.9 11.9 2.1 2.1 4.1-4.3"/></svg>',
  x: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>',
  "thread-list": '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 6h10M9.5 12h10M9.5 18h10"/><circle cx="5.2" cy="6" r="1.1" fill="currentColor" stroke="none"/><circle cx="5.2" cy="12" r="1.1" fill="currentColor" stroke="none"/><circle cx="5.2" cy="18" r="1.1" fill="currentColor" stroke="none"/></svg>',
  // Fallback shape for any unmatched icon key (see JS fallbackSvg).
  "circle-slash": '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.6"/><path d="M8.5 15.5 15.5 8.5"/></svg>',
};

/**
 * §5.1 S-deck variants. `offline` = S-07 (cloud unreachable, core up);
 * `offline-core` = S-08 (local helper not responding). All other keys map
 * 1:1 to the S-entry noted. `actionLabel` is set only where the deck
 * defines a bracketed action; the button still needs an `onAction`.
 */
export const EMPTY_STATE_VARIANTS: Readonly<
  Record<DxEmptyStateVariant, DxEmptyStatePreset>
> = {
  // S-01 (+ button "New thread")
  "no-threads": {
    icon: "chat",
    title: "No threads yet",
    body: "Start a new thread and it'll appear here.",
    actionLabel: "New thread",
  },
  // Home: no chat started yet. The button renders only when the caller
  // passes onAction, so the home page can wire "New chat" itself.
  "home-no-chats": {
    icon: "chat",
    title: "No chats yet",
    body: "Start a new chat below, or resume a saved thread from the sidebar.",
    actionLabel: "New chat",
  },
  // Home: no saved thread in this workspace yet.
  "home-no-threads": {
    icon: "thread-list",
    title: "No saved threads yet",
    body: "Threads appear here after you run agentstore in a project folder.",
  },
  // S-02
  "no-agents": {
    icon: "agent",
    title: "No agents in your catalog yet",
    body: "Agents you install or create will show up here.",
  },
  // S-05
  "no-tasks": {
    icon: "clock",
    title: "No tasks yet",
    body: "No tasks have been started on this device yet.",
  },
  // S-07 (+ [Check again], S-47)
  offline: {
    icon: "zap",
    title: "You're offline",
    body: "The cloud couldn't be reached. Local threads and files on this device still work; anything that needs the cloud will wait.",
    actionLabel: "Check again",
  },
  // S-08 (+ [Check again], S-47)
  "offline-core": {
    icon: "zap",
    title: "AgentStore's local helper isn't responding",
    body: "Tasks can't start until it's back. Quit and reopen AgentStore, or check that the local service is running, then try again.",
    actionLabel: "Check again",
  },
  // S-09
  "policy-expired": {
    icon: "clock",
    title: "This device's permission has expired",
    body: "The local helper will refuse new work until it's refreshed. Reconnect this device, then try again.",
  },
  // S-10
  "kill-switch": {
    icon: "stop",
    title: "Paused by your workspace admin (kill switch on)",
    body: "Nothing will run or pair on this device until it's turned off. If you didn't expect this, contact your workspace admin.",
  },
  // S-11
  "device-revoked": {
    icon: "x",
    title: "This device was removed",
    body: "It can no longer run agents or receive approvals. Reconnect it from a paired device to use it again.",
  },
  // S-12 (+ [Run in cloud])
  "sandbox-unavailable": {
    icon: "shield",
    title: "No sandbox is available on this device right now",
    body: "Local runs are refused rather than run unsandboxed. You can run in the cloud instead.",
    actionLabel: "Run in cloud",
  },
};

const CSS = `.dx-empty{display:flex;flex-direction:column;align-items:center;gap:.75rem;max-width:32rem;margin:0 auto;padding:2rem 1rem;text-align:center;color:var(--ink,#1d1d1f)}
.dx-empty-icon{display:inline-flex;color:var(--ink,#1d1d1f)}
.dx-empty-icon svg{width:2.5rem;height:2.5rem}
.dx-empty-title{margin:0;font-size:1.0625rem;font-weight:600;line-height:1.35;overflow-wrap:anywhere}
.dx-empty-body{margin:0;max-width:44ch;color:var(--muted,#515154);font-size:1rem;line-height:1.55;overflow-wrap:anywhere}
.dx-empty-action{min-width:2.75rem;min-height:2.75rem;margin-top:.5rem;padding:.5rem 1rem;border:1px solid var(--ink,#1d1d1f);border-radius:10px;background:var(--paper,#ffffff);color:var(--ink,#1d1d1f);font:inherit;cursor:pointer}
.dx-empty-action:hover{background:var(--inset,#f5f5f7)}
.dx-empty-action:focus-visible{outline:3px solid var(--accent,#0066cc);outline-offset:2px}
`;

const JS = `(function () {
  "use strict";
  var ICONS = {
    chat: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="12" rx="3.5"/><path d="M8 16.4v3.3L12 16.4"/></svg>',
    agent: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="6.8" r="3.1"/><path d="M12 9.9v2.7"/><path d="M12 12.6 6.9 16M12 12.6l5.1 3.4M12 12.6v3.6"/><circle cx="6.4" cy="17.2" r="1.7"/><circle cx="17.6" cy="17.2" r="1.7"/><circle cx="12" cy="17.8" r="1.7"/></svg>',
    clock: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.6"/><path d="M12 7.4V12l3.3 2"/></svg>',
    zap: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.2 3.4 5.6 13.6h5.3l-1 7 7.6-10.2h-5.3Z"/></svg>',
    stop: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2.2"/></svg>',
    shield: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.2 19 5.4v5.1c0 4.5-3 7.7-7 9.3-4-1.6-7-4.8-7-9.3V5.4L12 3.2Z"/><path d="m8.9 11.9 2.1 2.1 4.1-4.3"/></svg>',
    x: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>',
    "thread-list": '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 6h10M9.5 12h10M9.5 18h10"/><circle cx="5.2" cy="6" r="1.1" fill="currentColor" stroke="none"/><circle cx="5.2" cy="12" r="1.1" fill="currentColor" stroke="none"/><circle cx="5.2" cy="18" r="1.1" fill="currentColor" stroke="none"/></svg>',
    "circle-slash": '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.6"/><path d="M8.5 15.5 15.5 8.5"/></svg>'
  };
  var PRESETS = {
    "no-threads": { icon: "chat", title: "No threads yet", body: "Start a new thread and it'll appear here.", actionLabel: "New thread" },
    "home-no-chats": { icon: "chat", title: "No chats yet", body: "Start a new chat below, or resume a saved thread from the sidebar.", actionLabel: "New chat" },
    "home-no-threads": { icon: "thread-list", title: "No saved threads yet", body: "Threads appear here after you run agentstore in a project folder." },
    "no-agents": { icon: "agent", title: "No agents in your catalog yet", body: "Agents you install or create will show up here." },
    "no-tasks": { icon: "clock", title: "No tasks yet", body: "No tasks have been started on this device yet." },
    offline: { icon: "zap", title: "You're offline", body: "The cloud couldn't be reached. Local threads and files on this device still work; anything that needs the cloud will wait.", actionLabel: "Check again" },
    "offline-core": { icon: "zap", title: "AgentStore's local helper isn't responding", body: "Tasks can't start until it's back. Quit and reopen AgentStore, or check that the local service is running, then try again.", actionLabel: "Check again" },
    "policy-expired": { icon: "clock", title: "This device's permission has expired", body: "The local helper will refuse new work until it's refreshed. Reconnect this device, then try again." },
    "kill-switch": { icon: "stop", title: "Paused by your workspace admin (kill switch on)", body: "Nothing will run or pair on this device until it's turned off. If you didn't expect this, contact your workspace admin." },
    "device-revoked": { icon: "x", title: "This device was removed", body: "It can no longer run agents or receive approvals. Reconnect it from a paired device to use it again." },
    "sandbox-unavailable": { icon: "shield", title: "No sandbox is available on this device right now", body: "Local runs are refused rather than run unsandboxed. You can run in the cloud instead.", actionLabel: "Run in cloud" }
  };
  function fallbackSvg(doc) {
    var ns = "http://www.w3.org/2000/svg";
    var svg = doc.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.8");
    svg.setAttribute("stroke-linecap", "round");
    var circle = doc.createElementNS(ns, "circle");
    circle.setAttribute("cx", "12");
    circle.setAttribute("cy", "12");
    circle.setAttribute("r", "8.6");
    var slash = doc.createElementNS(ns, "path");
    slash.setAttribute("d", "M8.5 15.5 15.5 8.5");
    svg.appendChild(circle);
    svg.appendChild(slash);
    return svg;
  }
  function sanitizeSvg(svg) {
    var banned = svg.querySelectorAll("script,foreignObject,animate,animateTransform,set,image,iframe,object,embed,link,style");
    for (var i = 0; i < banned.length; i++) banned[i].remove();
    var all = svg.getElementsByTagName("*");
    for (var j = 0; j < all.length; j++) {
      var el = all[j];
      var names = [];
      for (var k = 0; k < el.attributes.length; k++) names.push(el.attributes[k].name);
      for (var m = 0; m < names.length; m++) {
        var name = names[m].toLowerCase();
        if (name.indexOf("on") === 0 || name === "href" || name === "xlink:href" || name === "style") el.removeAttribute(names[m]);
      }
    }
    svg.removeAttribute("onload");
  }
  function resolveIcon(doc, icon) {
    if (typeof icon !== "string" || !icon) return null;
    var svgText = ICONS[icon] || (icon.indexOf("<svg") !== -1 ? icon : null);
    if (!svgText || typeof DOMParser === "undefined") return null;
    try {
      var parsed = new DOMParser().parseFromString(svgText, "image/svg+xml");
      var node = parsed.querySelector("svg");
      if (!node) return null;
      sanitizeSvg(node);
      var imported = doc.importNode(node, true);
      imported.setAttribute("aria-hidden", "true");
      imported.setAttribute("focusable", "false");
      return imported;
    } catch (err) {
      return null;
    }
  }
  function show(el, options) {
    if (!el || typeof el.replaceChildren !== "function") {
      throw new TypeError("dxShowEmptyState: a host element is required");
    }
    var opts = typeof options === "string" ? { variant: options } : (options || {});
    var preset = opts.variant ? PRESETS[opts.variant] : null;
    function pick(key) {
      return typeof opts[key] !== "undefined" ? opts[key] : (preset ? preset[key] : undefined);
    }
    var doc = el.ownerDocument || document;
    var root = doc.createElement("div");
    root.className = "dx-empty";
    // Preserved verbatim on the returned root (also covers the
    // string-shorthand form, normalised to { variant } above).
    if (opts.variant) root.setAttribute("data-dx-empty-variant", String(opts.variant));
    var iconValue = pick("icon");
    if (typeof iconValue === "string" && iconValue) {
      var iconWrap = doc.createElement("span");
      iconWrap.className = "dx-empty-icon";
      iconWrap.setAttribute("aria-hidden", "true");
      var svg = resolveIcon(doc, iconValue);
      iconWrap.appendChild(svg || fallbackSvg(doc));
      root.appendChild(iconWrap);
    }
    var title = pick("title");
    if (typeof title === "string" && title) {
      var titleEl = doc.createElement("p");
      titleEl.className = "dx-empty-title";
      titleEl.textContent = title;
      root.appendChild(titleEl);
    }
    var body = pick("body");
    if (typeof body === "string" && body) {
      var bodyEl = doc.createElement("p");
      bodyEl.className = "dx-empty-body";
      bodyEl.textContent = body;
      root.appendChild(bodyEl);
    }
    var label = pick("actionLabel");
    var onAction = pick("onAction");
    if (typeof label === "string" && label && typeof onAction === "function") {
      var button = doc.createElement("button");
      button.type = "button";
      button.className = "dx-empty-action";
      button.textContent = label;
      // Distinct accessible name when the visible label is shared by
      // more than one variant (e.g. "Check again" for offline and
      // offline-core): append the state title (or variant) so a
      // screen-reader button list can tell the instances apart.
      // The aria-label still starts with the visible label text.
      var contextText = typeof title === "string" && title ? title : (opts.variant ? String(opts.variant) : "");
      if (contextText && contextText !== label) {
        button.setAttribute("aria-label", label + ": " + contextText);
      }
      button.addEventListener("click", function () { onAction(); });
      root.appendChild(button);
    }
    el.replaceChildren(root);
    return root;
  }
  if (typeof window !== "undefined") {
    window.dxShowEmptyState = show;
    window.dxEmptyStatePresets = PRESETS;
    window.dxEmptyStateIcons = ICONS;
  }
})();
`;

export const FRAGMENT = {
  id: "empty-states",
  html: "",
  css: CSS,
  js: JS,
} as const;

/** Fragment shape the integrator consumes. */
export type EmptyStatesFragment = typeof FRAGMENT;
