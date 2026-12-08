import { getRequestConfig } from "next-intl/server";

/**
 * Locale config. English only per owner direction (2026-12-08):
 * Hindi was dropped ("we not need") — all UI strings live in
 * messages/en.json behind next-intl so a second locale can return
 * later without component changes.
 */
export default getRequestConfig(async () => {
  return {
    locale: "en",
    messages: (await import("../messages/en.json")).default,
  };
});
