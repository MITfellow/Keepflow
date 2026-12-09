/**
 * Schema loading + $ref resolution for @agentstore/codegen.
 *
 * Source of truth (docs/sdk/08-compat-policy.md D-1): JSON Schema files in
 * packages/arp-spec/schemas/*.schema.json. Generated TS is committed and
 * CI-checked against these files; this loader is the only place that reads
 * them, and it resolves every cross-file reference through the registry
 * built here so the emitter never touches the filesystem.
 *
 * Supported $ref forms (anything else fails loudly with file + ref):
 * - "#/$defs/<name>" / "#/definitions/<name>"  (local def)
 * - "#"                                        (root of the same file)
 * - "<file>" / "<file>#/$defs/<name>"          (relative file name)
 * - "arp://agentstore/schemas/<file>#/$defs/<name>" (absolute $id, any
 *   scheme/host with that path shape — matched by $id map first, then by
 *   normalised file base)
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

/** A JSON Schema document node: an object schema or a boolean schema. */
export type Schema = SchemaObject | boolean;
export type SchemaObject = Record<string, unknown>;

export class CodegenError extends Error {
  override readonly name = "CodegenError";
}

export interface SchemaFile {
  /** Normalised base name, e.g. "common" for "common.schema.json". */
  base: string;
  /** File name as found on disk, e.g. "common.schema.json". */
  fileName: string;
  absPath: string;
  /** Root $id, when the document declares one. */
  id: string | undefined;
  /** Parsed root schema (always an object; boolean roots are rejected). */
  schema: SchemaObject;
}

export interface SchemaIndex {
  schemasDir: string;
  /** All schema files, sorted by fileName (code-unit order). */
  files: SchemaFile[];
  byBase: Map<string, SchemaFile>;
  byId: Map<string, SchemaFile>;
}

export interface ResolvedRef {
  fileBase: string;
  /** Def name exactly as written in $defs, or null for the file root. */
  defName: string | null;
  schema: Schema;
}

/** "common.schema.json" -> "common"; "agent.schema.json" -> "agent". */
export function normalizeBase(fileName: string): string {
  if (fileName.endsWith(".schema.json")) return fileName.slice(0, -".schema.json".length);
  if (fileName.endsWith(".json")) return fileName.slice(0, -".json".length);
  return fileName;
}

export function isSchemaObject(value: unknown): value is SchemaObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * All named definitions of a file ($defs plus legacy `definitions`),
 * sorted by raw def name (code-unit order). Throws on duplicate names
 * across $defs/definitions or on non-schema def values.
 */
export function defsOf(file: SchemaFile): Map<string, Schema> {
  const merged = new Map<string, Schema>();
  for (const section of ["$defs", "definitions"] as const) {
    const raw = file.schema[section];
    if (raw === undefined) continue;
    if (!isSchemaObject(raw)) {
      throw new CodegenError(`${file.fileName}: "${section}" must be an object`);
    }
    for (const [name, value] of Object.entries(raw)) {
      if (merged.has(name)) {
        throw new CodegenError(
          `${file.fileName}: duplicate definition "${name}" in $defs/definitions`,
        );
      }
      if (typeof value !== "boolean" && !isSchemaObject(value)) {
        throw new CodegenError(
          `${file.fileName}: definition "${name}" must be a schema object or boolean`,
        );
      }
      merged.set(name, value);
    }
  }
  const sorted = [...merged.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return new Map(sorted);
}

/**
 * Load every *.schema.json in `schemasDir` (sorted). A missing directory
 * yields an empty index — the CLI reports that as "nothing to generate"
 * rather than crashing, because the schemas package lands concurrently
 * (SDK M1) and generation must stay re-runnable/idempotent.
 */
export async function loadSchemas(schemasDir: string): Promise<SchemaIndex> {
  const byBase = new Map<string, SchemaFile>();
  const byId = new Map<string, SchemaFile>();
  let entries: string[];
  try {
    entries = await readdir(schemasDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { schemasDir, files: [], byBase, byId };
    }
    throw err;
  }
  const fileNames = entries
    .filter((name) => name.endsWith(".schema.json"))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const files: SchemaFile[] = [];
  for (const fileName of fileNames) {
    const absPath = path.join(schemasDir, fileName);
    const text = await readFile(absPath, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch (err) {
      throw new CodegenError(`${fileName}: invalid JSON: ${(err as Error).message}`);
    }
    if (!isSchemaObject(parsed)) {
      throw new CodegenError(`${fileName}: root schema must be a JSON object`);
    }
    const base = normalizeBase(fileName);
    const existing = byBase.get(base);
    if (existing) {
      throw new CodegenError(
        `${fileName}: normalised base "${base}" collides with ${existing.fileName}`,
      );
    }
    const rawId = parsed["$id"];
    const id = typeof rawId === "string" && rawId.length > 0 ? rawId : undefined;
    const file: SchemaFile = { base, fileName, absPath, id, schema: parsed };
    // Validate defs eagerly so duplicates/shape errors surface at load.
    defsOf(file);
    if (id !== undefined) {
      const other = byId.get(id);
      if (other) {
        throw new CodegenError(`${fileName}: duplicate $id "${id}" (also in ${other.fileName})`);
      }
      byId.set(id, file);
    }
    byBase.set(base, file);
    files.push(file);
  }
  return { schemasDir, files, byBase, byId };
}

function decodePointerPart(part: string): string {
  let decoded = part;
  try {
    decoded = decodeURIComponent(part);
  } catch {
    decoded = part;
  }
  return decoded.replaceAll("~1", "/").replaceAll("~0", "~");
}

/**
 * Resolve a $ref appearing in `fromFile` to its target schema.
 * Throws CodegenError (file + ref) on unknown files, unknown defs, or
 * unsupported ref forms (deep pointers, $anchors, ...).
 */
export function resolveRef(index: SchemaIndex, ref: string, fromFile: SchemaFile): ResolvedRef {
  const hashAt = ref.indexOf("#");
  const uriPart = hashAt === -1 ? ref : ref.slice(0, hashAt);
  const fragment = hashAt === -1 ? "" : ref.slice(hashAt + 1);

  let targetFile: SchemaFile | undefined;
  if (uriPart === "") {
    targetFile = fromFile;
  } else {
    targetFile = index.byId.get(uriPart);
    if (!targetFile) {
      const lastSegment = uriPart.split("/").pop() ?? "";
      targetFile = index.byBase.get(normalizeBase(decodePointerPart(lastSegment)));
    }
  }
  if (!targetFile) {
    throw new CodegenError(`${fromFile.fileName}: unresolved $ref "${ref}": unknown schema file`);
  }

  if (fragment === "") {
    return { fileBase: targetFile.base, defName: null, schema: targetFile.schema };
  }
  const parts = fragment.split("/").slice(1).map(decodePointerPart);
  const [head, name, ...rest] = parts;
  if ((head === "$defs" || head === "definitions") && name !== undefined && rest.length === 0) {
    const defs = defsOf(targetFile);
    const schema = defs.get(name);
    if (schema === undefined) {
      throw new CodegenError(
        `${fromFile.fileName}: unresolved $ref "${ref}": no definition "${name}" in ${targetFile.fileName}`,
      );
    }
    return { fileBase: targetFile.base, defName: name, schema };
  }
  throw new CodegenError(
    `${fromFile.fileName}: unsupported $ref "${ref}": only "#", "#/$defs/<name>" and file refs into $defs are supported`,
  );
}
