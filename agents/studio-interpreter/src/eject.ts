/**
 * Eject-to-code v1: render a Studio Agent IR graph (`ir/1`) as a readable
 * TypeScript `defineAgent` skeleton.
 *
 * Fidelity (M6 record): the generated source mirrors every node as a
 * recorded `ctx.step("ir/<nodeId>", ...)` step in declared node order and
 * preserves edges/conditions as comments. Control flow (branch routing,
 * loop bodies, parallel convergence) and the tool/code-hook wirings are
 * skeleton placeholders — behaviour parity is only claimed for straight
 * model/tool/sleep/approval/input/sub_agent/ui chains whose wirings the
 * publisher completes. See README.md "Eject limits".
 *
 * This module only generates a string; it never executes generated code.
 */
import { AgentIrSchema, type AgentIr } from "@agentstore/arp-spec";
import { InvalidArgumentError } from "@agentstore/agent";
import { mapModelTier, validateAgentIrGraph, type StudioIrNode } from "./interpreter.js";

function oneLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ");
}

function json(value: unknown): string {
  return JSON.stringify(value) ?? "undefined";
}

function prettyJson(value: unknown, indent: string): string {
  return (JSON.stringify(value, null, 2) ?? "undefined")
    .split("\n")
    .map((line, i) => (i === 0 ? line : indent + line))
    .join("\n");
}

function emitNode(node: StudioIrNode, edgesFrom: readonly string[]): string[] {
  const lines: string[] = [];
  const title = node.title !== undefined ? ` — ${oneLine(node.title)}` : "";
  lines.push(`    // node ${json(node.id)} (${node.kind})${title}`);
  if (edgesFrom.length > 0) lines.push(`    // edges: ${edgesFrom.join("; ")}`);
  const step = `ir/${node.id}`;
  switch (node.kind) {
    case "model": {
      lines.push(`    state = { ...state, ...(await ctx.step(${json(step)}, async () => {`);
      const prompt = node.prompt !== undefined ? json(node.prompt) : "JSON.stringify(state)";
      lines.push(
        `      const result = await ctx.model.generate({ tier: ${json(mapModelTier(node.model))}, prompt: ${prompt} });` ,
      );
      lines.push(`      return { ${json(node.id)}: result.text };`);
      lines.push("    })) };");
      break;
    }
    case "tool": {
      const digest = node.toolRef.content_digest !== undefined ? ` digest ${node.toolRef.content_digest}` : "";
      lines.push(`    // tool pin: ${node.toolRef.tool_id}@${node.toolRef.tool_version}${digest}`);
      lines.push(`    state = { ...state, ...(await ctx.step(${json(step)}, async () => {`);
      lines.push(`      // eject-v1 skeleton: declare a ToolRef for ${json(node.toolRef.tool_id)} and`);
      lines.push("      // call ctx.tools.call(ref, { ...state }) here (returned patch merges into state).");
      lines.push(`      throw new Error(${json(`eject-v1 skeleton: wire tool node ${node.id} manually`)});`);
      lines.push("    })) };");
      break;
    }
    case "branch": {
      lines.push(`    // condition (ir-cond v1 subset): ${oneLine(node.condition)}`);
      lines.push(`    state = { ...state, ...(await ctx.step(${json(step)}, async () => {`);
      lines.push("      // eject-v1 skeleton: implement the condition above and route on its boolean.");
      lines.push(`      return { ${json(node.id)}: false };`);
      lines.push("    })) };");
      break;
    }
    case "loop": {
      lines.push(
        `    // max_iterations: ${node.max_iterations}` +
          (node.condition !== undefined ? `; exit condition (ir-cond v1 subset): ${oneLine(node.condition)}` : ""),
      );
      lines.push(`    state = { ...state, ...(await ctx.step(${json(step)}, async () => {`);
      lines.push("      // eject-v1 skeleton: wrap the body nodes in a bounded for loop here.");
      lines.push(`      return { ${json(node.id)}: 0 };`);
      lines.push("    })) };");
      break;
    }
    case "parallel": {
      lines.push(`    // branches: ${node.branches.map((b) => json(b)).join(", ")}`);
      lines.push(`    state = { ...state, ...(await ctx.step(${json(step)}, async () => {`);
      lines.push("      // eject-v1 skeleton: run the branches with ctx.parallel(...) here.");
      lines.push(`      return { ${json(node.id)}: [] };`);
      lines.push("    })) };");
      break;
    }
    case "approval": {
      const actions = node.actions
        .map((kind) => {
          const label = kind === "approve" ? "Approve" : kind === "deny" ? "Deny" : "Edit";
          return `{ id: ${json(kind)}, label: ${json(label)}, kind: ${json(kind)} }`;
        })
        .join(", ");
      lines.push("    {");
      lines.push(`      const approval = await ctx.step(${json(step)}, async () => ctx.approval.request({`);
      lines.push(`        title: ${json(node.title ?? node.id)},`);
      lines.push(`        prompt: ${json(node.prompt)},`);
      lines.push(`        preview: ${json(node.prompt)},`);
      lines.push(`        actions: [${actions}],`);
      lines.push('        onDenied: "return",');
      lines.push("      }));");
      lines.push(`      state = { ...state, ${json(node.id)}: approval.decision };`);
      lines.push("    }");
      break;
    }
    case "input": {
      lines.push("    {");
      lines.push(`      const answers = await ctx.step(${json(step)}, async () => ctx.input.request({`);
      lines.push(`        title: ${json(node.title ?? node.id)},`);
      if (node.prompt !== undefined) lines.push(`        prompt: ${json(node.prompt)},`);
      lines.push(`        form: z.looseObject({}), // eject-v1: replace with a schema for ${oneLine(json(node.input_schema))}`);
      lines.push("      }));");
      lines.push("      state = { ...state, ...answers };");
      lines.push("    }");
      break;
    }
    case "sleep": {
      lines.push(
        `    state = { ...state, ...(await ctx.step(${json(step)}, async () => { await ctx.sleep(${node.delay_ms}); return { ${json(node.id)}: ${node.delay_ms} }; })) };`,
      );
      break;
    }
    case "sub_agent": {
      lines.push("    {");
      lines.push(`      const childOut = await ctx.step(${json(step)}, async () => {`);
      lines.push(`        const handle = await ctx.spawnChild({`);
      lines.push(`          agent_id: ${json(node.agentRef.agent_id)},`);
      lines.push(`          agent_version: ${json(node.agentRef.agent_version)},`);
      lines.push(`          content_digest: ${json(node.agentRef.content_digest)},`);
      lines.push("        }, { ...state });");
      lines.push("        return handle.await();");
      lines.push("      });");
      lines.push("      // eject-v1: record outputs shallow-merge; other outputs land under the node id.");
      lines.push(
        `      state = { ...state, ...(typeof childOut === "object" && childOut !== null && !Array.isArray(childOut) ? childOut : { ${json(node.id)}: childOut }) };`,
      );
      lines.push("    }");
      break;
    }
    case "ui": {
      const component = prettyJson(node.component, "      ");
      lines.push(
        `    state = { ...state, ...(await ctx.step(${json(step)}, async () => { await ctx.ui.render(${component}); return { ${json(node.id)}: ${json(node.component.type)} }; })) };`,
      );
      break;
    }
    case "code_hook": {
      const digest = node.sha256 !== undefined ? ` sha256 ${node.sha256}` : "";
      lines.push(`    // code hook ${json(node.hook_id)}${digest}`);
      lines.push(`    state = { ...state, ...(await ctx.step(${json(step)}, async () => {`);
      lines.push("      // eject-v1 skeleton: attach the pinned hook here, e.g.");
      lines.push(`      //   return await codeHooks[${json(node.hook_id)}](ctx, state);`);
      lines.push(`      throw new Error(${json(`eject-v1 skeleton: wire code_hook node ${node.id} manually`)});`);
      lines.push("    })) };");
      break;
    }
  }
  return lines;
}

