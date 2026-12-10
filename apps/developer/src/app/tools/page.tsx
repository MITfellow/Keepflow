"use client";

/**
 * /tools: the public tool catalogue (GET /v1/tools) — tools agents can
 * connect to in a workspace. This is read-only and is not your
 * organization's own tool list: tools you register for your agents are
 * managed in Studio (/build/studio), which is where create/disable
 * actions live. A service failure is shown as "not connected yet",
 * never as an empty catalogue.
 */

import { useEffect, useState } from "react";
import { Badge, Button } from "@agentstore/ui";
import {
  asRecord,
  devApiRequest,
  isUnavailableError,
  pickString,
  pickStringArray,
  problemMessage,
} from "@/lib/devApi";

interface CatalogueTool {
  slug: string;
  name: string;
  type: string;
  tagline: string;
  description: string;
  scopes: string[];
  usedByCount: number;
  connectionState: string | null;
}

function normalizeTool(raw: unknown): CatalogueTool | null {
  const record = asRecord(raw);
  const slug = pickString(record, ["slug"]);
  const name = pickString(record, ["name"]);
  if (!slug || !name) return null;
  const usedByRaw = record["usedByCount"];
  const connectionRaw = record["connectionState"];
  return {
    slug,
    name,
    type: pickString(record, ["type"]) ?? "tool",
    tagline: pickString(record, ["tagline"]) ?? "",
    description: pickString(record, ["description"]) ?? "",
    scopes: pickStringArray(record, ["scopes"]),
    usedByCount:
      typeof usedByRaw === "number" && Number.isFinite(usedByRaw) ? usedByRaw : 0,
    connectionState:
      typeof connectionRaw === "string" && connectionRaw.length > 0
        ? connectionRaw
        : null,
  };
}

function normalizeItems(result: unknown): CatalogueTool[] {
  const rawItems = Array.isArray(result) ? result : asRecord(result)["items"];
  if (!Array.isArray(rawItems)) return [];
  return rawItems.flatMap((entry) => {
    const tool = normalizeTool(entry);
    return tool ? [tool] : [];
  });
}

function stateLabel(value: string): string {
  const spaced = value.replace(/[_-]+/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export default function ToolsPage() {
  const [tools, setTools] = useState<CatalogueTool[]>([]);
  const [loading, setLoading] = useState(false);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  async function loadTools() {
    setLoading(true);
    setUnavailable(null);
    setLoadError(null);
    try {
      const result = await devApiRequest<unknown>("/v1/tools");
      setTools(normalizeItems(result));
    } catch (error) {
      setTools([]);
      if (isUnavailableError(error)) {
        setUnavailable(
          `${problemMessage(error)} The tool catalogue could not be loaded — this is not an empty catalogue.`,
        );
      } else {
        setLoadError(problemMessage(error));
      }
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadTools();
    // Mount-only catalogue read; no organization is involved.
  }, []);

  return (
    <>
      <div className="agents-header">
        <div>
          <h1>Tools</h1>
          <p>
            Tools your agents can connect to in a workspace. This catalogue
            is read-only here — the tools your organization registers for
            its own agents live in Studio.
          </p>
        </div>
        <p>
          <a href="/build/studio">Manage your tools in Studio</a>
        </p>
      </div>

      <section className="panel" aria-labelledby="tools-catalogue-title">
        <h2 id="tools-catalogue-title">Tool catalogue</h2>
        <p>
          Connecting a tool happens in a workspace, where its scopes are
          approved before an agent can use it. Connection state is
          workspace-scoped, so it is not shown on this page unless the
          service reports one for this catalogue view.
        </p>

        {unavailable ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Tool catalogue not connected yet</p>
            <p>{unavailable}</p>
            <Button type="button" variant="secondary" size="large" onClick={() => void loadTools()}>
              Try again
            </Button>
          </div>
        ) : null}

        {loadError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Tools could not be loaded</p>
            <p>{loadError}</p>
            <Button type="button" variant="secondary" size="large" onClick={() => void loadTools()}>
              Try again
            </Button>
          </div>
        ) : null}

        {loading ? <p role="status">Loading tools…</p> : null}

        {!loading && !unavailable && !loadError && tools.length === 0 ? (
          <p className="field-note">
            No tools are published in the catalogue yet. Published tools
            will appear here.
          </p>
        ) : null}

        {tools.length > 0 ? (
          <ul className="catalog-list">
            {tools.map((tool) => (
              <li key={tool.slug} className="catalog-row">
                <div className="catalog-main">
                  <span className="catalog-title">{tool.name}</span>{" "}
                  <code>{tool.slug}</code>{" "}
                  <span className="catalog-badges">
                    <Badge tone="neutral">{stateLabel(tool.type)}</Badge>
                    {tool.connectionState ? (
                      <Badge
                        tone={
                          tool.connectionState === "connected"
                            ? "success"
                            : tool.connectionState === "expired" ||
                                tool.connectionState === "revoked"
                              ? "danger"
                              : "neutral"
                        }
                      >
                        {stateLabel(tool.connectionState)}
                      </Badge>
                    ) : null}
                  </span>
                  {tool.tagline ? (
                    <div className="catalog-meta">{tool.tagline}</div>
                  ) : null}
                  {tool.description ? (
                    <p className="catalog-meta">{tool.description}</p>
                  ) : null}
                  {tool.scopes.length > 0 ? (
                    <ul
                      className="chip-list"
                      aria-label={`Scopes for ${tool.name}`}
                    >
                      {tool.scopes.map((scope) => (
                        <li key={scope}>
                          <span className="studio-scope-chip">{scope}</span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <div className="catalog-meta">No scopes listed.</div>
                  )}
                  <div className="catalog-meta">
                    Connected in {tool.usedByCount.toLocaleString()}{" "}
                    {tool.usedByCount === 1 ? "workspace" : "workspaces"}
                    {!tool.connectionState
                      ? " · Connection state not shown in catalogue view"
                      : ""}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        ) : null}

        <p>
          <a href="/build/studio">Register or disable your own tools in Studio</a>
        </p>
      </section>
    </>
  );
}
