import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Queue",
};

/**
 * Review queue (D0 shell). No queue data is connected yet — this page
 * must never show fabricated cases, counts, or SLA figures. D6 wires
 * the live queue, SLA state, and case pages.
 */
export default function QueuePage() {
  return (
    <div className="page">
      <h1>Review queue</h1>
      <section className="panel" aria-labelledby="queue-empty-heading">
        <h2 id="queue-empty-heading">Review queue is not connected yet</h2>
        <p>
          This is the D0 shell of the internal Review Console. In D6 it
          will list submitted agent versions with risk flags, age, and SLA
          state, and open each submission as a review case.
        </p>
        <p>
          No cases are shown because no review data is connected in this
          environment — this page is not reporting a live or empty queue.
          Reviewers will work from sandboxed, redacted evidence only, never
          consumer data or publisher secrets.
        </p>
        <p className="note">
          <Link href="/sign-in">Check reviewer sign-in status</Link>
        </p>
      </section>
    </div>
  );
}
