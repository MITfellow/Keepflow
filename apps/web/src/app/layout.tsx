import type { Metadata } from "next";
import { NextIntlClientProvider } from "next-intl";
import { getLocale, getMessages } from "next-intl/server";
import { APP_NAME } from "@/lib/config";
import { themeInitScript } from "@/lib/theme";
import { QueryProvider } from "@/lib/QueryProvider";
import { MockProvider } from "@/mocks/MockProvider";
import { AppShell } from "@/components/shell/AppShell";
import { ToastProvider, TooltipProvider } from "@/components/ui/Feedback";
import "@/design/globals.css";

export const metadata: Metadata = {
  title: APP_NAME,
  description: "An app store for AI agents you can trust.",
  icons: { icon: "/logo.png", apple: "/logo.png" },
  openGraph: {
    title: APP_NAME,
    description: "An app store for AI agents you can trust.",
    images: ["/logo.png"],
    type: "website",
  },
  twitter: {
    card: "summary",
    title: APP_NAME,
    description: "An app store for AI agents you can trust.",
    images: ["/logo.png"],
  },
};

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const locale = await getLocale();
  const messages = await getMessages();

  return (
    <html lang={locale} suppressHydrationWarning>
      <head>
        {/* Sets .dark before first paint — no theme flash */}
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
      </head>
      <body>
        <MockProvider>
          <NextIntlClientProvider locale={locale} messages={messages}>
            <QueryProvider>
              <TooltipProvider>
                <ToastProvider>
                  <AppShell>
                    <main id="main" tabIndex={-1} className="outline-none">
                      {children}
                    </main>
                  </AppShell>
                </ToastProvider>
              </TooltipProvider>
            </QueryProvider>
          </NextIntlClientProvider>
        </MockProvider>
      </body>
    </html>
  );
}
