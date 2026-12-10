/**
 * Error catalog generator (Portal D13): scans the developer-portal API
 * surface for stable problem codes and emits docs/portal/error-catalog.md.
 *
 * Usage: node scripts/gen-error-catalog.mjs
 * Prints one JSON summary line. Output is deterministic (sorted codes,
 * sources, and statuses; no timestamps) so re-runs diff cleanly in CI.
 *
 * Patterns recognized (verified against the current tree):
 * - Routes (apps/api/src/routes/dev*.ts): problemResult(status, code,
 *   detail, ...) and sendProblem(reply, status, code, ...) calls with
 *   literal string codes. Parameter positions are read from each file's
 *   own helper signature, because sendProblem takes an extra `title`
 *   argument in devOidc.ts. Calls forwarding a dynamic err.code are
 *   counted, not catalogued here — their codes originate in the catalog
 *   layer below.
 * - Catalog (apps/api/src/catalog/*.ts): `throw new XError(...)` where
 *   args are (status, code, detail) numeric-first classes or
 *   (code, message) code-first classes; classes with a fixed
 *   `readonly code = "..."` (LifecycleError, ImmutableVersionError) are
 *   resolved from the class body.
 * - Catalog issue objects: `{ code: "...", ..., message: "..." }`
 *   (validator issues in validate.ts, scope-lint findings in
 *   scopeLint.ts). Meaning is the nearest following message string.
 * - TITLES maps (status -> title) in the dev routes, merged in a
 *   closing section; disagreements between files are shown, not hidden.
 */
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const routesDir = join(root, "apps", "api", "src", "routes");
const catalogDir = join(root, "apps", "api", "src", "catalog");

const rel = (p) => relative(root, p).split("\\").join("/");
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Split a parenthesised argument list starting at text[openIdx] === "(".
 *  String/template aware; returns [argStrings, indexAfterClose]. */
function splitArgs(text, openIdx) {
  const args = [];
  // Start just inside the opening paren at depth 1 so arg 0 is clean.
  let depth = 1;
  let cur = "";
  let quote = null; // "'", '"', or "`"
  let tplDepth = 0; // ${ } nesting inside a template literal
  for (let i = openIdx + 1; i < text.length; i++) {
    const ch = text[i];
    if (quote === "`") {
      cur += ch;
      if (ch === "\\") {
        if (i + 1 < text.length) cur += text[++i];
        continue;
      }
      if (tplDepth === 0 && ch === "`") quote = null;
      else if (ch === "$" && text[i + 1] === "{") {
        tplDepth++;
        cur += text[++i];
      } else if (tplDepth > 0 && ch === "{") tplDepth++;
      else if (tplDepth > 0 && ch === "}") tplDepth--;
      continue;
    }
    if (quote) {
      cur += ch;
      if (ch === "\\") {
        if (i + 1 < text.length) cur += text[++i];
      } else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0 && ch === ")") {
        if (cur.trim() !== "" || args.length > 0) args.push(cur);
        return [args, i + 1];
      }
    }
    if (depth === 1 && ch === ",") {
      args.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  return [args, text.length];
}

/** String content of a string/template literal expression, else null.
 *  Template interpolations render as "{...}" so output stays stable. */
function literalValue(expr) {
  if (typeof expr !== "string") return null;
  const s = expr.trim();
  if (s.startsWith('"') || s.startsWith("'")) {
    const q = s[0];
    let out = "";
    for (let i = 1; i < s.length; i++) {
      if (s[i] === "\\" && i + 1 < s.length) {
        out += s[i + 1];
        i++;
      } else if (s[i] === q) return out;
      else out += s[i];
    }
    return null;
  }
  if (s.startsWith("`")) {
    let out = "";
    let depth = 0;
    for (let i = 1; i < s.length; i++) {
      const ch = s[i];
      if (depth > 0) {
        if (ch === "{" ) depth++;
        else if (ch === "}") {
          depth--;
          if (depth === 0) continue;
        }
        continue;
      }
      if (ch === "$" && s[i + 1] === "{") {
        depth = 1;
        out += "{...}";
        i++;
        continue;
      }
      if (ch === "`") return out;
      out += ch;
    }
    return null;
  }
  return null;
}

/** Index of param `name` in `function helperName(...)` within text, else -1. */
function paramIndex(text, helperName, paramName) {
  const at = text.indexOf(`function ${helperName}(`);
  if (at === -1) return -1;
  const [params] = splitArgs(text, text.indexOf("(", at));
  return params.findIndex((p) => {
    const name = p.split(":")[0].split("=")[0].trim().replace(/\?$/, "");
    return name === paramName;
  });
}

function findCallSites(text, helperName) {
  const sites = [];
  const re = new RegExp(`${helperName}\\(`, "g");
  let m;
  while ((m = re.exec(text)) !== null) {
    // Skip the helper's own declaration.
    if (/function\s*$/.test(text.slice(Math.max(0, m.index - 12), m.index))) continue;
    const [args] = splitArgs(text, m.index + helperName.length);
    sites.push({ args, pos: m.index });
  }
  return sites;
}

function cleanMeaning(raw) {
  if (!raw) return "";
  let s = raw.replace(/\s+/g, " ").trim();
  if (s.length > 160) s = `${s.slice(0, 159)}…`;
  return s.replace(/\|/g, "\\|");
}

function collectFiles(dir, prefix) {
  return readdirSync(dir)
    .filter((n) => n.startsWith(prefix) && n.endsWith(".ts") && !n.includes(".test."))
    .map((n) => join(dir, n))
    .sort(cmp);
}

const routeFiles = collectFiles(routesDir, "dev");
const catalogFiles = readdirSync(catalogDir)
  .filter((n) => n.endsWith(".ts") && !n.includes(".test."))
  .map((n) => join(catalogDir, n))
  .sort(cmp);
const allFiles = [...routeFiles, ...catalogFiles].sort(cmp);

// Fixed-code error classes: class name -> { code, messageTemplate }.
const fixedCodeClasses = new Map();
for (const file of catalogFiles) {
  const text = readFileSync(file, "utf8");
  const classRe = /class (\w+Error)\b/g;
  let m;
  while ((m = classRe.exec(text)) !== null) {
    const body = text.slice(m.index, m.index + 900);
    const codeMatch = body.match(/readonly code\s*=\s*"([^"]+)"/);
    if (!codeMatch) continue;
    // Message from the class's super(...) call; literalValue copes with
    // nested template literals (e.g. PackageValidationError).
    let message = "";
    const superAt = body.indexOf("super(");
    if (superAt !== -1) {
      const [superArgs] = splitArgs(body, superAt + "super".length);
      message = literalValue(superArgs[0]) ?? "";
    }
    fixedCodeClasses.set(m[1], {
      code: codeMatch[1],
      message,
    });
  }
}

