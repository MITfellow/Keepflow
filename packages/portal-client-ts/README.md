# @agentstore/sdk — portal client (TS)

Typed `/dev/v1` portal client (ADR-0012: this is the *portal client*, not
the agent-authoring SDK `@agentstore/agent`). Zero runtime dependencies;
uses the global `fetch` (Node ≥18 / browsers), injectable for tests.

```ts
import { AgentStoreDevClient } from "@agentstore/sdk";

const client = new AgentStoreDevClient({
  baseUrl: process.env.AGENTSTORE_API_URL ?? "http://127.0.0.1:8080",
  token: process.env.AGENTSTORE_TOKEN, // sent as Bearer; never put in error messages
});

const { items } = await client.listReleases(orgId);
await client.uploadAndComplete(orgId, zipBytes, envelope); // session → parts → complete
const preview = await client.createPreviewToken(orgId, slug, { version: "1.0.0" });
```

Methods: `listReleases`, `submitReleaseManifest`, `createUploadSession`,
`putPart`, `completeUpload`, `uploadAndComplete`, `createPreviewToken`,
`listEvalSuites`, `runEvalSuite`. Errors are `PortalClientError`
(`status` + server `code`); mutations send `Idempotency-Key`.
Signing (Ed25519 envelope creation) stays with the caller — see the CLI
`agentstore submit --sign-key` verb (`packages/cli/src/portal.ts`).
OIDC token exchange is a separate backend slice.

Scripts: `typecheck` (`tsc --noEmit`), `test` (`vitest run`).
