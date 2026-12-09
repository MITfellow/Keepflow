/**
 * Overview (D0 shell): get-started checklist + honest empty metrics.
 * No numbers are shown — there is no org, agent, or data source yet.
 */
const CHECKLIST = [
  {
    label: "Create your account",
    text: "Sign in or create an account to open the portal.",
    href: "/join#account",
  },
  {
    label: "Turn on two-factor authentication",
    text: "Add a second factor so your account stays protected.",
    href: "/join#two-factor",
  },
  {
    label: "Create or join an organization",
    text: "Your organization owns your agents, releases, and settings.",
    href: "/join#organization",
  },
  {
    label: "Verify your organization",
    text: "Confirm your organization details before publishing to the store.",
    href: "/join#verification",
  },
] as const;

export default function OverviewPage() {
  return (
    <>
      <h1>Overview</h1>

      <section className="panel" aria-labelledby="get-started-title">
        <h2 id="get-started-title">Get started</h2>
        <p>
          Complete these steps to start publishing. Nothing here is done yet —
          accounts and organizations connect in a later milestone.
        </p>
        <ul className="checklist">
          {CHECKLIST.map((item) => (
            <li key={item.href}>
              <input
                type="checkbox"
                disabled
                aria-label={`${item.label} — not completed yet`}
              />
              <span>
                <a href={item.href}>{item.label}</a>
                <span className="step-text">{item.text}</span>
              </span>
            </li>
          ))}
        </ul>
      </section>

      <section className="panel" aria-labelledby="insights-title">
        <h2 id="insights-title">Insights</h2>
        <p>Connect an agent to see insights.</p>
        <p>
          <a className="button button-primary" href="/join">
            Get started
          </a>
        </p>
      </section>
    </>
  );
}
