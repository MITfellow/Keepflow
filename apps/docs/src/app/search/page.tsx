import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Search",
  description:
    "Hybrid catalog search: full-text + trigram typo tolerance, filters, facets, and autocomplete.",
};

export default function SearchPage() {
  return (
    <>
      <h1>Search</h1>
      <p>
        Search ranks published agents with PostgreSQL full-text vectors
        blended with <code>pg_trgm</code> similarity — so typos (
        <code>harber calender</code>) and natural-language phrasings (
        <code>plan my week around deadlines</code>) both work. Measured
        on the 237-query labeled set: <strong>recall@10 0.94, NDCG@10
        0.85, p95 ≈ 8 ms</strong> — see{" "}
        <code>docs/evidence/m4-search-eval.json</code> in the repo.
      </p>

      <h2>Search</h2>
      <pre>
        <code>{`GET /v1/search?q=duplicate+subscriptions&pricingModel=per_run&limit=12

200 {
  "agents": [ /* AgentSummary[], relevance-ranked */ ],
  "teams": [],            // empty until the teams milestone (honest, not faked)
  "tools": [],            // empty until the tool-gateway milestone
  "publishers": [ /* Publisher[] matched by name/slug */ ],
  "total": 3
}`}</code>
      </pre>
      <p>Parameters: <code>q</code> (required), <code>type</code> (
        <code>all | agents | teams | tools | publishers | use_cases</code>
        ), <code>category</code>, <code>pricingModel</code>,{" "}
        <code>minRating</code>, <code>verified</code>,{" "}
        <code>autonomy</code>, <code>integration</code>,{" "}
        <code>modelTier</code>, <code>maxCostMinor</code>,{" "}
        <code>maxTaskSeconds</code>, <code>sort</code> (
        <code>relevance | rating | success_rate | newest | cheapest</code>
        ), <code>cursor</code>, <code>limit</code> (≤50).</p>

      <h2>Autocomplete</h2>
      <pre>
        <code>{`GET /v1/search/autocomplete?q=harbor
200 {
  "agents":     [{ "slug": "harbor-calendar", "name": "Harbor Calendar" }],
  "teams": [], "tools": [],
  "publishers": [{ "slug": "harbor-labs", "name": "Harbor Labs" }],
  "useCases":   [{ "slug": "travel", "name": "travel" }]
}`}</code>
      </pre>

      <h2>Facets</h2>
      <pre>
        <code>{`GET /v1/search/facets?q=productivity
200 {
  "total": 3,
  "categories": [{ "name": "productivity", "count": 3 }, …],
  "pricingModels": [{ "name": "free", "count": 2 }, …],
  "tiers": […], "autonomyLevels": [{ "level": 2, "count": … }],
  "verifiedCount": 3
}`}</code>
      </pre>
      <p>
        Facets are counted over the full matched set (not just the
        current page) with the same semantics as the web filters: model
        counts sum to <code>total</code>, verified ≤ total.
      </p>

      <div className="status-note">
        <strong>How matching works:</strong> OR-token full-text (any
        stemmed term may hit) over name/tagline/description/categories/
        capabilities/limitations/tools/permissions/pricing/publisher,
        plus trigram similarity on name+tagline and name word-similarity
        for typos. Re-run the measurement any time with{" "}
        <code>pnpm --filter @agentstore/api search:eval</code>.
      </div>
    </>
  );
}
