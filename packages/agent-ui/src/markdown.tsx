import * as React from "react";

/**
 * Strict allowlist markdown renderer for agent-authored text
 * (docs/sdk/06-security-model.md §13, schema S-085).
 *
 * Supported blocks: ATX headings (#–######, rendered h3–h5 so agent
 * content cannot hijack the host page outline), paragraphs, unordered
 * and ordered lists, fenced code blocks, blockquotes, thematic breaks.
 * Supported inline: `code`, strong/emphasis (asterisk or underscore
 * forms), and links — [label](https://…) only, credential-free, opened in a new
 * tab with rel="noreferrer noopener". http:, javascript:, data:,
 * protocol-relative and credentialed URLs render as plain label text
 * with no href. Images render as their alt text. Raw HTML is never
 * parsed: everything else is a React text node, so markup in agent
 * text displays literally instead of executing. No
 * dangerouslySetInnerHTML anywhere (enforced by lint).
 */

export interface MarkdownProps {
  text: string;
  id?: string | undefined;
  className?: string | undefined;
}

const MAX_MARKDOWN_CHARS = 20_000;
const MAX_BLOCKS = 200;

const INLINE_RE_SOURCE =
  /\\(.)|`([^`]+)`|!\[([^\]]*)\]\(([^)\s]+)\)|\[([^\]]+)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*]+)\*|_([^_]+)_/g;

function isSafeHttpsUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

function renderInline(text: string, keyPrefix: string, depth: number): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let counter = 0;
  const pushText = (value: string) => {
    if (value) nodes.push(value);
  };
  // Fresh regex per call: recursive rendering must not share lastIndex.
  const inlineRe = new RegExp(INLINE_RE_SOURCE, "g");
  let match: RegExpExecArray | null;
  while ((match = inlineRe.exec(text)) !== null) {
    pushText(text.slice(lastIndex, match.index));
    lastIndex = match.index + match[0].length;
    const key = `${keyPrefix}:${counter++}`;
    const [
      ,
      escaped,
      code,
      imageAlt,
      imageUrl,
      linkLabel,
      linkUrl,
      strongStar,
      strongUnder,
      emStar,
      emUnder,
    ] = match as unknown as [
      string,
      string | undefined,
      string | undefined,
      string | undefined,
      string | undefined,
      string | undefined,
      string | undefined,
      string | undefined,
      string | undefined,
      string | undefined,
      string | undefined,
    ];
    void imageUrl;
    if (escaped !== undefined) {
      pushText(escaped);
    } else if (code !== undefined) {
      nodes.push(<code key={key}>{code}</code>);
    } else if (imageAlt !== undefined) {
      // Images are never embedded from agent text; alt text only.
      pushText(imageAlt);
    } else if (linkLabel !== undefined && linkUrl !== undefined) {
      const children =
        depth < 3 ? renderInline(linkLabel, key, depth + 1) : [linkLabel];
      if (isSafeHttpsUrl(linkUrl)) {
        nodes.push(
          <a key={key} href={linkUrl} target="_blank" rel="noreferrer noopener">
            {children}
          </a>,
        );
      } else {
        // Unsafe/non-https schemes render as plain label text, no href.
        nodes.push(<React.Fragment key={key}>{children}</React.Fragment>);
      }
    } else if (strongStar !== undefined || strongUnder !== undefined) {
      const inner = (strongStar ?? strongUnder) as string;
      nodes.push(
        <strong key={key}>
          {depth < 3 ? renderInline(inner, key, depth + 1) : inner}
        </strong>,
      );
    } else if (emStar !== undefined || emUnder !== undefined) {
      const inner = (emStar ?? emUnder) as string;
      nodes.push(
        <em key={key}>{depth < 3 ? renderInline(inner, key, depth + 1) : inner}</em>,
      );
    }
  }
  pushText(text.slice(lastIndex));
  return nodes;
}


type Block =
  | { kind: "heading"; level: 3 | 4 | 5; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "ul"; items: string[] }
  | { kind: "ol"; items: string[] }
  | { kind: "code"; language: string | undefined; code: string }
  | { kind: "blockquote"; text: string }
  | { kind: "hr" };

function parseBlocks(text: string): Block[] {
  const lines = text.split("\n");
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  const flushParagraph = () => {
    if (paragraph.length > 0) {
      blocks.push({ kind: "paragraph", text: paragraph.join(" ") });
      paragraph = [];
    }
  };

  let i = 0;
  while (i < lines.length && blocks.length < MAX_BLOCKS) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    const fence = /^```([^`\s]*)\s*$/.exec(trimmed);
    if (fence) {
      flushParagraph();
      const language = fence[1] ? fence[1] : undefined;
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      i += 1; // consume closing fence (or run past EOF harmlessly)
      blocks.push({ kind: "code", language, code: codeLines.join("\n") });
      continue;
    }

    const heading = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (heading) {
      flushParagraph();
      const hashes = heading[1] ?? "#";
      const level = hashes.length <= 1 ? 3 : hashes.length === 2 ? 4 : 5;
      blocks.push({ kind: "heading", level, text: (heading[2] ?? "").trim() });
      i += 1;
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flushParagraph();
      blocks.push({ kind: "hr" });
      i += 1;
      continue;
    }

    if (trimmed.startsWith(">")) {
      flushParagraph();
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i] ?? "").trim().startsWith(">")) {
        quoteLines.push((lines[i] ?? "").trim().replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push({ kind: "blockquote", text: quoteLines.join(" ") });
      continue;
    }

    if (/^[-*+]\s+/.test(trimmed)) {
      flushParagraph();
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test((lines[i] ?? "").trim())) {
        items.push((lines[i] ?? "").trim().replace(/^[-*+]\s+/, ""));
        i += 1;
      }
      blocks.push({ kind: "ul", items });
      continue;
    }

    if (/^\d+[.)]\s+/.test(trimmed)) {
      flushParagraph();
      const items: string[] = [];
      while (i < lines.length && /^\d+[.)]\s+/.test((lines[i] ?? "").trim())) {
        items.push((lines[i] ?? "").trim().replace(/^\d+[.)]\s+/, ""));
        i += 1;
      }
      blocks.push({ kind: "ol", items });
      continue;
    }

    if (trimmed === "") {
      flushParagraph();
      i += 1;
      continue;
    }

    paragraph.push(trimmed);
    i += 1;
  }
  flushParagraph();
  return blocks;
}

/** Render allowlist-markdown text as React nodes (never raw HTML). */
export function Markdown({ text, id, className }: MarkdownProps) {
  const truncated = text.length > MAX_MARKDOWN_CHARS;
  const source = truncated ? text.slice(0, MAX_MARKDOWN_CHARS) : text;
  const blocks = React.useMemo(() => parseBlocks(source), [source]);

  return (
    <div id={id} className={className ? `asui-markdown ${className}` : "asui-markdown"}>
      {blocks.map((block, index) => {
        const key = `b${index}`;
        switch (block.kind) {
          case "heading": {
            const children = renderInline(block.text, key, 0);
            if (block.level === 3) return <h3 key={key}>{children}</h3>;
            if (block.level === 4) return <h4 key={key}>{children}</h4>;
            return <h5 key={key}>{children}</h5>;
          }
          case "paragraph":
            return <p key={key}>{renderInline(block.text, key, 0)}</p>;
          case "ul":
            return (
              <ul key={key}>
                {block.items.map((item, itemIndex) => (
                  <li key={itemIndex}>{renderInline(item, `${key}li${itemIndex}`, 0)}</li>
                ))}
              </ul>
            );
          case "ol":
            return (
              <ol key={key}>
                {block.items.map((item, itemIndex) => (
                  <li key={itemIndex}>{renderInline(item, `${key}li${itemIndex}`, 0)}</li>
                ))}
              </ol>
            );
          case "code":
            return (
              <pre key={key} data-language={block.language}>
                <code>{block.code}</code>
              </pre>
            );
          case "blockquote":
            return (
              <blockquote key={key}>{renderInline(block.text, key, 0)}</blockquote>
            );
          case "hr":
            return <hr key={key} />;
        }
      })}
      {truncated ? (
        <p className="asui-truncated-note">Text truncated for display.</p>
      ) : null}
    </div>
  );
}
