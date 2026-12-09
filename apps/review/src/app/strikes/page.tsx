import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Strikes",
};

export default function StrikesPage() {
  return (
    <div className="page">
      <h1>Strikes</h1>
      <section className="panel" aria-labelledby="strikes-heading">
        <h2 id="strikes-heading">Not connected yet</h2>
        <p>
          Strikes and guardrail actions will appear here in D6, with
          consequence-named issuance and plain-language notice previews.
        </p>
        <p>
          Until then there are no strikes to list, and nothing on this page
          reports live data.
        </p>
        <p>
          <Link href="/">Back to the review queue</Link>
        </p>
      </section>
    </div>
  );
}
