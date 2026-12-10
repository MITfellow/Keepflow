import type { Metadata } from "next";
import type { ReactNode } from "react";
// @agentstore/ui styles (D1): tokens first, then component CSS, then the
// portal shell CSS which layers layout classes on the same token values.
import "@agentstore/ui/tokens.css";
import "@agentstore/ui/ui.css";
import "./globals.css";
import { SidebarNav } from "@/components/SidebarNav";

export const metadata: Metadata = {
  title: "Developer Portal — AgentStore",
  description:
    "Publish and operate AI agents on AgentStore. Developer Portal shell (D0) — accounts and organizations land in a later milestone.",
};

/**
 * D0 shell only (docs/portal/11-ux.md §1–§3, docs/portal/12-roadmap.md D0).
 * No auth, no org tenancy, no /dev/v1 calls yet — those land in D1.
 * Every nav link below points at a real placeholder route in this app.
 * Command palette (⌘K, §2) is intentionally omitted in D0; it needs org
 * agents/releases data, so it lands with D2. See README.md.
 */

function OrgSwitcher() {
  return (
    <a
      className="org-switcher"
      href="/join"
      aria-label="No organization yet. Join or create an organization."
    >
      <span className="org-avatar" aria-hidden="true">
        —
      </span>
      <span className="org-switcher-text">
        <span className="org-name">No organization yet</span>
        <span className="org-hint">Join or create one</span>
      </span>
    </a>
  );
}

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <a className="skip-link" href="#main">
          Skip to content
        </a>
        <div className="app-shell">
          <aside className="sidebar">
            <OrgSwitcher />
            <nav aria-label="Primary">
              <SidebarNav />
            </nav>
          </aside>

          <div className="main-column">
            <header className="topbar">
              <details className="mobile-nav">
                <summary className="mobile-nav-summary">Menu</summary>
                <div className="mobile-nav-panel">
                  <OrgSwitcher />
                  <nav aria-label="Primary, mobile">
                    <SidebarNav />
                  </nav>
                </div>
              </details>

              {/* D0 stub: real org → section → entity breadcrumbs land with
                  org-scoped routing in D1 (11-ux.md §1.1, §3). */}
              <nav aria-label="Breadcrumb">
                <ol className="breadcrumbs">
                  <li>
                    <a href="/">Overview</a>
                  </li>
                </ol>
              </nav>

              <div className="topbar-actions">
                {/* D0 static chip: no org exists yet, so this is the shell
                    default, not an org setting. Org-driven test mode (never
                    dismissible per-screen, §1.1) lands with D1/D9. */}
                <span
                  className="chip chip-test"
                  title="Test mode — no real money, no public listing"
                >
                  <span className="chip-dot" aria-hidden="true">
                    ●
                  </span>{" "}
                  Test mode
                </span>

                {/* D0 shell milestone only: disabled placeholders for areas
                    not built yet. Notifications land with the outbox (D3/D11),
                    the profile menu with auth (D1). See README.md. */}
                <button
                  type="button"
                  className="topbar-button"
                  disabled
                  aria-label="Notifications not connected yet"
                  title="Notifications not connected yet"
                >
                  Notifications
                </button>
                <button
                  type="button"
                  className="topbar-button"
                  disabled
                  aria-label="Profile not connected yet"
                  title="Profile not connected yet"
                >
                  Profile
                </button>
              </div>
            </header>

            <main id="main" className="main-content">
              {children}
            </main>

            <footer className="status-strip">
              <span>Status: not connected yet</span>
              <span>Data as of —</span>
            </footer>
          </div>
        </div>
      </body>
    </html>
  );
}
