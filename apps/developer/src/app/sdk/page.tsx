import { SdkNav } from "./SdkNav";

/**
 * SDK Hub landing (SDK M7). Quickstart examples are EX-01 / EX-02 from
 * docs/sdk/05-api-design.md §1 (verbatim, as specified there: Rung 1 in
 * ten lines). Install commands are shown honestly: both packages are
 * `private: true` in this workspace and unpublished; per ADR-0012 §6 the
 * npm/PyPI names are reserved by doc until name availability is verified
 * before any publish.
 */

const TS_EXAMPLE = [
  'import { defineAgent } from "@agentstore/agent";',
  'import { z } from "zod";',
  "const Input = z.object({ text: z.string().min(1) });",
  "const Output = z.object({ summary: z.string(), bullets: z.array(z.string()) });",
  "export default defineAgent({",
  '  id: "com.example.summarizer", version: "1.0.0",',
  '  input: Input, output: Output, tiers: ["fast"],',
  "  async run(ctx) {",
  '    return ctx.model.object({ tier: "fast", schema: Output, prompt: `Summarize:\\n${ctx.input.text}` });',
  "  }});",
].join("\n");

const PYTHON_EXAMPLE = [
  "from agentstore_agent import define_agent",
  "from pydantic import BaseModel",
  "class Input(BaseModel): text: str",
  "class Output(BaseModel): summary: str; bullets: list[str]",
  '@define_agent(id="com.example.summarizer", version="1.0.0", input=Input, output=Output, tiers=["fast"])',
  "async def summarizer(ctx) -> Output:",
  "    return await ctx.model.object(",
  '        tier="fast", schema=Output,',
  '        prompt=f"Summarize:\\n{ctx.input.text}",',
  "    )",
].join("\n");

export default function SdkPage() {
  return (
    <>
      <SdkNav current="/sdk" />
      <h1>SDK Hub</h1>
      <p className="sdk-lede">
        Build a durable AgentStore agent in TypeScript or Python, run it in
        the local emulator, and publish it through the Developer Portal API.
        Agents run only inside the sandbox; the SDK never grants authority —
        every effect is checked server-side.
      </p>

      <div className="notice" role="note">
        <p>
          <strong>Pre-release — not yet published.</strong> The packages below
          are private in this workspace (<code>private: true</code>) and are
          not on npm or PyPI yet. Per ADR-0012 §6, the names{" "}
          <code>@agentstore/agent</code> and <code>agentstore-agent</code> are
          reserved by doc; name availability must be verified before any
          publish, so do not rely on these install commands until a release
          is announced here.
        </p>
      </div>

      <section className="panel" aria-labelledby="sdk-install-title">
        <h2 id="sdk-install-title">Install (once published)</h2>
        <p>TypeScript:</p>
        <pre className="sdk-code">
          <code>pnpm add @agentstore/agent</code>
        </pre>
        <p>Python:</p>
        <pre className="sdk-code">
          <code>pip install agentstore-agent</code>
        </pre>
        <p className="field-note">
          Until then, work from the workspace packages (
          <code>packages/sdk-ts</code> and <code>packages/sdk-py</code>) in
          this repository.
        </p>
        <p className="sdk-actions">
          <a className="button button-primary" href="/sdk/api">
            Open the API Explorer
          </a>
          <a className="button button-secondary-local" href="/sdk/upgrade">
            Check upgrading notes
          </a>
        </p>
      </section>

      <section className="panel" aria-labelledby="sdk-quickstart-ts-title">
        <h2 id="sdk-quickstart-ts-title">Quickstart — TypeScript</h2>
        <p>
          Example EX-01 from <code>docs/sdk/05-api-design.md</code> (Rung 1,
          ten lines). The <code>fast</code> tier name is the SDK-edge alias;
          it is emitted canonically as <code>fast-small</code> (see the{" "}
          <a href="/sdk/upgrade">Upgrade Assistant</a>).
        </p>
        <pre className="sdk-code">
          <code>{TS_EXAMPLE}</code>
        </pre>
      </section>

      <section className="panel" aria-labelledby="sdk-quickstart-py-title">
        <h2 id="sdk-quickstart-py-title">Quickstart — Python</h2>
        <p>
          Example EX-02 from <code>docs/sdk/05-api-design.md</code>: the same
          agent, the same manifest, the Python spelling (
          <code>@define_agent</code>, import <code>agentstore_agent</code>).
        </p>
        <pre className="sdk-code">
          <code>{PYTHON_EXAMPLE}</code>
        </pre>
      </section>

      <section
        className="panel"
        id="dev-console"
        aria-labelledby="sdk-dev-console-title"
      >
        <h2 id="sdk-dev-console-title">Dev Console — local emulator</h2>
        <p>
          Run your agent locally with the emulator and Dev Console before
          publishing. Local runs stay on your machine, use labelled fakes for
          models and tools, and never touch production effects:
        </p>
        <pre className="sdk-code">
          <code>agentstore agent dev</code>
        </pre>
        <p className="field-note">
          Pass your agent entry file as the argument (for example{" "}
          <code>agentstore agent dev agent.ts</code>). The emulator binds to
          loopback only and serves the Dev Console for inspecting the run.
        </p>
        <p className="sdk-actions">
          <a className="button button-secondary-local" href="/sdk/runs">
            About run inspection
          </a>
        </p>
      </section>
    </>
  );
}