/** code -> { statuses:Set, details:Map, sources:Set, kinds:Set } */
const catalog = new Map();
let dynamicSites = 0;
let parsedSites = 0;

function record(code, status, detail, source, kind) {
  if (!code) return;
  parsedSites++;
  let row = catalog.get(code);
  if (!row) {
    row = { statuses: new Set(), details: new Map(), sources: new Set(), kinds: new Set() };
    catalog.set(code, row);
  }
  if (status !== null && status !== undefined) row.statuses.add(status);
  const d = cleanMeaning(detail);
  if (d) row.details.set(d, (row.details.get(d) ?? 0) + 1);
  row.sources.add(source);
  row.kinds.add(kind);
}

// --- Routes: problemResult / sendProblem literal-code call sites. ---
for (const file of routeFiles) {
  const text = readFileSync(file, "utf8");
  const source = rel(file);
  const helpers = [
    { name: "problemResult", statusParam: "status", codeParam: "code", detailParam: "detail", kind: "problem" },
    { name: "sendProblem", statusParam: "status", codeParam: "code", detailParam: "detail", kind: "problem" },
  ];
  for (const helper of helpers) {
    const si = paramIndex(text, helper.name, helper.statusParam);
    const ci = paramIndex(text, helper.name, helper.codeParam);
    const di = paramIndex(text, helper.name, helper.detailParam);
    if (si === -1 || ci === -1) continue;
    for (const site of findCallSites(text, helper.name)) {
      const code = literalValue(site.args[ci]);
      if (code === null) {
        dynamicSites++; // forwards err.code; origin is scanned in catalog/
        continue;
      }
      const statusExpr = (site.args[si] ?? "").trim();
      let status = null;
      if (/^\d+$/.test(statusExpr)) status = Number(statusExpr);
      else if (statusExpr !== "") status = "varies";
      record(code, status, di >= 0 ? literalValue(site.args[di]) : null, source, helper.kind);
    }
  }
}

// --- Catalog: throw new XError(...) with literal or fixed codes. ---
for (const file of catalogFiles) {
  const text = readFileSync(file, "utf8");
  const source = rel(file);
  const throwRe = /throw new (\w+Error)\(/g;
  let m;
  while ((m = throwRe.exec(text)) !== null) {
    const [args] = splitArgs(text, m.index + m[0].length - 1);
    const first = (args[0] ?? "").trim();
    const second = args.length > 1 ? literalValue(args[1]) : null;
    if (/^\d+$/.test(first) && second !== null) {
      record(second, Number(first), literalValue(args[2]), source, "catalog error");
    } else if (literalValue(first) !== null) {
      record(literalValue(first), null, second, source, "catalog error");
    } else if (fixedCodeClasses.has(m[1])) {
      const fixed = fixedCodeClasses.get(m[1]);
      record(fixed.code, null, fixed.message, source, "catalog error");
    }
    // Variable-only throws (e.g. new ImportError(variable, ...)) have no
    // literal code to catalogue; the class itself is documented above.
  }
  // Issue objects: { code: "...", ..., message: "..." }.
  const kind = source.endsWith("scopeLint.ts") ? "lint finding" : "issue code";
  const codeRe = /\bcode:\s*"([^"]+)"/g;
  let cm;
  while ((cm = codeRe.exec(text)) !== null) {
    const window = text.slice(cm.index, cm.index + 420);
    const msg = window.match(/\bmessage:\s*("(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`)/);
    record(cm[1], null, msg ? literalValue(msg[1]) : null, source, kind);
  }
}

// --- TITLES maps (status -> title), merged across dev routes. ---
const titles = new Map(); // status -> { titles:Set, sources:Set }
for (const file of routeFiles) {
  const text = readFileSync(file, "utf8");
  const block = text.match(/const TITLES[^=]*=\s*\{([\s\S]*?)\};/);
  if (!block) continue;
  const entryRe = /(\d+)\s*:\s*"([^"]+)"/g;
  let em;
  while ((em = entryRe.exec(block[1])) !== null) {
    const status = Number(em[1]);
    let row = titles.get(status);
    if (!row) {
      row = { titles: new Set(), sources: new Set() };
      titles.set(status, row);
    }
    row.titles.add(em[2]);
    row.sources.add(rel(file));
  }
}

