"use client";

/**
 * API Explorer list + search filter (SDK M7).
 *
 * The operations arrive as plain data from the server component, which
 * read docs/portal/openapi-dev-v1.yaml at render time (see
 * src/lib/openapi.ts). This component only filters what is already on the
 * page: it never executes a request. Reference only — call the API with
 * the CLI or an SDK.
 */

import { useMemo, useState } from "react";
import { Badge, Button, type StatusTone } from "@agentstore/ui";
import type { OpenApiOperation } from "@/lib/openapi";

export interface ApiExplorerProps {
  operations: OpenApiOperation[];
  pathCount: number;
  operationlessPaths: string[];
}

const METHOD_TONES: Record<string, StatusTone> = {
  GET: "success",
  POST: "info",
  PUT: "warning",
  PATCH: "warning",
  DELETE: "danger",
};

function operationMatches(operation: OpenApiOperation, query: string): boolean {
  if (query.length === 0) return true;
  const haystack = [
    operation.method,
    operation.path,
    operation.summary,
    ...operation.tags,
    ...(operation.requiredScopes ?? []),
  ]
    .join(" ")
    .toLowerCase();
  return query
    .split(/\s+/)
    .filter((term) => term.length > 0)
    .every((term) => haystack.includes(term));
}

export function ApiExplorer({
  operations,
  pathCount,
  operationlessPaths,
}: ApiExplorerProps) {
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();

  const groups = useMemo(() => {
    const byTag = new Map<string, OpenApiOperation[]>();
    const order: string[] = [];
    for (const operation of operations) {
      if (!operationMatches(operation, query)) continue;
      const tag = operation.tags[0] ?? "untagged";
      const existing = byTag.get(tag);
      if (existing) {
        existing.push(operation);
      } else {
        byTag.set(tag, [operation]);
        order.push(tag);
      }
    }
    return order.map((tag) => ({ tag, operations: byTag.get(tag) ?? [] }));
  }, [operations, query]);

  const visibleCount = groups.reduce(
    (total, group) => total + group.operations.length,
    0,
  );

  return (
    <div>
      <div className="sdk-search">
        <label htmlFor="sdk-api-search">Search operations</label>
        <input
          id="sdk-api-search"
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Method, path, summary, tag, or scope — e.g. releases:submit"
          autoComplete="off"
        />
        <p className="sdk-search-count" role="status">
          Showing {visibleCount} of {operations.length} operations across{" "}
          {pathCount} paths in the Developer Portal API.
        </p>
        {query.length > 0 ? (
          <div className="release-actions-row">
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => setSearch("")}
            >
              Clear search
            </Button>
          </div>
        ) : null}
      </div>

      {visibleCount === 0 ? (
        <section className="panel" aria-labelledby="sdk-api-none-title">
          <h2 id="sdk-api-none-title">No matching operations</h2>
          <p>
            Nothing in the reference matches your search. Clear the search to
            see every operation.
          </p>
        </section>
      ) : (
        groups.map((group) => (
          <section
            key={group.tag}
            className="panel sdk-api-group"
            aria-labelledby={`sdk-api-tag-${group.tag}`}
          >
            <h2 id={`sdk-api-tag-${group.tag}`}>{group.tag}</h2>
            <ul className="sdk-api-list">
              {group.operations.map((operation) => (
                <li
                  key={`${operation.method} ${operation.path}`}
                  className="sdk-api-row"
                >
                  <span className="sdk-method">
                    <Badge tone={METHOD_TONES[operation.method] ?? "neutral"}>
                      {operation.method}
                    </Badge>
                  </span>
                  <code className="sdk-path">{operation.path}</code>
                  <span className="sdk-summary">
                    {operation.summary || "No summary in the spec."}
                  </span>
                  {operation.requiredScopes !== null &&
                  operation.requiredScopes.length > 0 ? (
                    <span className="sdk-scope">
                      Requires scope: {operation.requiredScopes.join(", ")}
                    </span>
                  ) : null}
                  {operation.requiredScopes !== null &&
                  operation.requiredScopes.length === 0 ? (
                    <span className="sdk-scope">
                      Owner session only (no token scope may call this)
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        ))
      )}

      {operationlessPaths.length > 0 ? (
        <section className="panel" aria-labelledby="sdk-api-internal-title">
          <h2 id="sdk-api-internal-title">Paths with no operations</h2>
          <p>
            These paths are declared in the spec without any publisher
            operations, so there is nothing to call:
          </p>
          <ul className="sdk-api-list">
            {operationlessPaths.map((pathValue) => (
              <li key={pathValue} className="sdk-api-row">
                <code className="sdk-path">{pathValue}</code>
                <span className="sdk-summary">
                  No operations defined — internal only, describe only.
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
