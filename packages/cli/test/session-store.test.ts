/**
 * JSONL SessionStore tests (ADR-0019): tmp homes, hand-set meta-update
 * timestamps where ordering must be deterministic.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  SESSION_BODY_MAX_CHARS,
  SessionStoreError,
  appendMessage,
  archiveSession,
  createJsonlSessionStore,
  createSession,
  getSession,
  listSessions,
  renameSession,
  resolveSessionId,
  resumeLatest,
  sessionsDir,
} from "../src/session-store.js";

const tmpDirs: string[] = [];
function makeHome(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "session-home-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
});

const PROJ_A = "C:\\proj-a";
const PROJ_B = "C:\\proj-b";

async function bumpUpdatedAt(home: string, id: string, ts: string): Promise<void> {
  await appendFile(path.join(sessionsDir(home), `${id}.jsonl`), `${JSON.stringify({ kind: "meta-update", ts })}\n`, "utf8");
}

function writeRawSession(
  home: string,
  id: string,
  meta: Partial<{ title: string; projectPath: string; status: string; createdAt: string; updatedAt: string }>,
): void {
  mkdirSync(sessionsDir(home), { recursive: true });
  const line = {
    kind: "meta",
    id,
    title: meta.title ?? "",
    agentEntry: "entry.ts",
    projectPath: meta.projectPath ?? PROJ_A,
    mode: "ask",
    status: meta.status ?? "active",
    createdAt: meta.createdAt ?? "2026-01-01T00:00:00.000Z",
    updatedAt: meta.updatedAt ?? "2026-01-01T00:00:00.000Z",
  };
  writeFileSync(path.join(sessionsDir(home), `${id}.jsonl`), `${JSON.stringify(line)}\n`, "utf8");
}

describe("createSession", () => {
  it("writes meta defaults and a kind:meta first line", async () => {
    const home = makeHome();
    const meta = await createSession(home, { agentEntry: "entry.ts", projectPath: PROJ_A, mode: "ask" });
    expect(meta.title).toBe("");
    expect(meta.status).toBe("active");
    expect(meta.agentEntry).toBe("entry.ts");
    expect(meta.projectPath).toBe(PROJ_A);
    expect(meta.mode).toBe("ask");
    expect(meta.createdAt).toBe(meta.updatedAt);
    expect(meta.id).toMatch(/^[0-9a-f-]{36}$/);
    const raw = readFileSync(path.join(sessionsDir(home), `${meta.id}.jsonl`), "utf8");
    const first = JSON.parse(raw.split("\n")[0] as string) as Record<string, unknown>;
    expect(first["kind"]).toBe("meta");
    expect(first["id"]).toBe(meta.id);
    if (process.platform !== "win32") {
      expect(statSync(path.join(sessionsDir(home), `${meta.id}.jsonl`)).mode & 0o777).toBe(0o600);
    }
  });

  it("keeps an explicit title", async () => {
    const home = makeHome();
    const meta = await createSession(home, { title: "mine", agentEntry: "e", projectPath: PROJ_A, mode: "plan" });
    expect(meta.title).toBe("mine");
  });
});

describe("appendMessage + getSession", () => {
  it("auto-titles from the first user message (60 chars) and never overwrites", async () => {
    const home = makeHome();
    const meta = await createSession(home, { agentEntry: "e", projectPath: PROJ_A, mode: "ask" });
    const body = "x".repeat(100);
    await appendMessage(home, meta.id, { role: "user", body });
    let loaded = await getSession(home, meta.id);
    expect(loaded?.meta.title).toBe(body.slice(0, 60));
    expect(loaded?.meta.title).toHaveLength(60);
    await appendMessage(home, meta.id, { role: "user", body: "a different second task" });
    loaded = await getSession(home, meta.id);
    expect(loaded?.meta.title).toBe(body.slice(0, 60));
    // updatedAt bump recorded as a meta-update line in the file fold
    const raw = readFileSync(path.join(sessionsDir(home), `${meta.id}.jsonl`), "utf8");
    expect(raw).toContain('"kind":"meta-update"');
    expect((loaded?.meta.updatedAt ?? "") >= meta.createdAt).toBe(true);
  });

  it("appends an assistant message with runId and preserves order/roles", async () => {
    const home = makeHome();
    const meta = await createSession(home, { agentEntry: "e", projectPath: PROJ_A, mode: "ask" });
    await appendMessage(home, meta.id, { role: "user", body: "hello task" });
    const reply = await appendMessage(home, meta.id, {
      role: "assistant",
      body: "Hello world",
      runId: "run-123",
    });
    expect(reply.runId).toBe("run-123");
    const loaded = await getSession(home, meta.id);
    expect(loaded?.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(loaded?.messages[0]?.body).toBe("hello task");
    expect(loaded?.messages[1]?.body).toBe("Hello world");
    expect(loaded?.messages[1]?.runId).toBe("run-123");
    expect(loaded?.messages[1]?.ts).toBeTruthy();
  });

  it("throws a typed error above the body cap; exactly at cap is accepted", async () => {
    const home = makeHome();
    const meta = await createSession(home, { agentEntry: "e", projectPath: PROJ_A, mode: "ask" });
    await expect(
      appendMessage(home, meta.id, { role: "user", body: "y".repeat(SESSION_BODY_MAX_CHARS + 1) }),
    ).rejects.toBeInstanceOf(SessionStoreError);
    await expect(
      appendMessage(home, meta.id, { role: "user", body: "y".repeat(SESSION_BODY_MAX_CHARS + 1) }),
    ).rejects.toMatchObject({ code: "session_body_too_large" });
    const ok = await appendMessage(home, meta.id, { role: "user", body: "y".repeat(SESSION_BODY_MAX_CHARS) });
    expect(ok.body).toHaveLength(SESSION_BODY_MAX_CHARS);
  });

  it("appending to a missing session throws session_not_found", async () => {
    const home = makeHome();
    await expect(appendMessage(home, "no-such-id", { role: "user", body: "hi" })).rejects.toMatchObject({
      code: "session_not_found",
    });
  });

  it("getSession returns null for a missing id", async () => {
    const home = makeHome();
    expect(await getSession(home, "no-such-id")).toBeNull();
  });
});

describe("listSessions / resumeLatest", () => {
  it("sorts by updatedAt DESC and filters by projectPath", async () => {
    const home = makeHome();
    const a = await createSession(home, { agentEntry: "e", projectPath: PROJ_A, mode: "ask" });
    const b = await createSession(home, { agentEntry: "e", projectPath: PROJ_A, mode: "ask" });
    const c = await createSession(home, { agentEntry: "e", projectPath: PROJ_B, mode: "ask" });
    await bumpUpdatedAt(home, a.id, "2026-01-03T00:00:00.000Z");
    await bumpUpdatedAt(home, b.id, "2026-01-02T00:00:00.000Z");
    await bumpUpdatedAt(home, c.id, "2026-01-04T00:00:00.000Z");
    const all = await listSessions(home);
    expect(all.map((m) => m.id)).toEqual([c.id, a.id, b.id]);
    const onlyA = await listSessions(home, { projectPath: PROJ_A });
    expect(onlyA.map((m) => m.id)).toEqual([a.id, b.id]);
    const limited = await listSessions(home, { limit: 2 });
    expect(limited.map((m) => m.id)).toEqual([c.id, a.id]);
  });

  it("empty home (no sessions dir) lists as []", async () => {
    const home = makeHome();
    expect(await listSessions(home)).toEqual([]);
    expect(await resumeLatest(home, PROJ_A)).toBeNull();
  });

  it("resumeLatest returns the newest active session for the project only", async () => {
    const home = makeHome();
    const older = await createSession(home, { agentEntry: "e", projectPath: PROJ_A, mode: "ask" });
    const newerB = await createSession(home, { agentEntry: "e", projectPath: PROJ_B, mode: "ask" });
    const newestArchived = await createSession(home, { agentEntry: "e", projectPath: PROJ_A, mode: "ask" });
    await bumpUpdatedAt(home, older.id, "2026-01-02T00:00:00.000Z");
    await bumpUpdatedAt(home, newerB.id, "2026-01-05T00:00:00.000Z");
    await bumpUpdatedAt(home, newestArchived.id, "2026-01-06T00:00:00.000Z");
    await archiveSession(home, newestArchived.id);
    await bumpUpdatedAt(home, newestArchived.id, "2026-01-06T00:00:00.000Z");
    const resumed = await resumeLatest(home, PROJ_A);
    expect(resumed?.id).toBe(older.id); // archived newest skipped, other project ignored
    expect(await resumeLatest(home, "C:\\nowhere")).toBeNull();
  });

  it("skips corrupt and non-jsonl files without crashing", async () => {
    const home = makeHome();
    const good = await createSession(home, { agentEntry: "e", projectPath: PROJ_A, mode: "ask" });
    mkdirSync(sessionsDir(home), { recursive: true });
    writeFileSync(path.join(sessionsDir(home), "corrupt.jsonl"), "not json at all\n{\"kind\":\"nope\"}\n", "utf8");
    writeFileSync(path.join(sessionsDir(home), "notes.txt"), "ignore me\n", "utf8");
    const list = await listSessions(home);
    expect(list.map((m) => m.id)).toEqual([good.id]);
    expect(await getSession(home, "corrupt")).toBeNull();
  });
});

describe("rename / archive folds", () => {
  it("rename and archive apply in order and keep messages", async () => {
    const home = makeHome();
    const meta = await createSession(home, { agentEntry: "e", projectPath: PROJ_A, mode: "ask" });
    await appendMessage(home, meta.id, { role: "user", body: "first task" });
    const renamed = await renameSession(home, meta.id, "my title");
    expect(renamed.title).toBe("my title");
    const archived = await archiveSession(home, meta.id);
    expect(archived.status).toBe("archived");
    const loaded = await getSession(home, meta.id);
    expect(loaded?.meta.title).toBe("my title");
    expect(loaded?.meta.status).toBe("archived");
    expect(loaded?.messages).toHaveLength(1);
    await expect(renameSession(home, "no-such-id", "x")).rejects.toMatchObject({
      code: "session_not_found",
    });
  });
});

describe("resolveSessionId", () => {
  it("unique prefix resolves; exact id wins; ambiguous and missing are null", async () => {
    const home = makeHome();
    const id1 = "aaaa1111-0000-4000-8000-000000000001";
    const id2 = "aaaa2222-0000-4000-8000-000000000002";
    writeRawSession(home, id1, {});
    writeRawSession(home, id2, {});
    expect(await resolveSessionId(home, "aaaa1")).toBe(id1);
    expect(await resolveSessionId(home, "aaaa")).toBeNull(); // ambiguous
    expect(await resolveSessionId(home, id1)).toBe(id1); // exact wins over prefix rivals
    expect(await resolveSessionId(home, "zzzz")).toBeNull();
    expect(await resolveSessionId(home, "")).toBeNull();
  });
});

describe("SessionStore interface (bound store)", () => {
  it("createJsonlSessionStore exposes the same operations bound to home", async () => {
    const home = makeHome();
    const store = createJsonlSessionStore(home);
    const meta = await store.create({ agentEntry: "e", projectPath: PROJ_A, mode: "ask" });
    await store.appendMessage(meta.id, { role: "user", body: "via interface" });
    expect((await store.get(meta.id))?.messages).toHaveLength(1);
    expect(await store.resumeLatest(PROJ_A)).toMatchObject({ id: meta.id });
    expect(await store.resolveId(meta.id.slice(0, 8))).toBe(meta.id);
    expect((await store.list()).map((m) => m.id)).toEqual([meta.id]);
  });
});
