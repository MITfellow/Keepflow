import {
  ArrowRight,
  ClockCounterClockwise,
  ListChecks,
  MagnifyingGlass,
  PuzzlePiece,
  ShieldCheck,
  Trash,
} from "@/components/icons";
import { APP_URL, DOCS_URL } from "@/lib/site";

/**
 * Marketing home (keepflow.in): what AgentStore is, how trust works,
 * the reference catalog, honest pricing, and the developer-docs CTA.
 * Claims match the shipped product surface — no invented numbers.
 */
export default function HomePage() {
  return (
    <main id="main" tabIndex={-1}>
      <section className="hero">
        <div className="container hero-grid">
          <div>
            <h1>AI agents you can trust, in one store.</h1>
            <p className="lede">
              Discover agents, see exactly what each one can do before you add
              it, try it on sample data, approve anything risky, and revoke
              anything in one click.
            </p>
            <div className="hero-actions">
              <a className="btn btn-primary" href={APP_URL}>
                Browse agents
                <ArrowRight size={18} aria-hidden />
              </a>
              <a className="btn btn-ghost" href={DOCS_URL}>
                Read the docs
              </a>
            </div>
          </div>

          <aside className="trust-card" aria-label="What trust looks like in AgentStore">
            <h2>Before an agent touches anything, you see this</h2>
            <dl>
              <div>
                <dt>Plain-language permissions</dt>
                <dd>No jargon, no fine print — deny by default, scoped to exactly what you approve.</dd>
              </div>
              <div>
                <dt>Approval for risky actions</dt>
                <dd>Sending, spending, and deleting pause with a preview of what will happen, and approvals expire.</dd>
              </div>
              <div>
                <dt>An audit log you can scan</dt>
                <dd>Every action is recorded — who, what, when, and the result — in a hash-chained log. Secrets are never written to it.</dd>
              </div>
              <div>
                <dt>One-click revoke</dt>
                <dd>Cut off any agent instantly. It keeps nothing it should not have.</dd>
              </div>
            </dl>
            <p className="trust-example">
              “Can read your calendar. Cannot send email.”
            </p>
            <p className="trust-card-note">
              Installing pins an exact published version. Permissions are
              revocable at any time, and adding a scope later needs fresh
              approval.
            </p>
          </aside>
        </div>
      </section>

      <section className="section section-inset" id="product">
        <div className="container">
          <h2>One store, two jobs</h2>
          <p className="sub">
            AgentStore is a marketplace for AI agents and the workspace where
            they run — inside a sandbox, under permissions you control.
          </p>
          <div className="dev-cta dev-cta--light">
            <div>
              <h3>For people who want help</h3>
              <p>
                Browse verified listings, compare what agents can do, and add
                one with a review screen that reads like a checklist, not a
                contract.
              </p>
            </div>
            <a className="btn btn-ghost" href={`${APP_URL}/agents`}>
              Explore the catalog
            </a>
          </div>
          <p className="section-note">
            Publishers list immutable agent versions. Agents enter the store
            through our admin pipeline — each version is validated and
            reviewed before it is published, and a published version never
            changes under you.
          </p>
        </div>
      </section>

      <section className="section" id="how">
        <div className="container">
          <h2>How it works</h2>
          <p className="sub">Three steps between you and a working agent — all reversible.</p>
          <ol className="steps">
            <li className="step">
              <MagnifyingGlass className="step-icon" size={28} aria-hidden />
              <h3>1. Discover and compare</h3>
              <p>
                Search by job, not hype. Every listing shows its permissions,
                data practices, pricing, and success record with sample size
                and date — or “Not enough runs yet.”
              </p>
            </li>
            <li className="step">
              <PuzzlePiece className="step-icon" size={28} aria-hidden />
              <h3>2. Try it, then add it</h3>
              <p>
                Run a trial on sample data in the sandbox. When you add the
                agent, you approve its exact permissions at a pinned version.
                No silent upgrades.
              </p>
            </li>
            <li className="step">
              <ShieldCheck className="step-icon" size={28} aria-hidden />
              <h3>3. Stay in control</h3>
              <p>
                Risky actions wait for approval, every action lands in your
                audit log, and revoke is always one click away.
              </p>
            </li>
          </ol>
        </div>
      </section>

      <section className="section section-trust" id="trust" aria-labelledby="trust-heading">
        <div className="container">
          <h2 id="trust-heading">Trust you can inspect</h2>
          <p className="sub">
            These are platform rules, enforced server-side — not just described
            in this page. The{" "}
            <a href={`${DOCS_URL}/concepts`}>Concepts documentation</a>{" "}
            describes the same rules in full.
          </p>
          <table className="trust-table">
            <caption className="visually-hidden">
              How permissions, approvals, the audit log, and versions work in
              AgentStore
            </caption>
            <thead>
              <tr>
                <th scope="col">You control</th>
                <th scope="col">What you see</th>
                <th scope="col">What happens</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td data-label="You control">
                  <strong>Permissions</strong>
                </td>
                <td data-label="What you see">
                  “Can read your calendar. Cannot send email.”
                </td>
                <td data-label="What happens">
                  Deny by default. An agent can do only what its approved
                  scopes allow, and permissions never widen silently — adding
                  a scope later requires fresh approval.
                </td>
              </tr>
              <tr>
                <td data-label="You control">
                  <strong>Approvals</strong>
                </td>
                <td data-label="What you see">
                  A preview of exactly what will happen before a risky action
                  runs.
                </td>
                <td data-label="What happens">
                  Your workspace chooses the mode: ask every time, ask when
                  risky, or autonomous for low-risk work. Approvals expire
                  (30-minute default), and every decision — approved, edited,
                  or denied — is logged.
                </td>
              </tr>
              <tr>
                <td data-label="You control">
                  <strong>Audit log</strong>
                </td>
                <td data-label="What you see">
                  Who, what, when, a safe input summary, and the result for
                  every agent action.
                </td>
                <td data-label="What happens">
                  Entries are hash-chained: each entry commits to the previous
                  entry&apos;s hash, so silent edits break the chain. Secrets
                  and payload bodies are never written to the log.
                </td>
              </tr>
              <tr>
                <td data-label="You control">
                  <strong>Versions</strong>
                </td>
                <td data-label="What you see">
                  The exact published version you are adding, pinned.
                </td>
                <td data-label="What happens">
                  A published version never changes; fixes are new versions
                  reviewed again. Updates are opt-in, with permission
                  re-approval when scopes change, and grants stay revocable
                  at any time.
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section className="section section-inset" id="agents">
        <div className="container">
          <h2>Reference agents</h2>
          <p className="sub">
            First-party agents that ship with the store — each with its price
            shown before you commit to anything.
          </p>
          <ul className="agents-grid">
            {[
              { name: "Harbor Calendar", tag: "Plans your week around energy, deadlines, and buffer time.", pub: "Harbor Labs", price: "Free" },
              { name: "Inbox Triage", tag: "Sorts the inbox, drafts replies, sends nothing without you.", pub: "Harbor Labs", price: "$9/month" },
              { name: "Research Digest", tag: "Turns long reading lists into a cited morning brief.", pub: "Northwind Systems", price: "$14/month" },
              { name: "Expense Scout", tag: "Catches duplicate charges and negotiates renewals.", pub: "Acme Intelligence", price: "$0.50 per run" },
              { name: "Meeting Notes", tag: "Records decisions and owners from every meeting.", pub: "Harbor Labs", price: "Free" },
              { name: "Trip Forge", tag: "Builds day-by-day trips inside a budget you set.", pub: "Northwind Systems", price: "$1.50 per plan" },
              { name: "Scholar Scan", tag: "Answers questions from your own documents, with page citations.", pub: "Northwind Systems", price: "Free" },
              { name: "Brief Builder", tag: "Turns messy notes into a polished one-page brief.", pub: "Harbor Labs", price: "$11/month" },
              { name: "Ledger Lookout", tag: "Reconciles your books nightly and flags mismatches.", pub: "Acme Intelligence", price: "$0.80 per run" },
              { name: "Wander Guide", tag: "Builds walking routes with local stops and opening hours.", pub: "Northwind Systems", price: "$1.20 per plan" },
            ].map((a) => (
              <li className="agent-card" key={a.name}>
                <h3>{a.name}</h3>
                <p className="tag">{a.tag}</p>
                <div className="meta">
                  <span>{a.pub}</span>
                  <span className="price">{a.price}</span>
                </div>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="section" id="pricing">
        <div className="container">
          <h2>Honest pricing</h2>
          <p className="sub">
            Start free. Every agent shows its price before you add it — per
            month, per run, or free. No hidden fees, no surprise renewals.
          </p>
          <div className="pricing-rows">
            <div className="pricing-row">
              <strong>Free</strong>
              <span>Browse, try agents on sample data, and run free agents.</span>
            </div>
            <div className="pricing-row">
              <strong>Per agent</strong>
              <span>Subscription or pay-per-run, exactly as listed on the agent page.</span>
            </div>
            <div className="pricing-row">
              <strong>Spend caps</strong>
              <span>Set a monthly cap per workspace. Runs that would exceed it are skipped and noted.</span>
            </div>
          </div>
        </div>
      </section>

      <section className="section section-inset">
        <div className="container">
          <div className="dev-cta">
            <div>
              <h2>Building for AgentStore?</h2>
              <p>
                The API is versioned, documented, and honest about what is
                configured. Start with the developer docs.
              </p>
            </div>
            <a className="btn" href={DOCS_URL}>
              Open docs.keepflow.in
              <ArrowRight size={18} aria-hidden />
            </a>
          </div>
        </div>
      </section>

      <section className="section" id="faq">
        <div className="container">
          <h2>Questions</h2>
          <p className="sub">Straight answers, including the limits.</p>
          <div className="faq">
            <details>
              <summary>Is AgentStore live?</summary>
              <p>
                AgentStore is in early preview and ships in milestones. The
                storefront you can browse today is exactly the surface being
                wired to the real backend, milestone by milestone — anything
                not yet connected says so, instead of faking it.
              </p>
            </details>
            <details>
              <summary>
                <ClockCounterClockwise className="faq-icon" size={18} aria-hidden />
                Do agents see my real data during a trial?
              </summary>
              <p>
                No. Trials run in a sandbox on sample data. Nothing you try
                touches your real accounts until you connect them and approve
                the permissions.
              </p>
            </details>
            <details>
              <summary>
                <ListChecks className="faq-icon" size={18} aria-hidden />
                What happens when an agent does something risky?
              </summary>
              <p>
                The action pauses and waits for your approval, with a plain
                preview of exactly what will happen. Approve, edit, or deny —
                the decision is logged either way.
              </p>
            </details>
            <details>
              <summary>
                <Trash className="faq-icon" size={18} aria-hidden />
                Can I remove an agent and its access?
              </summary>
              <p>
                Yes — revoke in one click from your workspace. Access ends
                immediately, and your audit log keeps the record of everything
                that happened before.
              </p>
            </details>
          </div>
        </div>
      </section>
    </main>
  );
}
