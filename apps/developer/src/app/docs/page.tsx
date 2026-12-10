/**
 * /docs: an honest index, not a placeholder. The written guides
 * (publishing, pricing, payouts, webhooks) are not published in this
 * shell yet, so they are listed as planned — never as links to pages
 * that do not exist. What does exist today is linked directly: the SDK
 * Hub, the API Explorer reference, and the operational pages the
 * guides will describe.
 */

const AVAILABLE_NOW = [
  {
    title: "SDK Hub",
    href: "/sdk",
    description:
      "Build a durable AgentStore agent in TypeScript or Python. The packages are pre-release and unpublished — the Hub says so plainly.",
  },
  {
    title: "API Explorer",
    href: "/sdk/api",
    description:
      "Searchable reference for every Developer Portal API operation, grouped by tag, with required token scopes where the spec declares them.",
  },
  {
    title: "Upgrade Assistant",
    href: "/sdk/upgrade",
    description:
      "Superseded spellings already frozen out of earlier drafts, with the current names to migrate to. No deprecations affect the current version yet.",
  },
  {
    title: "Webhooks",
    href: "/build/webhooks",
    description:
      "Create signed webhook endpoints for your organization: copy the signing secret once, then send test deliveries.",
  },
  {
    title: "Evaluations",
    href: "/build/evals",
    description:
      "Eval suites, runs, and baselines — scores shown with sample sizes and dates, never as bare numbers.",
  },
  {
    title: "Finance",
    href: "/finance",
    description:
      "Earnings, statements, payouts, and verification status. Payouts are test-mode in this deployment; the Finance pages say so at the top.",
  },
] as const;

const PLANNED_GUIDES = [
  {
    title: "Publishing an agent",
    description:
      "From draft to review to a published, immutable version — what review checks, and what happens when changes are requested.",
  },
  {
    title: "Pricing and payouts",
    description:
      "How pricing is declared, how statements total a month, and how test-mode payouts work until a real provider is approved.",
  },
  {
    title: "Webhooks in depth",
    description:
      "Event names, delivery behaviour, failure counts, and verifying signatures with the secret shown once at creation.",
  },
  {
    title: "Troubleshooting",
    description:
      "What each refusal actually means and what to do next, using the same problem messages the portal pages already show.",
  },
] as const;

export default function DocsPage() {
  return (
    <>
      <div className="agents-header">
        <div>
          <h1>Docs</h1>
          <p>
            Developer documentation for building, publishing, and operating
            agents. Written guides are not published here yet — the
            reference and tools that exist today are linked below.
          </p>
        </div>
      </div>

      <section className="panel" aria-labelledby="docs-available-title">
        <h2 id="docs-available-title">Available now</h2>
        <p>These pages are live today. Start here.</p>
        <ul className="build-grid">
          {AVAILABLE_NOW.map((item) => (
            <li key={item.href}>
              <article className="build-card">
                <h3>
                  <a href={item.href}>{item.title}</a>
                </h3>
                <p>{item.description}</p>
              </article>
            </li>
          ))}
        </ul>
      </section>

      <section className="panel" aria-labelledby="docs-planned-title">
        <h2 id="docs-planned-title">Planned guides</h2>
        <p>
          These guides are planned for a later milestone. They are listed
          here so you can see what is coming — there is nothing to open yet,
          and no guide text is implied.
        </p>
        <ul className="catalog-list">
          {PLANNED_GUIDES.map((guide) => (
            <li key={guide.title} className="catalog-row">
              <div className="catalog-main">
                <span className="catalog-title">{guide.title}</span>
                <div className="catalog-meta">{guide.description}</div>
              </div>
              <span className="field-note">Not published yet</span>
            </li>
          ))}
        </ul>
        <p className="field-note">
          Until those guides land, the API Explorer, the SDK Hub, and the
          pages above are the reference. If a page refuses an action, its
          message says what happened and what to do next.
        </p>
      </section>
    </>
  );
}