/**
 * Generate readable TypeScript source for an IR graph (eject v1 skeleton).
 * Pure string generation: the input is validated (schema + structure) and
 * never executed. Throws InvalidArgumentError/UnsupportedError on invalid
 * or unsupported graphs.
 */
export function ejectToCode(graphInput: AgentIr): string {
  const parsed = AgentIrSchema.safeParse(graphInput);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`).join("; ");
    throw new InvalidArgumentError(`cannot eject invalid IR graph: ${issues}`, { subcode: "validation_failed" });
  }
  const graph = parsed.data;
  validateAgentIrGraph(graph);

  const edgeLines = graph.edges.map(
    (e) => ` *   ${oneLine(e.from)} -> ${oneLine(e.to)}${e.condition !== undefined ? ` (condition: ${oneLine(e.condition)})` : ""}`,
  );
  const lines: string[] = [
    "/**",
    ` * Generated by @agentstore/studio-interpreter (eject v1) from Studio IR graph ${json(oneLine(graph.id))} (${oneLine(graph.version)}).`,
    " * Eject v1 is a linearised skeleton in declared node order: every node is",
    ' * mirrored as a recorded ctx.step("ir/<nodeId>", ...) step, edges and',
    " * conditions are preserved as comments, and control-flow/tool/hook wiring",
    " * marked as skeleton must be completed by the publisher. Edits here make",
    " * this file the source of truth; node ids (the step names) are stable.",
    " *",
    " * Edges:",
    ...(edgeLines.length > 0 ? edgeLines : [" *   (none)"]),
    " */",
    'import { defineAgent } from "@agentstore/agent";',
    'import { z } from "zod";',
    "",
    "export const ejectedAgent = defineAgent({",
    '  name: "com.agentstore.studio-interpreter.ejected",',
    "  input: z.looseObject({}),",
    "  output: z.record(z.string(), z.unknown()),",
    "  async run(ctx) {",
    "    let state: Record<string, unknown> = { ...(ctx.input as Record<string, unknown>) };",
  ];
  for (const node of graph.nodes) {
    const edgesFrom = graph.edges
      .filter((e) => e.from === node.id)
      .map((e) => `${e.from} -> ${e.to}${e.condition !== undefined ? ` (condition: ${oneLine(e.condition)})` : ""}`);
    lines.push(...emitNode(node, edgesFrom));
  }
  lines.push("    return state;");
  lines.push("  },");
  lines.push("});");
  lines.push("");
  return lines.join("\n");
}
