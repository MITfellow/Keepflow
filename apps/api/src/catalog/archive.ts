import { createHash } from "node:crypto";
import { unzipSync } from "fflate";
import type { AgentDetail } from "@agentstore/contracts";
import { validatePackage } from "./validate.js";

/**
 * ZIP agent packages (spec §1): strict archive limits and path rules.
 * ≤50 MiB compressed, ≤200 MiB uncompressed, ≤2,000 entries,
 * compression ratio ≤100:1, no absolute/traversal/reserved-name paths,
 * UTF-8 names, case-insensitive collision check. agent.json at the
 * archive root is the manifest (validated by the same scanner as JSON
 * imports); code agents must ship entrypoint/ files (stored as text).
 */

export const ARCHIVE_LIMITS = {
  maxCompressedBytes: 50 * 1024 * 1024,
  maxUncompressedBytes: 200 * 1024 * 1024,
  maxEntries: 2000,
  maxRatio: 100,
  maxStoredTextBytes: 10 * 1024 * 1024,
} as const;

export class ArchiveError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ArchiveError";
    this.code = code;
  }
}

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const SAFE_PATH = /^[A-Za-z0-9._/-]+$/;

function validateEntryPath(name: string): void {
  if (!name || name.startsWith("/") || name.startsWith("\\")) {
    throw new ArchiveError("archive_path_invalid", `Invalid entry path: ${name}`);
  }
  if (/^[A-Za-z]:/.test(name)) {
    throw new ArchiveError("archive_path_invalid", `Drive-letter path not allowed: ${name}`);
  }
  if (name.includes("\\")) {
    throw new ArchiveError("archive_path_invalid", `Backslashes not allowed in entry paths: ${name}`);
  }
  if (!SAFE_PATH.test(name)) {
    throw new ArchiveError("archive_path_invalid", `Entry path contains illegal characters: ${name}`);
  }
  const segments = name.split("/");
  if (segments.some((s) => s === ".." || s === "." || s === "")) {
    // Empty segments come from trailing slash (dirs) or // — both rejected
    // except a single trailing slash which fflate may emit for folders.
    const isDirEntry = name.endsWith("/") && segments.filter(Boolean).every((s) => s !== ".." && s !== ".");
    if (!isDirEntry) {
      throw new ArchiveError("archive_path_invalid", `Traversal or malformed entry path: ${name}`);
    }
  }
  for (const seg of segments) {
    if (RESERVED.test(seg)) {
      throw new ArchiveError("archive_path_invalid", `Windows reserved name in path: ${name}`);
    }
  }
}

export interface ParsedArchive {
  manifest: AgentDetail;
  /** Text-decodable files safe to store/execute (path → utf8 content). */
  textFiles: Map<string, string>;
  entrypointPath: string | null;
  archiveHash: string;
  entryCount: number;
}

export function parseAgentArchive(bytes: Uint8Array): ParsedArchive {
  if (bytes.byteLength > ARCHIVE_LIMITS.maxCompressedBytes) {
    throw new ArchiveError("archive_too_large", "Archive exceeds 50 MiB compressed limit.");
  }
  const archiveHash = createHash("sha256").update(bytes).digest("hex");

  let declaredTotal = 0;
  let declaredEntries = 0;
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(bytes, {
      filter: (file) => {
        declaredEntries += 1;
        if (declaredEntries > ARCHIVE_LIMITS.maxEntries) {
          throw new ArchiveError("archive_too_many_entries", `Archive has more than ${ARCHIVE_LIMITS.maxEntries} entries.`);
        }
        validateEntryPath(file.name);
        if (file.originalSize !== undefined) {
          if (file.originalSize > ARCHIVE_LIMITS.maxUncompressedBytes) {
            throw new ArchiveError("archive_too_large", "Uncompressed size exceeds 200 MiB limit.");
          }
          declaredTotal += file.originalSize;
          if (declaredTotal > ARCHIVE_LIMITS.maxUncompressedBytes) {
            throw new ArchiveError("archive_too_large", "Uncompressed size exceeds 200 MiB limit.");
          }
          if (bytes.byteLength > 0 && file.originalSize / Math.max(bytes.byteLength, 1) > ARCHIVE_LIMITS.maxRatio) {
            throw new ArchiveError("archive_ratio_exceeded", "Compression ratio exceeds 100:1 (possible zip bomb).");
          }
        }
        return true;
      },
    });
  } catch (e) {
    if (e instanceof ArchiveError) throw e;
    throw new ArchiveError("archive_invalid", `Cannot unzip archive: ${e instanceof Error ? e.message : String(e)}`);
  }

  const names = Object.keys(entries);
  if (names.length > ARCHIVE_LIMITS.maxEntries) {
    throw new ArchiveError("archive_too_many_entries", `Archive has ${names.length} entries (max ${ARCHIVE_LIMITS.maxEntries}).`);
  }
  const seenLower = new Set<string>();
  let totalUncompressed = 0;
  for (const name of names) {
    validateEntryPath(name);
    const lower = name.toLowerCase();
    if (seenLower.has(lower)) {
      throw new ArchiveError("archive_path_collision", `Case-insensitive path collision: ${name}`);
    }
    seenLower.add(lower);
    totalUncompressed += entries[name]?.byteLength ?? 0;
  }
  if (totalUncompressed > ARCHIVE_LIMITS.maxUncompressedBytes) {
    throw new ArchiveError("archive_too_large", "Uncompressed size exceeds 200 MiB limit.");
  }
  if (bytes.byteLength > 0 && totalUncompressed / bytes.byteLength > ARCHIVE_LIMITS.maxRatio) {
    throw new ArchiveError("archive_ratio_exceeded", "Compression ratio exceeds 100:1 (possible zip bomb).");
  }

  const manifestBytes = entries["agent.json"];
  if (!manifestBytes) {
    throw new ArchiveError("manifest_missing", "Archive root must contain agent.json.");
  }
  if (manifestBytes.byteLength > 512 * 1024) {
    throw new ArchiveError("archive_manifest_too_large", "agent.json exceeds the 512 KiB limit.");
  }
  let manifestRaw: unknown;
  try {
    manifestRaw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes)) as unknown;
  } catch {
    throw new ArchiveError("manifest_invalid", "agent.json is not valid UTF-8 JSON.");
  }
  const manifest = validatePackage(manifestRaw);

  const textFiles = new Map<string, string>();
  let storedBytes = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (const [name, data] of Object.entries(entries)) {
    if (name === "agent.json" || name.endsWith("/")) continue;
    try {
      const text = decoder.decode(data);
      storedBytes += data.byteLength;
      if (storedBytes > ARCHIVE_LIMITS.maxStoredTextBytes) {
        throw new ArchiveError("archive_too_large", "Stored text files exceed 10 MiB.");
      }
      textFiles.set(name, text);
    } catch (e) {
      if (e instanceof ArchiveError) throw e;
      // Binary asset: not stored (v1 stores text entrypoints only).
    }
  }

  let entrypointPath: string | null = null;
  if (manifest.runtimeKind === "code") {
    const candidates = [...textFiles.keys()].filter((p) => p.startsWith("entrypoint/")).sort();
    const js = candidates.find((p) => p.endsWith(".js") || p.endsWith(".mjs") || p.endsWith(".cjs"));
    entrypointPath = js ?? candidates[0] ?? null;
    if (!entrypointPath) {
      throw new ArchiveError("entrypoint_missing", "Code agents must ship a text entrypoint/ file.");
    }
  }

  return { manifest, textFiles, entrypointPath, archiveHash, entryCount: names.length };
}