// --- Emit deterministic markdown. ---
const codes = [...catalog.keys()].sort(cmp);
const lines = [];
lines.push("# Developer Portal error catalog (generated)");
lines.push("");
lines.push("<!-- GENERATED by scripts/gen-error-catalog.mjs — do not edit by hand. -->");
lines.push("<!-- Regenerate: node scripts/gen-error-catalog.mjs -->");
lines.push("");
lines.push("Stable problem codes returned by the `/dev/v1` portal API, scanned");
lines.push("from `apps/api/src/routes/dev*.ts` and `apps/api/src/catalog/*.ts`.");
lines.push("Regenerate after changing any error site; CI should diff this file.");
lines.push("");
lines.push(`- Files scanned: ${allFiles.length} (${routeFiles.length} route files, ${catalogFiles.length} catalog files)`);
lines.push(`- Distinct codes: ${codes.length} from ${parsedSites} literal call/throw/issue sites`);
lines.push(`- Dynamic forwarding sites (route layer passes through catalog \`err.code\`/\`err.status\`; codes originate in catalog/): ${dynamicSites}`);
lines.push("");
lines.push("How to read this table:");
lines.push("");
lines.push("- **HTTP statuses** is the union of statuses seen at literal sites for");
lines.push("  the code. `varies` means at least one site forwards a catalog-layer");
lines.push("  status variable. `—` means the defining site carries no HTTP status");
lines.push("  (code-first catalog error classes, validation issues, lint findings);");
lines.push("  the route layer assigns the HTTP status when mapping them (for example");
lines.push("  package validation failures surface as `422 validation_failed`).");
lines.push("- **Meaning** is the most frequent literal detail/message for the code;");
lines.push("  `(+N other wordings)` is appended when sites word it differently.");
lines.push("- **Kind**: `problem` = RFC-7807-style problem response from a route");
lines.push("  helper; `catalog error` = thrown `*Error` class in catalog/;");
lines.push("  `issue code` = validator issue object; `lint finding` = scope-lint");
lines.push("  finding (not itself an HTTP response).");
lines.push("");
lines.push("| Code | HTTP statuses | Meaning | Kind | Source files |");
lines.push("|---|---|---|---|---|");
for (const code of codes) {
  const row = catalog.get(code);
  const numeric = [...row.statuses].filter((s) => typeof s === "number").sort((a, b) => a - b);
  const parts = numeric.map(String);
  if (row.statuses.has("varies")) parts.push("varies");
  const statuses = parts.length > 0 ? parts.join(", ") : "—";
  const details = [...row.details.entries()].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]));
  let meaning = details.length > 0 ? details[0][0] : "—";
  if (details.length > 1) meaning += ` (+${details.length - 1} other wording${details.length - 1 === 1 ? "" : "s"})`;
  const kinds = [...row.kinds].sort(cmp).join(", ");
  const sources = [...row.sources].sort(cmp).join(", ");
  lines.push(`| ${code} | ${statuses} | ${meaning} | ${kinds} | ${sources} |`);
}
lines.push("");
lines.push("## Status titles (TITLES maps, merged)");
lines.push("");
lines.push("The dev routes share a per-status `TITLES` map used as the problem");
lines.push("`title`. Merged across all route files that define one; a status");
lines.push("with several titles lists every distinct wording found.");
lines.push("");
lines.push("| HTTP status | Title(s) | Files defining TITLES |");
lines.push("|---|---|---|");
for (const status of [...titles.keys()].sort((a, b) => a - b)) {
  const row = titles.get(status);
  const titlesList = [...row.titles].sort(cmp).join(" / ");
  lines.push(`| ${status} | ${titlesList.replace(/\|/g, "\\|")} | ${row.sources.size} |`);
}
lines.push("");

const outPath = join(root, "docs", "portal", "error-catalog.md");
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, `${lines.join("\n")}\n`, "utf8");
console.log(
  JSON.stringify({
    msg: "error catalog generated",
    codes: codes.length,
    sites: parsedSites,
    dynamicForwardSites: dynamicSites,
    filesScanned: allFiles.length,
    output: rel(outPath),
  }),
);
