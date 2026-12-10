import { SdkNav } from "../SdkNav";

/**
 * Run Inspector teaser (SDK M7): an honest empty state only.
 *
 * Production run inspection (per-run history projection, step/effect log)
 * lands with Portal D10 behind /dev/v1, org-scoped. Until then there is no
 * run data to list here, so this page shows no table and no placeholder
 * rows — just the local path that works today: the Dev Console served by
 * `agentstore agent dev`.
 */
export default function SdkRunsPage() {
  return (
    <>
      <SdkNav current="/sdk/runs" />
      <section className="panel" aria-labelledby="sdk-runs-title">
        <h1 id="sdk-runs-title">Runs</h1>
        <p>
          Production run inspection is not available yet. It lands with
          Portal D10 as an org-scoped, read-only history projection (steps,
          waits, and effects for your own organization&apos;s runs) — until
          then this page intentionally lists no runs rather than showing
          placeholder data.
        </p>
        <p>
          To inspect a run today, run your agent in the local emulator and
          open its Dev Console:
        </p>
        <pre className="sdk-code">
          <code>agentstore agent dev</code>
        </pre>
        <p className="field-note">
          Local emulator runs are labelled as developer-test runs under your
          local state; they are never ingested as production history.
        </p>
        <p className="sdk-actions">
          <a
            className="button button-primary"
            href="/sdk#dev-console"
          >
            Open the Dev Console instructions
          </a>
          <a className="button button-secondary-local" href="/sdk/api">
            Browse the API reference
          </a>
        </p>
      </section>
    </>
  );
}
