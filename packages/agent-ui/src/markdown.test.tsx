import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "./markdown";

function html(text: string): string {
  return renderToString(<Markdown text={text} />);
}

describe("Markdown allowlist renderer", () => {
  it("renders headings, paragraphs, lists, emphasis and code", () => {
    const out = html("# Title\n\nSome **bold** and *italic* and `code`.\n\n- one\n- two\n\n1. first\n2. second");
    expect(out).toContain("<h3>");
    expect(out).toContain("<strong>bold</strong>");
    expect(out).toContain("<em>italic</em>");
    expect(out).toContain("<code>code</code>");
    expect(out).toContain("<li>one</li>");
    expect(out).toContain("<ol>");
  });

  it("never emits raw HTML from agent text", () => {
    const out = html('Hello <script>alert(1)</script> and <img src=x onerror=alert(1)>');
    expect(out).not.toContain("<script>");
    expect(out).not.toContain("<img");
    expect(out).toContain("&lt;script&gt;");
  });

  it("escapes markup inside fenced code blocks", () => {
    const out = html("```html\n<b>bold</b>\n```");
    expect(out).toContain("&lt;b&gt;");
    expect(out).not.toContain("<b>bold</b>");
  });

  it("links only credential-free https URLs", () => {
    const ok = html("[docs](https://example.com/page)");
    expect(ok).toContain('href="https://example.com/page"');
    expect(ok).toContain('rel="noreferrer noopener"');

    for (const url of [
      "http://example.com",
      "javascript:alert(1)",
      "data:text/html;base64,SGVsbG8=",
      "//example.com",
      "https://user:pass@example.com",
    ]) {
      const out = html(`[click](${url})`);
      expect(out).not.toContain("href=");
      expect(out).toContain("click");
    }
  });

  it("renders images as alt text only (no <img>)", () => {
    const out = html("![a chart](https://example.com/chart.png)");
    expect(out).not.toContain("<img");
    expect(out).toContain("a chart");
  });
});
