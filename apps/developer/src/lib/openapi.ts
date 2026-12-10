/**
 * Minimal extractor for docs/portal/openapi-dev-v1.yaml (SDK M7).
 *
 * No YAML dependency is added for this surface. A full parser would be
 * justified for a general OpenAPI renderer; here the page only needs, per
 * operation, the path, HTTP method, summary, tags, and the optional
 * `x-required-scopes` declaration. Those four facts sit on predictable
 * indentation in this one file (2-space paths, 4-space methods, 6-space
 * operation keys), so a small line scanner is exact for this contract and
 * fails loudly-by-omission elsewhere: anything it does not recognise is
 * simply not captured, never invented.
 *
 * Server-only: reads the YAML from disk at render time. The API Explorer
 * page is `force-static`, so the read happens at build time in the repo
 * checkout and the rendered list ships as static HTML. If the file is not
 * found (e.g. this app deployed without the docs tree), `readOpenApi()`
 * returns an honest `error` and the page shows its unavailable state
 * instead of a fabricated list.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export interface OpenApiOperation {
  method: string;
  path: string;
  summary: string;
  tags: string[];
  /**
   * Scopes from `x-required-scopes` when the YAML declares the key:
   * a non-empty list, or [] when declared empty (owner-session only).
   * null when the operation declares no `x-required-scopes`.
   */
  requiredScopes: string[] | null;
}

export interface OpenApiDocument {
  operations: OpenApiOperation[];
  /** Paths declared under `paths:` with no operations (e.g. internal-only). */
  operationlessPaths: string[];
  pathCount: number;
  error: string | null;
}

const HTTP_METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
  "trace",
]);

function candidateFiles(): string[] {
  const fromCwd = path.resolve(
    process.cwd(),
    "docs/portal/openapi-dev-v1.yaml",
  );
  const fromPackageCwd = path.resolve(
    process.cwd(),
    "../../docs/portal/openapi-dev-v1.yaml",
  );
  const fromModule = path.resolve(
    path.dirname(new URL(import.meta.url).pathname),
    "../../../../docs/portal/openapi-dev-v1.yaml",
  );
  return [fromCwd, fromPackageCwd, fromModule];
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    trimmed.startsWith('"') &&
    trimmed.endsWith('"')
  ) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      // Fall through to the raw inner text.
    }
    return trimmed.slice(1, -1);
  }
  if (
    trimmed.length >= 2 &&
    trimmed.startsWith("'") &&
    trimmed.endsWith("'")
  ) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

/** Parse a YAML flow sequence like `[agents:write]` or `[]`. */
function parseFlowList(value: string): string[] {
  const match = value.trim().match(/^\[(.*)\]$/);
  if (!match) return [];
  const inner = match[1]?.trim() ?? "";
  if (inner.length === 0) return [];
  return inner
    .split(",")
    .map((item) => unquote(item))
    .filter((item) => item.length > 0);
}

/**
 * Scan the YAML text for the `paths:` section only. Operation keys are
 * recognised at exactly 4-space indent; path keys at exactly 2-space
 * indent. `tags`, `summary`, and `x-required-scopes` are captured at
 * 6-space indent while an operation is open.
 */
export function parseOpenApiPaths(yamlText: string): OpenApiDocument {
  const lines = yamlText.split(/\r?\n/);
  const pathsStart = lines.findIndex((line) => line === "paths:");
  const operations: OpenApiOperation[] = [];
  const operationlessPaths: string[] = [];
  let pathCount = 0;

  if (pathsStart === -1) {
    return {
      operations,
      operationlessPaths,
      pathCount,
      error: "The OpenAPI document has no `paths:` section.",
    };
  }

  let currentPath: string | null = null;
  let currentPathHasOperation = false;
  let current: OpenApiOperation | null = null;

  const flushOperation = () => {
    if (current) operations.push(current);
    current = null;
  };
  const flushPath = () => {
    flushOperation();
    if (currentPath !== null && !currentPathHasOperation) {
      operationlessPaths.push(currentPath);
    }
  };

  for (let i = pathsStart + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";

    // A new top-level key ends the paths section.
    if (/^\S/.test(line)) {
      flushPath();
      currentPath = null;
      break;
    }

    const pathMatch = line.match(/^ {2}(\/\S+):\s*$/);
    if (pathMatch) {
      flushPath();
      currentPath = pathMatch[1] ?? null;
      currentPathHasOperation = false;
      pathCount += 1;
      continue;
    }

    const methodMatch = line.match(/^ {4}([a-z]+):\s*$/);
    if (methodMatch && HTTP_METHODS.has(methodMatch[1] ?? "") && currentPath) {
      flushOperation();
      current = {
        method: (methodMatch[1] ?? "").toUpperCase(),
        path: currentPath,
        summary: "",
        tags: [],
        requiredScopes: null,
      };
      currentPathHasOperation = true;
      continue;
    }

    if (!current) continue;

    const tagsMatch = line.match(/^ {6}tags:\s*(.+)$/);
    if (tagsMatch) {
      current.tags = parseFlowList(tagsMatch[1] ?? "");
      continue;
    }
    const summaryMatch = line.match(/^ {6}summary:\s*(.+)$/);
    if (summaryMatch) {
      current.summary = unquote(summaryMatch[1] ?? "");
      continue;
    }
    const scopesMatch = line.match(/^ {6}x-required-scopes:\s*(.+)$/);
    if (scopesMatch) {
      current.requiredScopes = parseFlowList(scopesMatch[1] ?? "");
      continue;
    }
  }
  flushPath();

  return { operations, operationlessPaths, pathCount, error: null };
}

export function readOpenApi(): OpenApiDocument {
  for (const candidate of candidateFiles()) {
    if (existsSync(candidate)) {
      try {
        return parseOpenApiPaths(readFileSync(candidate, "utf8"));
      } catch {
        return {
          operations: [],
          operationlessPaths: [],
          pathCount: 0,
          error: `The OpenAPI document could not be read (${candidate}).`,
        };
      }
    }
  }
  return {
    operations: [],
    operationlessPaths: [],
    pathCount: 0,
    error:
      "docs/portal/openapi-dev-v1.yaml was not found next to this app, so the API reference cannot be listed.",
  };
}

/** Group operations by their first tag, preserving document order. */
export function groupByTag(
  operations: OpenApiOperation[],
): { tag: string; operations: OpenApiOperation[] }[] {
  const groups: { tag: string; operations: OpenApiOperation[] }[] = [];
  const byTag = new Map<string, OpenApiOperation[]>();
  for (const operation of operations) {
    const tag = operation.tags[0] ?? "untagged";
    const existing = byTag.get(tag);
    if (existing) {
      existing.push(operation);
    } else {
      const list = [operation];
      byTag.set(tag, list);
      groups.push({ tag, operations: list });
    }
  }
  return groups;
}
