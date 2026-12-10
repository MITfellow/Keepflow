/**
 * `agentstore agent init` scaffold templates (M6 CLI).
 * Kept as data (filename -> contents) so the build emits them verbatim.
 * The TS template imports zod, which user projects add themselves
 * (`pnpm add zod @agentstore/agent`); this CLI does not install anything.
 */

export type ScaffoldLang = "ts" | "py";

export interface ScaffoldOptions {
  lang: ScaffoldLang;
  /** Directory base name used in placeholder manifest/README text. */
  projectName: string;
}

const TS_AGENT = `import { defineAgent, serve } from "@agentstore/agent";
import { z } from "zod";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Hello-world authoring agent. The emulator serves the exported
// definition (see \`agentstore agent dev\`); running this file directly
// with tsx also serves it over stdio.
export const agent = defineAgent({
  name: "com.example.hello",
  version: "0.1.0",
  input: z.object({ name: z.string().optional() }),
  output: z.object({ greeting: z.string() }),
  async run(ctx) {
    const name = ctx.input.name ?? "world";
    return { greeting: \`Hello, \${name}!\` };
  },
});

export default agent;

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  await serve(agent, "stdio");
}
`;

const TS_MANIFEST = (name: string): string =>
  JSON.stringify(
    {
      manifestVersion: 1,
      name: `com.example.${name}`,
      version: "0.1.0",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string" } },
        additionalProperties: false,
      },
      outputSchema: {
        type: "object",
        properties: { greeting: { type: "string" } },
        required: ["greeting"],
        additionalProperties: false,
      },
      tools: [],
    },
    null,
    2,
  ) + "\n";

const TS_TEST_STUB = `// Stub: exercise this agent with the emulator smoke test.
//   agentstore agent test agent.ts --input '{"name":"world"}'
// Add real assertions here (or via @agentstore/test when it lands).
import { describe, expect, it } from "vitest";

import { agent } from "./agent.js";

describe("hello agent (stub)", () => {
  it("is defined with schemas", () => {
    expect(agent.name).toBe("com.example.hello");
    expect(typeof agent.run).toBe("function");
  });
});
`;

const TS_README = (name: string): string => `# ${name}

A minimal AgentStore authoring agent (scaffolded by \`agentstore agent init\`).

## Run locally

\`\`\`sh
pnpm install            # installs @agentstore/agent + zod for this project
agentstore agent dev agent.ts          # emulator + Dev Console (:5599)
agentstore agent run agent.ts --input '{"name":"world"}'
agentstore agent test agent.ts --input '{"name":"world"}'
agentstore agent eval suite.json       # after adding a suite (see agentstore agent eval --help)
\`\`\`

History lands in \`.agentstore/runs/<runId>.jsonl\`; inspect a run with
\`agentstore agent inspect <runId>\`.
`;

const TS_PACKAGE = (name: string): string =>
  JSON.stringify(
    {
      name,
      version: "0.1.0",
      private: true,
      type: "module",
      scripts: {
        dev: "agentstore agent dev agent.ts",
        test: "agentstore agent test agent.ts",
      },
      dependencies: {
        "@agentstore/agent": "*",
        zod: "^4.6.7",
      },
      devDependencies: {
        vitest: "^3.2.0",
      },
    },
    null,
    2,
  ) + "\n";

const PY_AGENT = `"""Hello-world authoring agent (Python scaffold).

Scaffolded by \`agentstore agent init --lang py\`. The exact serve() API
follows the installed agentstore_agent version — adjust the import/call
below to match it; this template intentionally does not guess beyond
the documented shape.
"""

try:
    from agentstore_agent import define_agent, serve
except ImportError:  # pragma: no cover - depends on the installed SDK
    define_agent = None
    serve = None


def main() -> None:
    if define_agent is None:
        raise SystemExit(
            "agentstore_agent is not installed; run: pip install agentstore-agent"
        )

    async def run(ctx):
        name = getattr(ctx.input, "name", None) or "world"
        return {"greeting": f"Hello, {name}!"}

    agent = define_agent(name="com.example.hello", version="0.1.0", run=run)
    serve(agent, "stdio")


if __name__ == "__main__":
    main()
`;

const PY_README = (name: string): string => `# ${name}

A minimal AgentStore authoring agent (Python, scaffolded by \`agentstore agent init --lang py\`).

## Run locally

\`\`\`sh
pip install agentstore-agent
agentstore agent dev agent.py     # emulator subprocess (python entry)
agentstore agent run agent.py --input '{"name":"world"}'
\`\`\`

The Python SDK API follows the installed \`agentstore_agent\` version;
adjust \`agent.py\` to match it. History lands in \`.agentstore/runs/\`.
`;

const PY_TEST_STUB = `"""Stub tests for the scaffolded agent. Replace with @agentstore/test
(agentstore_test) assertions once your installed version exposes them,
or exercise the agent via \`agentstore agent test\` (emulator smoke).
"""


def test_smoke():
    assert True  # placeholder: see agent.py docstring
`;

export function scaffoldFiles(opts: ScaffoldOptions): Record<string, string> {
  const name = opts.projectName.replace(/[^A-Za-z0-9._-]/g, "-") || "my-agent";
  if (opts.lang === "py") {
    return {
      "agent.py": PY_AGENT,
      "agentstore.manifest.json": TS_MANIFEST(name),
      "test_agent.py": PY_TEST_STUB,
      "README.md": PY_README(name),
    };
  }
  return {
    "agent.ts": TS_AGENT,
    "agentstore.manifest.json": TS_MANIFEST(name),
    "agent.test.ts": TS_TEST_STUB,
    "README.md": TS_README(name),
    "package.json": TS_PACKAGE(name),
  };
}
