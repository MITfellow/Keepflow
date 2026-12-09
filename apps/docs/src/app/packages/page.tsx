import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Agent packages",
  description:
    "Agent package format, validator rules, Ed25519 signing, lifecycle, and the admin CLI pipeline.",
};

export default function PackagesPage() {
  return (
    <>
      <h1>Agent packages</h1>
      <p>
        Agents enter AgentStore only through the operator pipeline
        (admin CLI/API) — there is no publisher upload UI. A package is
        a JSON manifest validated against the shared contract, scanned
        for unsafe content, optionally Ed25519-signed, and imported
        idempotently by content hash.
      </p>

      <h2>Manifest essentials</h2>
      <p>
        The manifest is the <code>AgentDetail</code> contract: identity
        (<code>slug</code>, <code>name</code>, <code>tagline</code>,{" "}
        <code>version</code> semver, <code>publisher</code>), taxonomy (
        <code>categories</code>, <code>languages</code>,{" "}
        <code>regions</code>), <code>pricing</code> (integer minor
        units), <code>permissions[]</code> (scope, resourcePattern,
        risk, plain-language justification, alwaysRequiresApproval),{" "}
        <code>dataHandling</code>, capability/autonomy fields,{" "}
        <code>evalSuites[]</code>, and <code>versions[]</code> with
        exactly one current entry matching <code>version</code>.
        Unknown fields are rejected.
      </p>

      <h2>Validator rules (rejection codes)</h2>
      <ul>
        <li><code>slug_invalid</code> — lowercase hyphenated slug, ≤64.</li>
        <li><code>version_not_semver</code> — <code>major.minor.patch</code>.</li>
        <li><code>url_not_https</code> / <code>url_with_credentials</code> — all URLs https, no embedded credentials.</li>
        <li><code>markup_detected</code> — publisher text is plain text: no tags, <code>javascript:</code>, or event handlers.</li>
        <li><code>pricing_amount_required</code> / <code>pricing_currency_required</code> / <code>pricing_free_with_amount</code> — paid models need integer amount + ISO currency; free means free.</li>
        <li><code>high_risk_without_approval</code> — high-risk permissions must always require approval.</li>
        <li><code>autonomy_contradiction</code> — autonomy ≥4 + autonomous mode cannot coexist with always-approve permissions.</li>
        <li><code>permission_scope_invalid</code>, <code>permission_justification_short</code>, <code>category_invalid</code>, <code>language_invalid</code>, <code>region_invalid</code>, <code>versions_inconsistent</code>, <code>package_too_large</code> (256 KiB canonical).</li>
      </ul>
      <p>
        A 31-fixture malicious corpus in the test suite proves every
        rule rejects (script tags, <code>data:</code> URLs, traversal
        slugs, credential URLs, price incoherence, autonomy
        contradictions…).
      </p>

      <h2>Signing</h2>
      <p>
        Ed25519 over the canonical JSON of the manifest (sorted keys,
        no whitespace); <code>contentHash</code> = SHA-256 of the same
        bytes. Trusted public keys come from the{" "}
        <code>SIGNING_KEYS_JSON</code> env (map keyId → PEM) — keys
        never travel inside packages.
      </p>

      <h2>Admin CLI</h2>
      <pre>
        <code>{`pnpm --filter @agentstore/api admin keygen
pnpm --filter @agentstore/api admin sign agent.json --key private.pem --key-id dev-1
pnpm --filter @agentstore/api admin verify agent.json --sig agent.json.sig.json
pnpm --filter @agentstore/api admin import agent.json --sig agent.json.sig.json
pnpm --filter @agentstore/api admin publish|submit|suspend|archive|reject|request-changes <slug> <version>
pnpm --filter @agentstore/api admin list`}</code>
      </pre>
      <ul>
        <li>Re-import of identical content is a <strong>no-op</strong> (<code>unchanged</code>); same version with different content is <code>version_conflict</code>.</li>
        <li>Unsigned imports require explicit <code>--allow-unsigned</code> and are audited as such.</li>
        <li>Every import/transition writes a hash-chained audit entry.</li>
      </ul>

      <h2>Lifecycle</h2>
      <pre>
        <code>{`draft → submitted → published ⇄ suspended → archived
submitted → changes_requested → submitted | draft
submitted → rejected (terminal)

Published versions are immutable: content edits and silent rebuilds
are rejected; fixes ship as new versions.`}</code>
      </pre>
    </>
  );
}
