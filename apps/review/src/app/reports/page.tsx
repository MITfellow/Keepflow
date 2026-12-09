import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Reports",
};

export default function ReportsPage() {
  return (
    <div className="page">
      <h1>Reports</h1>
      <section className="panel" aria-labelledby="reports-heading">
        <h2 id="reports-heading">Not connected yet</h2>
        <p>
          Trust &amp; safety report triage will appear here in D6, once
          consumer reports are connected to this console.
        </p>
        <p>
          Until then there are no reports to list, and nothing on this page
          reports live data.
        </p>
        <p>
          <Link href="/">Back to the review queue</Link>
        </p>
      </section>
    </div>
  );
}
