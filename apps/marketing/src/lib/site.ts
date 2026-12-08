/**
 * Public site configuration.
 *
 * Analytics/Search Console IDs below are the owner's existing public
 * identifiers, preserved from the previous keepflow.in site (see
 * legacy/keepflow-site/SNAPSHOT.md): GTM container GTM-W465H4F7 is
 * published and contains the GA4 tag for G-11DHLHNSE7, so pages install
 * GTM exactly as before. Any value can be overridden by env at build
 * time. The Search Console verification token was empty on the old
 * site — set NEXT_PUBLIC_GSC_TOKEN once the owner provides it.
 */
export const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "https://keepflow.in";
export const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? "https://app.keepflow.in";
export const DOCS_URL = process.env.NEXT_PUBLIC_DOCS_URL ?? "https://docs.keepflow.in";

export const GTM_ID = process.env.NEXT_PUBLIC_GTM_ID ?? "GTM-W465H4F7";
export const GA4_MEASUREMENT_ID =
  process.env.NEXT_PUBLIC_GA_ID ?? "G-11DHLHNSE7";
export const GOOGLE_SITE_VERIFICATION =
  process.env.NEXT_PUBLIC_GSC_TOKEN ?? "";

/** Standard GTM bootstrap (mirrors the previous live site). */
export function gtmBootstrap(containerId: string): string {
  return `(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src='https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode.insertBefore(j,f);})(window,document,'script','dataLayer','${containerId}');`;
}
