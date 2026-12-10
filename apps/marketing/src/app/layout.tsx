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
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: "AgentStore — AI agents you can trust",
  description:
    "Discover AI agents, see exactly what each one can do before you add it, approve risky actions, and revoke anything in one click.",
  verification: GOOGLE_SITE_VERIFICATION
    ? { google: GOOGLE_SITE_VERIFICATION }
    : undefined,
  icons: {
    icon: "/logo.png",
    apple: "/logo.png",
  },
  openGraph: {
    title: "AgentStore — AI agents you can trust",
    description:
      "An app store for AI agents: plain-language permissions, an audit log of every action, and one-click revoke.",
    url: SITE_URL,
    siteName: "AgentStore",
    images: [{ url: "/logo.png", alt: "AgentStore" }],
    type: "website",
  },
  twitter: {
    card: "summary",
    title: "AgentStore — AI agents you can trust",
    description:
      "Discover AI agents, try them on sample data, and stay in control of every action.",
    images: ["/logo.png"],
  },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        {/* GTM-W465H4F7 (owner's published container; contains the GA4
            tag for G-11DHLHNSE7) — preserved from the previous site. */}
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
        <header className="site-header">
          <div className="container header-row">
            <a className="brand" href="/" aria-label="AgentStore home">
              <img src="/logo.png" alt="" width={36} height={36} />
              AgentStore
            </a>
            <nav className="site-nav" aria-label="Primary">
              <a href="#product">Product</a>
              <a href="#how">How it works</a>
              <a href="#agents">Agents</a>
              <a href="#pricing">Pricing</a>
              <a href={DOCS_URL}>Docs</a>
              <a className="btn btn-primary btn-sm" href={APP_URL}>
                Open the store
              </a>
            </nav>
          </div>
        </header>
        {children}
        <footer className="site-footer">
          <div className="container footer-row">
            <span>© 2026 AgentStore. Early preview — new features ship milestone by milestone.</span>
            <nav aria-label="Footer">
              <a href="#product">Product</a>
              <a href="#how">How it works</a>
              <a href="#agents">Agents</a>
              <a href="#pricing">Pricing</a>
              <a href="#faq">Questions</a>
              <a href={DOCS_URL}>Developer docs</a>
              <a href={APP_URL}>Open the store</a>
            </nav>
          </div>
        </footer>
      </body>
    </html>
  );
}
