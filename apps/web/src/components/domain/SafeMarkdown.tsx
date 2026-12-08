import * as React from "react";

/**
 * Tiny safe markdown subset (brief §9.10, §13): headings, bullets,
 * paragraphs. Rendered as React text nodes — no raw HTML ever reaches
 * the DOM, so agent output cannot inject markup.
 */
export function SafeMarkdown({ text }: { text: string }) {
  const blocks = React.useMemo(() => {
    const lines = text.split("\n");
    const out: Array<{ kind: "h1" | "h2" | "li" | "p"; text: string }> = [];
    let para: string[] = [];
    const flush = () => {
      if (para.length) out.push({ kind: "p", text: para.join(" ") });
      para = [];
    };
    for (const line of lines) {
      const t = line.trim();
      if (t.startsWith("## ")) {
        flush();
        out.push({ kind: "h2", text: t.slice(3) });
      } else if (t.startsWith("# ")) {
        flush();
        out.push({ kind: "h1", text: t.slice(2) });
      } else if (t.startsWith("- ")) {
        flush();
        out.push({ kind: "li", text: t.slice(2) });
      } else if (t === "") {
        flush();
      } else {
        para.push(t);
      }
    }
    flush();
    return out;
  }, [text]);

  return (
    <div className="flex flex-col gap-3">
      {blocks.map((b, i) => {
        if (b.kind === "h1") return <h3 key={i} className="type-title-2">{b.text}</h3>;
        if (b.kind === "h2") return <h4 key={i} className="type-title-3">{b.text}</h4>;
        if (b.kind === "li")
          return (
            <p key={i} className="type-body flex gap-2">
              <span aria-hidden>•</span>
              <span>{b.text}</span>
            </p>
          );
        return (
          <p key={i} className="type-body">
            {b.text}
          </p>
        );
      })}
    </div>
  );
}
