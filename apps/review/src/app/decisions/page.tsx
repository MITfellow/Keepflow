import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Decisions",
};

export default function DecisionsPage() {
  return (
    <div className="page">
      <h1>Decisions</h1>
      <p className="page-intro">
        How reviewer decisions are recorded, and where to find the decision
        for a specific submission.
      </p>
      <section className="panel" aria-labelledby="decisions-heading">
        <h2 id="decisions-heading">No global decision history yet</h2>
        <p>
          <span className="badge badge-warn">
            Per-case only — no global list in this deployment
          </span>
        </p>
        <p>
          Decision history is available per submission in the queue; a global
          history endpoint lands later. There is no list-decisions endpoint in
          this deployment, so this page lists nothing rather than inventing
          one.
        </p>
        <h3>How to find a decision</h3>
        <ol className="auth-steps">
          <li>
            Open the case in the <Link href="/">review queue</Link>.
          </li>
          <li>
            Read its manifest summary, eval scores, and any widening or
            missing-eval flags shown with the case.
          </li>
          <li>
            The latest decision recorded in your session — and its message
            thread — appears in that case, with its decision id.
          </li>
        </ol>
        <p>
          Publishers see their own per-agent decision threads from the
          developer portal. Reviewers work from the{" "}
          <Link href="/">review queue</Link>, where each case shows its own
          latest decision and message thread.
        </p>
        <p>
          <Link className="btn btn-primary" href="/">
            Go to the review queue
          </Link>
        </p>
      </section>
    </div>
  );
}
