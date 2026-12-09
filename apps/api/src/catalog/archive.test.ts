import { strToU8, zipSync } from "fflate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ArchiveError, parseAgentArchive } from "./archive.js";
import { buildManifest, AGENT_SEEDS, PUBLISHER_SEEDS } from "../db/seed.js";
import { closeDb, getDb } from "../db/client.js";
import { agents, agentFiles, agentVersions } from "../db/schema.js";
import { importArchive } from "./service.js";

/** ZIP package parsing (pure) + archive import (live DB). */

function manifest(slug = "harbor-calendar", runtimeKind: "declarative" | "code" = "declarative") {
  const seed = AGENT_SEEDS[0];
  if (!seed) throw new Error("seed missing");
  const pub = PUBLISHER_SEEDS.find((p) => p.slug === seed.publisherSlug);
  if (!pub) throw new Error("pub missing");
  const m = buildManifest(seed, "publisher-uuid-1", pub);
  m.slug = slug;
  m.id = slug;
  m.avatarSeed = slug;
  m.runtimeKind = runtimeKind;
  return m;
}

function zipOf(files: Record<string, string | Uint8Array>): Uint8Array {
  const obj: Record<string, Uint8Array> = {};
  for (const [k, v] of Object.entries(files)) {
    obj[k] = typeof v === "string" ? strToU8(v) : v;
  }
  return zipSync(obj);
}

describe("parseAgentArchive (pure)", () => {
  it("parses a valid declarative archive", () => {
    const m = manifest();
    const parsed = parseAgentArchive(
      zipOf({
        "agent.json": JSON.stringify(m),
        "docs/README.md": "# Hello\n",
      }),
    );
    expect(parsed.manifest.slug).toBe("harbor-calendar");
    expect(parsed.entrypointPath).toBeNull();
    expect(parsed.textFiles.get("docs/README.md")).toContain("Hello");
    expect(parsed.archiveHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects traversal, absolute, and reserved-name paths", () => {
    const m = manifest();
    for (const bad of ["../evil.txt", "/abs.txt", "a/../../b.txt", "COM1.txt", "a\\b.txt"]) {
      try {
        parseAgentArchive(zipOf({ "agent.json": JSON.stringify(m), [bad]: "x" }));
        expect.unreachable(bad);
      } catch (e) {
        expect(e, bad).toBeInstanceOf(ArchiveError);
        expect((e as ArchiveError).code).toBe("archive_path_invalid");
      }
    }
  });

  it("rejects case-insensitive collisions and zip bombs (ratio)", () => {
    const m = manifest();
    expect(() =>
      parseAgentArchive(zipOf({ "agent.json": JSON.stringify(m), "Entry.txt": "a", "entry.txt": "b" })),
    ).toThrow(/collision/);

    const bomb = zipOf({
      "agent.json": JSON.stringify(m),
      "big.txt": new Uint8Array(2 * 1024 * 1024),
    });
    try {
      parseAgentArchive(bomb);
      expect.unreachable();
    } catch (e) {
      expect((e as ArchiveError).code).toBe("archive_ratio_exceeded");
    }
  });

  it("rejects missing agent.json and code archives without entrypoint", () => {
    expect(() => parseAgentArchive(zipOf({ "readme.md": "hi" }))).toThrow(/agent\.json/);
    const code = manifest("code-agent-x", "code");
    expect(() =>
      parseAgentArchive(zipOf({ "agent.json": JSON.stringify(code), "docs/x.md": "hi" })),
    ).toThrow(/entrypoint/);
  });

  it("code archive resolves entrypoint/main.js", () => {
    const code = manifest("code-agent-y", "code");
    const parsed = parseAgentArchive(
      zipOf({
        "agent.json": JSON.stringify(code),
        "entrypoint/main.js": "console.log('hi')\n",
      }),
    );
    expect(parsed.entrypointPath).toBe("entrypoint/main.js");
  });
});

const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

describeDb("archive import (live DB)", () => {
  const stamp = Date.now();
  const slug = `code-agent-${stamp}`;

  beforeAll(async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const { runSeed } = await import("../db/seed.js");
    await runSeed(db);
  });

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      const rows = await db.select({ id: agents.id }).from(agents).where(eq(agents.slug, slug));
      const agent = rows[0];
      if (agent) {
        const vs = await db.select({ id: agentVersions.id }).from(agentVersions).where(eq(agentVersions.agentId, agent.id));
        for (const v of vs) {
          await db.delete(agentFiles).where(eq(agentFiles.agentVersionId, v.id));
        }
        await db.delete(agentVersions).where(eq(agentVersions.agentId, agent.id));
        await db.delete(agents).where(eq(agents.id, agent.id));
      }
    }
    await closeDb();
  });

  it("imports a code archive and stores its files", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const code = manifest(slug, "code");
    const bytes = zipOf({
      "agent.json": JSON.stringify(code),
      "entrypoint/main.js": "console.log('hello from code')\n",
      "docs/README.md": "# Code agent\n",
    });
    const result = await importArchive(db, bytes, { actor: "archive-test" });
    expect(result.status).toBe("imported");
    expect(result.entrypointPath).toBe("entrypoint/main.js");
    expect(result.filesStored).toBeGreaterThanOrEqual(2);
    expect(result.archiveHash).toMatch(/^[0-9a-f]{64}$/);

    const agentRows = await db.select({ id: agents.id }).from(agents).where(eq(agents.slug, slug));
    const vs = await db
      .select({ id: agentVersions.id })
      .from(agentVersions)
      .where(eq(agentVersions.agentId, agentRows[0]?.id ?? ""));
    const files = vs[0]
      ? await db.select().from(agentFiles).where(eq(agentFiles.agentVersionId, vs[0].id))
      : [];
    expect(files.some((f) => f.path === "entrypoint/main.js")).toBe(true);

    // Re-import is a no-op (content-hash dedupe).
    const again = await importArchive(db, bytes, { actor: "archive-test" });
    expect(again.status).toBe("unchanged");
  });
});
