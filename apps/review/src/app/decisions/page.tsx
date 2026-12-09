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
        <h2 id="decisions-heading">Not connected yet</h2>
        <p>
          Decision history — one timeline per submission — will appear here
          once D6 connects the review record.
        </p>
        <p>
          Until then there are no decisions to list, and nothing on this
          page reports live data.
        </p>
        <p>
          <Link href="/">Back to the review queue</Link>
        </p>
      </section>
    </div>
  );
}
