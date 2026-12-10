/**
 * `agentstore agent codegen` (M6 CLI, minimal honest scope):
 *  - `codegen manifest <entry>`: import the entry, extract its exported
 *    agent definition, and emit `agentstore.manifest.json` with name,
 *    version, JSON input/output schemas (sdk-ts `zodToJsonSchema`), and
 *    declared tool names. Entries that cannot be imported in-process
 *    (plain-Node .ts) fail with loader guidance — never a guessed schema.
 *  - `codegen --from <openapi.json>`: minimal OpenAPI JSON → manifest
 *    (JSON is a YAML subset; non-JSON YAML fails honestly in M6).
 *  - `codegen --eject <ir.json>`: emit a TS skeleton from a Studio IR
 *    file when the studio-interpreter eject is resolvable at runtime;
 *    otherwise a typed `studio_interpreter_unavailable` error.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { CliError } from "./errors.js";
import {
  extractAgentDef,
  importEntry,
  loadSdk,
  loadWorkspaceModule,
  type AgentDefLike,
} from "./load-agent.js";

export interface GeneratedManifest {
  manifestVersion: 1;
  name: string;
  version: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  tools: string[];
  [key: string]: unknown;
}

function toolNames(def: AgentDefLike): string[] {
  if (!Array.isArray(def.tools)) return [];
  return (def.tools as unknown[]).flatMap((t) => {
    if (typeof t === "object" && t !== null && typeof (t as { name?: unknown }).name === "string") {
      return [(t as { name: string }).name];
    }
    return typeof t === "string" ? [t] : [];
  });
}

async function schemaOf(schema: unknown, label: string): Promise<Record<string, unknown> | undefined> {
  if (schema === undefined || schema === null) return undefined;
  // Already a JSON schema object?
  if (typeof schema === "object" && !Array.isArray(schema) && ("type" in (schema as object) || "$schema" in (schema as object) || "properties" in (schema as object))) {
    return schema as Record<string, unknown>;
  }
  const sdk = await loadSdk();
  const convert = sdk.zodToJsonSchema;
  if (typeof convert !== "function") {
    throw new CliError("schema_conversion_unavailable", `sdk-ts zodToJsonSchema is unavailable; cannot convert the ${label} schema`);
  }
  return convert(schema);
}

/** Manifest from an in-process agent definition. */
export async function manifestFromDef(def: AgentDefLike): Promise<GeneratedManifest> {
  const name = typeof def.name === "string" && def.name !== ""
    ? def.name
    : typeof def.id === "string" && def.id !== ""
      ? def.id
      : undefined;
  if (name === undefined) {
    throw new CliError("invalid_argument", "agent definition has no name/id; codegen manifest needs one");
  }
  const inputSchema = await schemaOf(def.input, "input");
  const outputSchema = await schemaOf(def.output, "output");
  return {
    manifestVersion: 1,
    name,
    version: typeof def.version === "string" && def.version !== "" ? def.version : "0.0.0",
    ...(inputSchema !== undefined ? { inputSchema } : {}),
    ...(outputSchema !== undefined ? { outputSchema } : {}),
    tools: toolNames(def),
  };
}

/** Manifest from an entry module object (exported for tests). */
export async function manifestFromEntryModule(mod: unknown, entryLabel: string): Promise<GeneratedManifest> {
  const def = extractAgentDef(mod);
  if (def === null) {
    throw new CliError(
      "agent_def_not_found",
      `no agent definition exported from ${entryLabel}. Export \`export default agent\` (defineAgent result) so codegen can read its schemas.`,
    );
  }
  return manifestFromDef(def);
}

