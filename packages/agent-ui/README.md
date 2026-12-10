# @agentstore/agent-ui

S-UI (agent interface) component catalogue renderer for SDK M4.
Source-first ESM, mirroring `@agentstore/ui`: consumers transpile it
(Next.js `transpilePackages: ["@agentstore/agent-ui", "@agentstore/ui", "@agentstore/arp-spec"]`).

## Security posture

Agent payloads are untrusted (docs/sdk/06-security-model.md §13, T-24):

- **Closed catalogue.** Only the 17 component types in
  `packages/arp-spec/schemas/agent-ui.schema.json` render. Payloads are
  validated by `validateAgentUi` (a zod mirror of the schema in
  `src/validate.ts`; canonical types are imported type-only from
  `@agentstore/arp-spec`) **before** anything renders. An invalid
  payload renders a single aria-labelled note — never partial output.
- **No raw HTML, ever.** Markdown is a strict allowlist renderer
  (headings, paragraphs, lists, code, blockquotes, emphasis, and
  credential-free `https:` links only) producing React text nodes.
  `http:`/`javascript:`/`data:`/credentialed links and images render
  as plain text. Lint bans `dangerouslySetInnerHTML`.
- **Host-held authority.** Approval surfaces are host-rendered
  (`ApprovalCard` fed host props) for real decisions; agent-authored
  `ApprovalCard` components route through the same host callback and
  cannot mint approvals. Artifact content is resolved host-side via
  `resolveArtifact` — the renderer never fetches agent URLs; images
  render only from host-supplied base64 `data:` URLs, text previews are
  escaped `<pre>`, PDFs are links (no iframes/embeds).
- **Bounded render.** Tables (100 rows), charts (50 points), markdown
  (20k chars), code/diffs and lists are capped at render time with
  truncation notes. Validation itself stays schema-faithful.

One deliberate tightening vs the generated zod schemas: citation
`url` must be credential-free `https:` (the JSON schema description
says “plain https link”; generated `z.url()` would accept other
schemes). Revisit with the coordinator if the schema is amended.

## Usage

```tsx
import "@agentstore/ui/tokens.css"; // or the host token layer with the same var names
import "@agentstore/ui/ui.css";
import "@agentstore/agent-ui/agent-ui.css";
import { AgentUiRenderer } from "@agentstore/agent-ui";

<AgentUiRenderer
  components={payload /* UiPayload or Component[]; validated internally */}
  onAction={(actionId, componentId) => client.sendAction(actionId)}
  onApproval={(approvalId, decision) => approvals.decide(approvalId, decision)}
  onSubmit={(formId, values) => client.sendInput(formId, values)}
  resolveArtifact={(artifactId) => artifacts.get(artifactId)}
/>
```

Individual components (`Markdown`, `CodeBlock`, `CodeDiff`, `Callout`,
`CitationList`, `MetricCard`, `DataTable`, `Chart`, `KeyValueList`,
`StatusBadge`, `StepTimeline`, `ProgressBar`, `ArtifactPreview`,
`CostSummary`, `ActionRow`, `ApprovalCard`, `InlineForm`) are exported
for host-composed surfaces (e.g. the Run Console’s host-rendered
approval card, step tree and budget meter).

Incremental `ui.render` ops (replace/append/update) can be folded with
the pure helpers `applyRenderOp` / `applyRenderOps`.

Notes on schema vs component APIs:

- `CodeDiff` wire prop is a unified `diff` string; the component also
  accepts `before`/`after` and computes a simple LCS line diff.
- `Chart` wire `chart_type` is pinned to `bar|line|pie` by the schema
  (`area` is rejected by `validateAgentUi`); the direct component
  accepts `area` for host use. Data shapes: `{labels, values}`,
  `{points:[{label,value}]}`, `{series:[{values}]}`, `{values}`,
  or a `{label: number}` record.
- `ArtifactPreview` wire props are references only; content comes from
  the host `ArtifactResolution` (`dataUrl`/`text`/`href`/`downloadHref`).

## Commands

```bash
pnpm --filter @agentstore/agent-ui typecheck
pnpm --filter @agentstore/agent-ui lint
pnpm --filter @agentstore/agent-ui test
pnpm --filter @agentstore/agent-ui storybook   # port 6007
```
