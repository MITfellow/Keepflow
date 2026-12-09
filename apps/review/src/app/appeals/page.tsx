import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Appeals",
};

export default function AppealsPage() {
  return (
    <div className="page">
      <h1>Appeals</h1>
      <section className="panel" aria-labelledby="appeals-heading">
        <h2 id="appeals-heading">Not connected yet</h2>
        <p>
          The appeals queue will appear here in D6, with separation-of-duties
          rules applied to who can decide each appeal.
        </p>
        <p>
          Until then there are no appeals to list, and nothing on this page
          reports live data.
        </p>
        <p>
          <Link href="/">Back to the review queue</Link>
        </p>
      </section>
    </div>
  );
}
