"use client";

/**
 * Overview (D1 UI): get-started checklist, data-driven and honest.
 * Items stay unchecked until the API confirms them. The only item this
 * page can confirm today is "organization created", and only when an org
 * id stored by /join still resolves via GET /dev/v1/organizations/{id}
 * with a 200. Everything else remains unchecked — never fake-complete.
 * No numbers are shown: there is no metrics source yet.
 */

import { useEffect, useState } from "react";
import {
  devApiRequest,
  readStoredOrgId,
} from "@/lib/devApi";

interface ChecklistItem {
  id: string;
  label: string;
  text: string;
  href: string;
}

const CHECKLIST: ChecklistItem[] = [
  {
    id: "account",
    label: "Create your account",
    text: "Sign in or create an account to open the portal.",
    href: "/join#account",
  },
  {
    id: "two-factor",
    label: "Turn on two-factor authentication",
    text: "Add a second factor so your account stays protected.",
    href: "/join#two-factor",
  },
  {
    id: "organization",
    label: "Create or join an organization",
    text: "Your organization owns your agents, releases, and settings.",
    href: "/join#organization",
  },
  {
    id: "verification",
    label: "Verify your organization",
    text: "Confirm your organization details before publishing to the store.",
    href: "/join#verification",
  },
  {
    id: "invite",
    label: "Invite your team",
    text: "Invite members to your organization and choose their roles.",
    href: "/settings/members",
  },
];

export default function OverviewPage() {
  const [orgConfirmed, setOrgConfirmed] = useState(false);
  const [orgCheckNote, setOrgCheckNote] = useState<string | null>(null);

  useEffect(() => {
    const orgId = readStoredOrgId();
    if (!orgId) return;
    let cancelled = false;
    (async () => {
      try {
        const org = await devApiRequest<{ id?: string }>(
          `/dev/v1/organizations/${orgId}`,
        );
        if (!cancelled && org && typeof org.id === "string" && org.id) {
          setOrgConfirmed(true);
        }
      } catch {
        if (!cancelled) {
          setOrgCheckNote(
            "Organization status could not be checked yet — the organization service may not be connected.",
          );
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <>
      <h1>Overview</h1>

      <section className="panel" aria-labelledby="get-started-title">
        <h2 id="get-started-title">Get started</h2>
        <p>
          Start with the first step, then work down this list. Steps stay
          unchecked until the service confirms them.
        </p>
        <ul className="checklist">
          {CHECKLIST.map((item, index) => {
            const done = item.id === "organization" && orgConfirmed;
            return (
              <li key={item.id} className={index === 0 ? "is-next" : undefined}>
                <input
                  type="checkbox"
                  disabled
                  checked={done}
                  readOnly
                  aria-label={
                    done
                      ? `${item.label} — confirmed`
                      : `${item.label} — not completed yet`
                  }
                />
                <span>
                  <a href={item.href}>{item.label}</a>
                  {index === 0 ? (
                    <span className="next-step-tag">Start here</span>
                  ) : null}
                  <span className="step-text">
                    {item.text}
                    {done ? " Confirmed by the service." : ""}
                  </span>
                </span>
              </li>
            );
          })}
        </ul>
        {orgCheckNote ? (
          <p className="action-reason" role="status">
            {orgCheckNote}
          </p>
        ) : null}
      </section>

      <section className="panel" aria-labelledby="insights-title">
        <h2 id="insights-title">Insights</h2>
        <p>
          Connect an agent to see insights. There are no numbers to show
          until an agent is connected.
        </p>
        <p>
          <a className="button button-secondary-local" href="/join">
            Create your account
          </a>
        </p>
      </section>
    </>
  );
}
