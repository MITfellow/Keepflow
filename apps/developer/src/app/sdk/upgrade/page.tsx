import { SdkNav } from "../SdkNav";

/**
 * Upgrade Assistant (SDK M7).
 *
 * Truth source: docs/sdk/08-compat-policy.md defines the windows (D-3 is
 * the SDK deprecation dual-clock) but schedules no active deprecation
 * against arp/1; the items below are the superseded spellings frozen out
 * by docs/sdk/05-api-design.md Appendix C ("Checkpoint 1 vocabulary
 * freeze"). They are migration notes for code written against earlier
 * drafts/examples — not scheduled removals. The codemod is design-level
 * per 08 §6.3 (dry-run by default); argv (`agentstore agent upgrade`) is
 * the CLI grouping from ADR-0012.
 */

interface UpgradeItem {
  id: string;
  title: string;
  superseded: string;
  current: string;
  note: string;
}

const UPGRADE_ITEMS: UpgradeItem[] = [
  {
    id: "budget-field",
    title: "Budget fields: use amountMinor",
    superseded:
      "budgetCapMinorUnits, totalMinor, maxCostMinor (earlier draft spellings)",
    current: "amountMinor everywhere (plus currency; USD-only in arp/1)",
    note: "Rename the budget field to amountMinor. Amounts stay integer minor units — never decimal dollars at this boundary. Parallel split accounting is host-side; do not reintroduce a total/max field of your own.",
  },
  {
    id: "execution-mode",
    title: "Execution mode: durable or checkpoint",
    superseded:
      "Free-form mode names (e.g. durable-agent) and “checkpoint primitives available in both modes”",
    current: "execution_mode is exactly durable | checkpoint",
    note: "Declare durable or checkpoint. Checkpoint primitives (ctx.checkpoint, ctx.continueAsNew, ctx.patched) are legal only in checkpoint mode; calling them in durable mode is permission_denied. Pick the mode your handler actually uses.",
  },
  {
    id: "tier-aliases",
    title: "Model tiers: canonical names on the wire",
    superseded:
      "Treating fast / reasoning as the stored tier, or vision / code as tiers",
    current:
      "Canonical tiers fast-small, balanced, deep-reasoning; fast and reasoning are SDK-edge aliases emitted canonically; vision and code are capability flags, not tiers",
    note: "Prefer the canonical tier names in declarations and manifests. Existing fast / reasoning code keeps working at the SDK edge and is emitted canonically; declare vision/code as capabilities instead of tiers.",
  },
  {
    id: "retry-fields",
    title: "Retry fields: backoffMs is the deprecated spelling",
    superseded: "backoffMs as the retry-backoff field",
    current:
      "maxAttempts, initialIntervalMs, maxIntervalMs, backoffMultiplier, jitter, nonRetryableErrors (timeoutMs is only a shorthand for startToCloseMs)",
    note: "backoffMs still maps (initial = max, multiplier 1.0) but is the deprecated spelling — write initialIntervalMs / maxIntervalMs / backoffMultiplier instead. Keep timeouts in the canonical start/schedule fields where you set more than a shorthand.",
  },
];

export default function SdkUpgradePage() {
  return (
    <>
      <SdkNav current="/sdk/upgrade" />
      <h1>Upgrade Assistant</h1>

      <div className="notice" role="note">
        <p>
          <strong>No deprecations affect arp/1 yet.</strong>{" "}
          docs/sdk/08-compat-policy.md sets the clocks — an SDK symbol marked
          deprecated can be removed only after both ≥2 subsequent minors{" "}
          <em>and</em> ≥6 months (decision D-3, later date governs), a
          deprecated portal /dev/v1 field stays functional for ≥6 months, and
          ARP majors get ≥12 months of dual support — but the current policy
          schedules no active removal against arp/1. The SDKs are also
          pre-1.0, where a breaking minor must still ship a codemod or an
          explicit migration note. The items below are therefore{" "}
          <em>already-frozen superseded spellings</em> from earlier drafts
          (docs/sdk/05-api-design.md Appendix C), listed so code written
          against them migrates cleanly — not a removal schedule with dates.
        </p>
      </div>

      <section className="panel" aria-labelledby="sdk-upgrade-codemod-title">
        <h2 id="sdk-upgrade-codemod-title">Codemod</h2>
        <p>
          When a mechanical rename is needed, run the upgrade codemod. It
          runs dry-run first: it prints the diff (including any
          permission/schema diff) and writes nothing until you accept it, and
          re-running it on migrated code is a no-op.
        </p>
        <pre className="sdk-code">
          <code>agentstore agent upgrade</code>
        </pre>
        <p className="field-note">
          The codemod operates on your code only; generated manifest files are
          regenerated afterwards, never hand-edited by the codemod.
        </p>
      </section>

      <section className="panel" aria-labelledby="sdk-upgrade-items-title">
        <h2 id="sdk-upgrade-items-title">
          Superseded spellings to migrate from
        </h2>
        <ul className="sdk-upgrade-list">
          {UPGRADE_ITEMS.map((item) => (
            <li key={item.id} className="sdk-upgrade-item">
              <h3>{item.title}</h3>
              <dl className="kv-list sdk-upgrade-dl">
                <dt>Superseded</dt>
                <dd>{item.superseded}</dd>
                <dt>Current</dt>
                <dd>
                  <code>{item.current}</code>
                </dd>
              </dl>
              <p>{item.note}</p>
            </li>
          ))}
        </ul>
      </section>

      <section className="panel" aria-labelledby="sdk-upgrade-windows-title">
        <h2 id="sdk-upgrade-windows-title">Deprecation windows that apply</h2>
        <ul className="instruction-list">
          <li>
            <strong>SDK surfaces (D-3):</strong> removal only after both ≥2
            subsequent minors and ≥6 months since the deprecation shipped —
            the later date governs — and removal lands in a major.
          </li>
          <li>
            <strong>Portal /dev/v1:</strong> additive-only within v1; a
            deprecated field or endpoint stays functional for ≥6 months, and
            removal requires /dev/v2.
          </li>
          <li>
            <strong>ARP:</strong> current plus previous major supported for
            ≥12 months after the successor reaches GA; pinned runs keep their
            recorded versions.
          </li>
        </ul>
        <p className="sdk-actions">
          <a className="button button-secondary-local" href="/sdk">
            Back to the SDK overview
          </a>
        </p>
      </section>
    </>
  );
}
