import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Catalog",
  description:
    "Public catalog API: browse published agents with filters, sorting, cursor pagination, and pinned versions.",
};

export default function CatalogPage() {
  return (
    <>
      <h1>Catalog</h1>
      <p>
        The public catalog exposes <strong>published, non-suspended
        versions only</strong>. Draft, submitted, and suspended content
        never appears here. No auth required. Payloads validate against
        the shared contract (<code>AgentSummary</code> /{" "}
        <code>AgentDetail</code>) — the same schemas the web app parses.
      </p>

      <h2>List agents</h2>
      <pre>
        <code>{`GET /v1/agents?category=productivity&pricingModel=free&sort=rating&limit=12

200 {
  "items": [ /* AgentSummary[] */ ],
  "nextCursor": "MTI" | null,
  "hasMore": true,
  "total": 42
}`}</code>
      </pre>
      <table className="api-table">
        <caption className="visually-hidden">
          Query parameters for listing agents, and what each one means
        </caption>
        <thead>
          <tr><th scope="col">Param</th><th scope="col">Meaning</th></tr>
        </thead>
        <tbody>
          <tr><td><code>q</code></td><td>Substring match over name, slug, tagline, description, publisher, categories.</td></tr>
          <tr><td><code>category</code></td><td>Exact category (e.g. <code>productivity</code>).</td></tr>
          <tr><td><code>pricingModel</code></td><td><code>free | per_run | subscription | usage</code>.</td></tr>
          <tr><td><code>minRating</code> · <code>verified</code> · <code>autonomy</code> (1–5) · <code>modelTier</code></td><td><code>fast-small | balanced | deep-reasoning</code>; <code>maxCostMinor</code>, <code>maxTaskSeconds</code> cap cost/time.</td></tr>
          <tr><td><code>sort</code></td><td><code>relevance</code> (default) · <code>name</code> · <code>newest</code> · <code>rating</code> · <code>success_rate</code> · <code>cheapest</code>.</td></tr>
          <tr><td><code>limit</code> · <code>cursor</code></td><td>Page size 1–50 (default 12); opaque cursor from the previous response. Invalid cursor → <code>400</code>.</td></tr>
        </tbody>
      </table>

      <h2>Agent detail and pinned versions</h2>
      <pre>
        <code>{`GET /v1/agents/{slug}                 latest published version
GET /v1/agents/{slug}/versions/{version}   exactly that published version

200 { /* AgentDetail: …versions[], permissions[], dataHandling,
       pricing, evalSuites, publisher, urls… */ }
404 { "error": { "code": "not_found", … } }   // unknown, unpublished, or suspended`}</code>
      </pre>
      <p>
        Pinning matters: installs reference an exact version, and updates
        are opt-in. The detail response always marks one{" "}
        <code>versions[].current</code>.
      </p>

      <h2>Publishers and categories</h2>
      <pre>
        <code>{`GET /v1/publishers/{slug}   ->  Publisher + agents[] (its published agents, name-sorted)
GET /v1/categories          ->  { items: [{ name, count }] }  // count desc`}</code>
      </pre>

      <div className="status-note">
        <strong>Trust labeling:</strong> <code>listed</code>,{" "}
        <code>reviewed</code>, <code>verified</code>, <code>saved</code>{" "}
        and <code>runnable</code> are distinct claims and are never
        conflated in responses or UI.
      </div>
    </>
  );
}
