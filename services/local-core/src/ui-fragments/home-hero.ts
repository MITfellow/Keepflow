/**
 * Home hero prompt fragment (`id: "home-hero"`) for the Local Core shell.
 *
 * A real centred prompt element replacing the CSS `::after` hack on the
 * empty transcript. The coordinator inserts `html` inside `.chat-main`,
 * immediately before `.dx-transcript-wrap`, appends `css` to the served
 * stylesheet (and removes the old `::after` rule), and appends `js` to
 * the served script. Visibility is driven by the existing empty-state
 * marker: the prompt shows only while `#chat-transcript-empty` exists.
 *
 * `window.dxSetHomePrompt(text)` sets the prompt text through
 * `textContent` only (never markup): a non-empty string is trimmed and
 * capped at 120 characters (truncated with an ellipsis); an empty or
 * non-string value resets the default "What should we work on?".
 */

const html = `<p class="home-hero-prompt" id="home-prompt">What should we build in your project?</p>`;

const css = `.home-hero-prompt { display:none; text-align:center; font-size:1.5rem; font-weight:600; letter-spacing:-0.01em; color:var(--ink,#1d1d1f); margin:0; padding:0 1rem; } .chat-main:has(#chat-transcript-empty) .home-hero-prompt { display:block; margin-top:auto; } .chat-main:has(#chat-transcript-empty) .dx-transcript-wrap { flex:0 0 auto !important; } .chat-main:has(#chat-transcript-empty) .dx-transcript-empty { display:none; } .chat-main:has(#chat-transcript-empty) #chat-transcript { min-height:2.5rem; } @media (max-width:560px){ .home-hero-prompt{font-size:1.25rem} }`;

const js = `(function () {
  var DEFAULT_TEXT = "What should we build in your project?";
  function dxSetHomePrompt(text) {
    if (typeof document === "undefined") return;
    var el = document.getElementById("home-prompt");
    if (!el) return;
    if (typeof text !== "string") { el.textContent = DEFAULT_TEXT; return; }
    var trimmed = text.trim();
    if (!trimmed) { el.textContent = DEFAULT_TEXT; return; }
    if (trimmed.length > 120) trimmed = trimmed.slice(0, 119) + String.fromCharCode(8230);
    el.textContent = trimmed;
  }
  if (typeof window !== "undefined") window.dxSetHomePrompt = dxSetHomePrompt;
})();
`;

export const FRAGMENT = { id: "home-hero", html, css, js };
