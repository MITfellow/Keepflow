import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Decisions",
};

export default function DecisionsPage() {
  return (
    <div className="page">
      <h1>Decisions</h1>
      <section className="panel" aria-labelledby="decisions-heading">
        <h2 id="decisions-heading">No global decision history yet</h2>
        <p>
          Decision history is available per submission in the queue; a global
          history endpoint lands later. There is no list-decisions endpoint in
          this deployment, so this page lists nothing rather than inventing
          one.
        </p>
        <p>
          Publishers see their own per-agent decision threads from the
          developer portal. Reviewers work from the{" "}
          <Link href="/">review queue</Link>, where each case shows its own
          latest decision and message thread.
        </p>
      </section>
    </div>
  );
}
