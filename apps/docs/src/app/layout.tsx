import type { Metadata } from "next";
import type { ReactNode } from "react";
import {
  APP_URL,
  DOCS_URL,
  GOOGLE_SITE_VERIFICATION,
  GTM_ID,
  SITE_URL,
  gtmBootstrap,
} from "@/lib/site";
import { DocsNav } from "@/components/DocsNav";
import { DocsPager } from "@/components/DocsPager";
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: new URL(DOCS_URL),
  title: {
    default: "AgentStore Docs — Developer documentation",
    template: "%s · AgentStore Docs",
  },
  description:
    "AgentStore developer documentation: API reference, concepts, security model, and changelog.",
  verification: GOOGLE_SITE_VERIFICATION
    ? { google: GOOGLE_SITE_VERIFICATION }
    : undefined,
  icons: {
    icon: "/logo.png",
    apple: "/logo.png",
  },
  openGraph: {
    title: "AgentStore Docs",
    description:
      "API reference, concepts, security model, and changelog for the AgentStore platform.",
    url: DOCS_URL,
    siteName: "AgentStore Docs",
    images: [{ url: "/logo.png", alt: "AgentStore" }],
    type: "website",
  },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        {/* Same published GTM container as keepflow.in (GA4 inside). */}
        <script dangerouslySetInnerHTML={{ __html: gtmBootstrap(GTM_ID) }} />
      </head>
      <body>
        <noscript>
          <iframe
            src={`https://www.googletagmanager.com/ns.html?id=${GTM_ID}`}
            height="0"
            width="0"
            style={{ display: "none", visibility: "hidden" }}
            title="Google Tag Manager"
          />
        </noscript>
        <a className="skip-link" href="#main">
          Skip to main content
        </a>
        <header className="site-header">
          <div className="container header-row">
            <a className="brand" href="/" aria-label="AgentStore Docs home">
              <img src="/logo.png" alt="" width={36} height={36} />
              AgentStore
              <span className="docs-tag">Docs</span>
            </a>
            <nav className="site-nav" aria-label="Primary">
              <a href={SITE_URL}>keepflow.in</a>
              <a href={APP_URL}>Open the store</a>
            </nav>
          </div>
        </header>
        <div className="container docs-shell">
          <aside className="docs-side">
            <DocsNav />
          </aside>
          <main className="docs-main" id="main" tabIndex={-1}>
            {children}
            <DocsPager />
          </main>
        </div>
        <footer className="site-footer">
          <div className="container footer-row">
            <span>AgentStore Docs — documentation for an early-preview platform. Anything marked “Planned” is not yet available.</span>
            <nav aria-label="Footer">
              <a href="/api">API reference</a>
              <a href="/concepts">Concepts</a>
              <a href="/security">Security</a>
              <a href="/changelog">Changelog</a>
              <a href={SITE_URL}>keepflow.in</a>
              <a href={APP_URL}>Open the store</a>
            </nav>
          </div>
        </footer>
      </body>
    </html>
  );
}
