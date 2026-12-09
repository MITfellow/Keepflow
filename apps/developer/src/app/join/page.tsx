/**
 * /join (D0 shell): the onboarding steps, listed honestly. Account,
 * two-factor, organizations, and verification are built in D1.
 */
const STEPS = [
  {
    id: "account",
    title: "Create your account",
    text: "Create an account, or sign in if you already have one. This connects in a later milestone.",
  },
  {
    id: "two-factor",
    title: "Turn on two-factor authentication",
    text: "Add a second factor (for example an authenticator app or a passkey) so your account stays protected.",
  },
  {
    id: "organization",
    title: "Create or join an organization",
    text: "Create a new organization, or join one with an invitation from its admin.",
  },
  {
    id: "verification",
    title: "Verify your organization",
    text: "Confirm your organization details. Verification is required before publishing an agent to the store.",
  },
] as const;

export default function JoinPage() {
  return (
    <>
      <h1>Join the Developer Portal</h1>

      <p className="notice" role="status">
        Not connected yet. Sign-in, two-factor authentication, and
        organizations are not wired up in this shell — they arrive in the next
        milestone. The steps below show what joining will involve.
      </p>

      <section className="panel" aria-labelledby="join-steps-title">
        <h2 id="join-steps-title">Steps to join</h2>
        <ol className="steps-list">
          {STEPS.map((step, index) => (
            <li key={step.id} id={step.id}>
              <span className="step-number" aria-hidden="true">
                {index + 1}
              </span>
              <span>
                <strong>{step.title}</strong>
                <span className="step-text">{step.text}</span>
              </span>
            </li>
          ))}
        </ol>
      </section>

      <div>
        <button
          type="button"
          className="button button-primary"
          disabled
          aria-describedby="join-continue-reason"
        >
          Continue
        </button>
        <p className="action-reason" id="join-continue-reason">
          Available once sign-in connects in the next milestone.
        </p>
      </div>
    </>
  );
}
