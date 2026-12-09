import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { generateGo } from "../src/go.js";
import { generatePython } from "../src/py.js";

// SDK M1 (Python/Go codegen): generators are exercised into temp dirs
// (never the committed trees), determinism is byte-compared, and the
// committed generated copies under packages/arp-spec/src/generated-{py,go}
// are drift-checked against a fresh regeneration (D-1).
//
// NOTE: Go output is NOT compile-checked here — there is no Go
// toolchain on this machine (verified absent). The brace/paren
// balance test below is a sanity check only, never a vet claim.

const testDir = path.dirname(fileURLToPath(import.meta.url));
// packages/codegen/test -> repo root is three levels up.
const repoRoot = path.resolve(testDir, "..", "..", "..");
const committedPyDir = path.join(repoRoot, "packages", "arp-spec", "src", "generated-py");
const committedGoDir = path.join(repoRoot, "packages", "arp-spec", "src", "generated-go");

const SCHEMA_BASES = ["agent-ir", "agent-ui", "common", "manifest-v2", "messages"];

// ErrorBody.code is the closed 22-code list (21 canonical + protocol_error).
const ERROR_BODY_CODES = [
  "invalid_argument",
  "permission_denied",
  "approval_denied",
  "approval_expired",
  "budget_exceeded",
  "quota_exceeded",
  "rate_limited",
  "tool_failed",
  "model_failed",
  "content_blocked",
  "taint_violation",
  "not_found",
  "conflict",
  "precondition_failed",
  "deadline_exceeded",
  "cancelled",
  "unavailable",
  "nondeterminism_detected",
  "history_limit_exceeded",
  "unsupported",
  "internal",
  "protocol_error",
];

function normalize(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function readText(dir: string, name: string): string {
  return readFileSync(path.join(dir, name), "utf8");
}

function sortedDirNames(dir: string): string[] {
  // Ignore __pycache__ (created whenever Python imports generated modules).
  return readdirSync(dir)
    .filter((name) => name !== "__pycache__")
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function countChar(text: string, ch: string): number {
  let count = 0;
  for (const c of text) {
    if (c === ch) count += 1;
  }
  return count;
}

let tempRoot = "";
let pyDir1 = "";
let pyDir2 = "";
let goDir1 = "";
let goDir2 = "";

beforeAll(async () => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "agentstore-codegen-py-go-"));
  pyDir1 = path.join(tempRoot, "py1");
  pyDir2 = path.join(tempRoot, "py2");
  goDir1 = path.join(tempRoot, "go1");
  goDir2 = path.join(tempRoot, "go2");
  await generatePython(pyDir1);
  await generatePython(pyDir2);
  await generateGo(goDir1);
  await generateGo(goDir2);
}, 180_000);

afterAll(() => {
  if (tempRoot.length > 0) {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

describe("python codegen (packages/arp-spec/src/generated-py)", () => {
  it("emits one module per schema file", () => {
    expect(sortedDirNames(pyDir1)).toEqual(SCHEMA_BASES.map((b) => `${b}.py`));
  });

  it("emits a frozen dataclass for Meta with a validate_Meta function", () => {
    const common = readText(pyDir1, "common.py");
    expect(common).toContain("@dataclass(frozen=True, kw_only=True)\nclass Meta:");
    expect(common).toContain("class ErrorBody:");
    expect(common).toContain("def validate_Meta(value: object) -> list[str]:");
    expect(common).toContain("def validate_ErrorBody(value: object) -> list[str]:");
    // Required vs optional fields (kw_only dataclass, optional = None).
    expect(common).toContain("    seq: int\n");
    expect(common).toContain("    idempotency_key: Union[str, None] = None");
  });

  it("emits every ErrorBody code including nondeterminism_detected and protocol_error", () => {
    const common = readText(pyDir1, "common.py");
    for (const code of ERROR_BODY_CODES) {
      expect(common).toContain(`"${code}"`);
    }
    expect(common).toContain("nondeterminism_detected");
    expect(common).toContain("protocol_error");
  });

  it("is stdlib-only (no pydantic import)", () => {
    for (const base of SCHEMA_BASES) {
      const text = readText(pyDir1, `${base}.py`);
      expect(text).not.toContain("import pydantic");
      expect(text).not.toContain("from pydantic");
    }
  });

  it("is deterministic: two generations are byte-identical", () => {
    for (const base of SCHEMA_BASES) {
      const name = `${base}.py`;
      expect(normalize(readText(pyDir1, name))).toBe(normalize(readText(pyDir2, name)));
    }
  });

  it("matches the committed generated-py copies (no drift)", () => {
    expect(sortedDirNames(committedPyDir)).toEqual(SCHEMA_BASES.map((b) => `${b}.py`));
    for (const base of SCHEMA_BASES) {
      const name = `${base}.py`;
      expect(normalize(readText(pyDir1, name))).toBe(normalize(readText(committedPyDir, name)));
    }
  });
});

describe("go codegen (packages/arp-spec/src/generated-go)", () => {
  const EXPECTED_GO_FILES = [...SCHEMA_BASES.map((b) => `${b}.go`), "go.mod"].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );

  it("emits one .go file per schema plus go.mod", () => {
    expect(sortedDirNames(goDir1)).toEqual(EXPECTED_GO_FILES);
    const goMod = readText(goDir1, "go.mod");
    expect(goMod).toContain("module github.com/agentstore/sdk-go/arp-spec");
    expect(goMod).toContain("go 1.22");
  });

  it("emits type Meta struct, ValidateMeta and ErrorBody enum consts", () => {
    const common = readText(goDir1, "common.go");
    expect(common).toContain("package arpspec");
    expect(common).toContain("type Meta struct {");
    expect(common).toContain("type ErrorBody struct {");
    expect(common).toContain("func ValidateMeta(v any) error");
    expect(common).toContain("func ValidateErrorBody(v any) error");
    expect(common).toContain("type Capability string");
    expect(common).toContain("CapabilityDurableReplay Capability = ");
    expect(common).toContain("ErrorBodyCodeNondeterminismDetected");
    expect(common).toContain("ErrorBodyCodeProtocolError");
    // Recursive typed errors must not be an illegal value-recursive struct.
    expect(common).toContain("Cause *ErrorBody");
  });

  it("has balanced braces and parens in every file (sanity only; no Go toolchain to compile)", () => {
    for (const base of SCHEMA_BASES) {
      const text = readText(goDir1, `${base}.go`);
      expect(countChar(text, "{")).toBe(countChar(text, "}"));
      expect(countChar(text, "(")).toBe(countChar(text, ")"));
      expect(countChar(text, "[")).toBe(countChar(text, "]"));
    }
  });

  it("is deterministic: two generations are byte-identical", () => {
    for (const name of EXPECTED_GO_FILES) {
      expect(normalize(readText(goDir1, name))).toBe(normalize(readText(goDir2, name)));
    }
  });

  it("matches the committed generated-go copies (no drift)", () => {
    expect(sortedDirNames(committedGoDir)).toEqual(EXPECTED_GO_FILES);
    for (const name of EXPECTED_GO_FILES) {
      expect(normalize(readText(goDir1, name))).toBe(normalize(readText(committedGoDir, name)));
    }
  });
});
