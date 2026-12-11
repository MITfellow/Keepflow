/**
 * Subprocess fixture entry for the File Journal tests.
 * Mirrors hello-entry.ts (SDK imported by relative path so it resolves
 * in a bare checkout). The run is deliberately boring and observable:
 *   - writes changed.txt   (content: input text, or "changed")
 *   - appends "<text>\n" to existing.txt (creating it when absent)
 *   - deletes remove-me.txt (when present)
 * All paths are relative to the agent's working directory. The emulator
 * spawns subprocesses with cwd = the entry's directory (emulator.ts
 * startSubprocess), NOT the harness session cwd, so tests that need the
 * writes to land in a tmp project point AGENTSTORE_WRITE_DIR at it;
 * without the override the fixture is purely cwd-relative.
 */
import { appendFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { defineAgent, type SchemaLike } from "../../../sdk-ts/src/index.js";

function objectSchema<T>(guard: (data: unknown) => data is T): SchemaLike<T> {
  return {
    safeParse(data: unknown) {
      return guard(data)
        ? { success: true as const, data }
        : { success: false as const, error: { issues: [{ path: [] as PropertyKey[], message: "invalid" }] } };
    },
  };
}

const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const strOrUndef = (v: unknown): boolean => v === undefined || typeof v === "string";

interface WriteInput {
  name?: string;
  text?: string;
  task?: string;
  prompt?: string;
}

export default defineAgent({
  name: "com.example.write-subprocess",
  version: "0.1.0",
  input: objectSchema<WriteInput>(
    (d): d is WriteInput =>
      isRec(d) &&
      strOrUndef(d["name"]) &&
      strOrUndef(d["text"]) &&
      strOrUndef(d["task"]) &&
      strOrUndef(d["prompt"]),
  ),
  output: objectSchema<{ ok: boolean; text: string; dir: string }>(
    (d): d is { ok: boolean; text: string; dir: string } =>
      isRec(d) &&
      typeof d["ok"] === "boolean" &&
      typeof d["text"] === "string" &&
      typeof d["dir"] === "string",
  ),
  async run(ctx) {
    const text = ctx.input.text ?? ctx.input.task ?? ctx.input.prompt ?? ctx.input.name ?? "changed";
    const dir = process.env["AGENTSTORE_WRITE_DIR"] ?? process.cwd();
    await ctx.step("write-files", () => {
      writeFileSync(path.join(dir, "changed.txt"), text, "utf8");
      appendFileSync(path.join(dir, "existing.txt"), `${text}\n`, "utf8");
      try {
        unlinkSync(path.join(dir, "remove-me.txt"));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      return true;
    });
    return { ok: true, text, dir };
  },
});
