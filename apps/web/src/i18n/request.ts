import { getRequestConfig } from "next-intl/server";
import { cookies } from "next/headers";

const SUPPORTED = ["en", "hi"] as const;
export type Locale = (typeof SUPPORTED)[number];

export default getRequestConfig(async () => {
  const store = await cookies();
  const pref = store.get("locale")?.value;
  const locale: Locale = (SUPPORTED as readonly string[]).includes(pref ?? "")
    ? (pref as Locale)
    : "en";

  return {
    locale,
    messages: (await import(`../messages/${locale}.json`)).default,
  };
});