/** Minimal OpenAPI JSON → manifest. */
export function manifestFromOpenApiJson(raw: unknown, sourceName: string): GeneratedManifest {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new CliError("invalid_argument", `${sourceName}: OpenAPI document must be a JSON object`);
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec["openapi"] !== "string") {
    throw new CliError("invalid_argument", `${sourceName}: missing "openapi" version field (is this an OpenAPI JSON document?)`);
  }
  const info = (typeof rec["info"] === "object" && rec["info"] !== null ? rec["info"] : {}) as Record<string, unknown>;
  const title = typeof info["title"] === "string" && info["title"] !== "" ? info["title"] : "openapi-agent";
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "openapi-agent";
  const paths = (typeof rec["paths"] === "object" && rec["paths"] !== null ? rec["paths"] : {}) as Record<string, unknown>;
  const operations = Object.entries(paths).flatMap(([p, ops]) =>
    (typeof ops === "object" && ops !== null ? Object.keys(ops as Record<string, unknown>) : []).map((method) => ({
      method,
      path: p,
    })),
  );
  return {
    manifestVersion: 1,
    name: slug,
    version: typeof info["version"] === "string" && info["version"] !== "" ? info["version"] : "0.0.0",
    source: "openapi",
    operations,
    tools: operations.map((op) => `${op.method.toLowerCase()} ${op.path}`),
  };
}

export interface CodegenDeps {
  cwd?: string;
  /** Injectable IR eject loader (tests); default: workspace dynamic import. */
  loadEject?: () => Promise<Record<string, unknown> | null>;
}

async function defaultLoadEject(): Promise<Record<string, unknown> | null> {
  try {
    return await loadWorkspaceModule("@agentstore/studio-interpreter", [
      "agents/studio-interpreter/src/eject.ts",
      "agents/studio-interpreter/src/index.ts",
      "packages/studio-interpreter/src/index.ts",
    ]);
  } catch {
    return null;
  }
}

function pickEjectFn(mod: Record<string, unknown>): ((ir: unknown) => unknown) | null {
  for (const name of ["eject", "ejectIr", "generate", "generateAgent", "emitTs", "emitTypeScript"]) {
    const fn = mod[name];
    if (typeof fn === "function") return fn as (ir: unknown) => unknown;
  }
  return null;
}

/**
 * `codegen --eject <ir.json> [--out file]`: emit a TS skeleton from a
 * Studio IR JSON file via the studio-interpreter eject when resolvable.
 */
export async function ejectIrFile(
  irFile: string,
  outFile: string | undefined,
  deps: CodegenDeps = {},
): Promise<{ outPath: string; bytes: number }> {
  let ir: unknown;
  try {
    ir = JSON.parse(readFileSync(irFile, "utf8")) as unknown;
  } catch (err) {
    throw new CliError("invalid_argument", `${irFile}: invalid IR JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  const mod = deps.loadEject !== undefined ? await deps.loadEject() : await defaultLoadEject();
  const fn = mod !== null ? pickEjectFn(mod) : null;
  if (fn === null) {
    throw new CliError(
      "studio_interpreter_unavailable",
      "Studio IR eject is not available in this build (agents/studio-interpreter has not landed, or exports no eject/generate function). " +
        "The IR file was validated as JSON; re-run once the studio-interpreter lands (coordinator integrates).",
    );
  }
  const produced = await fn(ir);
  let code: string;
  let files: Array<{ path: string; content: string }> | null = null;
  if (typeof produced === "string") {
    code = produced;
  } else if (typeof produced === "object" && produced !== null && Array.isArray((produced as { files?: unknown }).files)) {
    files = (produced as { files: Array<{ path: string; content: string }> }).files;
    code = files.map((f) => `// ---- ${f.path} ----\n${f.content}`).join("\n");
  } else if (typeof produced === "object" && produced !== null && typeof (produced as { code?: unknown }).code === "string") {
    code = (produced as { code: string }).code;
  } else {
    throw new CliError("studio_interpreter_unavailable", "studio-interpreter eject returned an unrecognized shape (expected string, {code}, or {files[]})");
  }
  const cwd = deps.cwd ?? process.cwd();
  const outPath = path.resolve(cwd, outFile ?? "agent.ejected.ts");
  writeFileSync(outPath, code.endsWith("\n") ? code : `${code}\n`, "utf8");
  return { outPath, bytes: Buffer.byteLength(code, "utf8") };
}

/** `codegen manifest <entry> [--out file]` core. */
export async function generateManifestFile(
  entry: string,
  outFile: string | undefined,
  deps: CodegenDeps = {},
): Promise<{ outPath: string; manifest: GeneratedManifest }> {
  const mod = await importEntry(entry);
  const manifest = await manifestFromEntryModule(mod, entry);
  const cwd = deps.cwd ?? process.cwd();
  const outPath = path.resolve(cwd, outFile ?? "agentstore.manifest.json");
  writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return { outPath, manifest };
}
