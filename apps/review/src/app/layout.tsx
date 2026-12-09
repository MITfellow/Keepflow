import type { Metadata } from "next";
import type { ReactNode } from "react";
import Link from "next/link";
import "./globals.css";

export const metadata: Metadata = {
  title: {
    default: "Review Console — AgentStore (Internal)",
    template: "%s — Review Console",
  },
  description:
    "Internal-only review console for AgentStore reviewers. D0 shell: no queue data is connected yet; reviewer SSO + hardware key gate lands in D6.",
  robots: { index: false, follow: false },
};

const NAV = [
  { href: "/", label: "Queue" },
  { href: "/decisions", label: "Decisions" },
  { href: "/appeals", label: "Appeals" },
  { href: "/strikes", label: "Strikes" },
  { href: "/reports", label: "Reports" },
] as const;

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <a className="skip-link" href="#main">
          Skip to main content
        </a>
        <header className="site-header">
          <div className="container header-row">
            <div className="brand-row">
              <Link className="brand" href="/">
                AgentStore Review Console
              </Link>
              <span className="chip">Internal only</span>
            </div>
            <nav className="site-nav" aria-label="Primary">
              {NAV.map((item) => (
                <Link key={item.href} href={item.href}>
                  {item.label}
                </Link>
              ))}
            </nav>
            <Link className="sign-in-link" href="/sign-in">
              Sign in
            </Link>
          </div>
        </header>
        <main id="main">{children}</main>
        <footer className="site-footer">
          <div className="container">
            <p>
              Internal use only — never deploy publicly until reviewer SSO,
              hardware-key enrollment, and network policy land in D6.
              Reviewers work from sandboxed, redacted evidence and never see
              consumer data or publisher secrets.
            </p>
          </div>
        </footer>
      </body>
    </html>
  );
}
