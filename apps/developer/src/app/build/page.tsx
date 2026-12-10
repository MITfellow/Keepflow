/**
 * /build hub: one entry point to the four build surfaces. Webhooks,
 * Studio, and Evaluations are wired to the organization API; CLI and
 * tokens list/create/revoke is wired too (owner-only server-side).
 * Cards say plainly what each surface does and whether it needs an
 * organization selected first — no surface is implied to be connected
 * when it is not.
 */

const BUILD_CARDS = [
  {
    title: "CLI and tokens",
    href: "/build/cli",
    description:
      "API tokens that let the command-line tool act for your organization. Each token is scoped, shown once when created, and revocable here.",
    note: "Needs an organization. Only the organization owner can create or revoke tokens.",
  },
  {
    title: "Webhooks",
    href: "/build/webhooks",
    description:
      "Public https endpoints that receive signed notifications about your agents. Create an endpoint, copy its signing secret once, and send test deliveries.",
    note: "Needs an organization.",
  },
  {
    title: "Studio",
    href: "/build/studio",
    description:
      "Register the tools your agents use, run the scope lint, try an agent in the playground, and package a release candidate.",
    note: "Needs an organization and an agent.",
  },
  {
    title: "Evaluations",
    href: "/build/evals",
    description:
      "Eval suites, runs, and baselines for your agents: latest score against the previous run, per suite, with sample sizes.",
    note: "Needs an organization and an agent.",
  },
] as const;

export default function BuildPage() {
  return (
    <>
      <div className="agents-header">
        <div>
          <h1>Build</h1>
          <p>
            Tools for shipping and operating your agents: tokens for the CLI,
            signed webhook notifications, the Studio playground, and
            evaluations. Pick a surface to open it.
          </p>
        </div>
      </div>

      <ul className="build-grid">
        {BUILD_CARDS.map((card) => (
          <li key={card.href}>
            <article className="build-card">
              <h2>
                <a href={card.href}>{card.title}</a>
              </h2>
              <p>{card.description}</p>
              <p className="field-note">{card.note}</p>
            </article>
          </li>
        ))}
      </ul>

      <section className="panel" aria-labelledby="build-next-title">
        <h2 id="build-next-title">Before you build</h2>
        <p>
          These surfaces act for one organization at a time. If you open one
          and it says no organization is stored in this browser yet, select or
          create an organization first — nothing here guesses which
          organization you mean.
        </p>
        <div className="release-actions-row">
          <a className="button button-primary" href="/join">
            Select or create an organization
          </a>
          <a className="button button-secondary-local" href="/agents">
            View your agents
          </a>
        </div>
      </section>
    </>
  );
}
