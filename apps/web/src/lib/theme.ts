"use client";

import { useCallback, useEffect, useState } from "react";

export type ThemePreference = "light" | "dark" | "system";

const STORAGE_KEY = "agentstore-theme";

export function resolveDark(pref: ThemePreference): boolean {
  if (pref === "dark") return true;
  if (pref === "light") return false;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

/** Runs before first paint (inlined in layout <head>) to avoid a theme flash. */
export const themeInitScript = `(function(){try{var p=localStorage.getItem("${STORAGE_KEY}")||"system";var d=p==="dark"||(p!=="light"&&window.matchMedia("(prefers-color-scheme: dark)").matches);document.documentElement.classList.toggle("dark",d);}catch(e){}})();`;

export function useTheme(): {
  pref: ThemePreference;
  setPref: (p: ThemePreference) => void;
  isDark: boolean;
} {
  const [pref, setPrefState] = useState<ThemePreference>("system");
  const [isDark, setIsDark] = useState(false);

  useEffect(() => {
    const stored = (localStorage.getItem(STORAGE_KEY) as ThemePreference | null) ?? "system";
    setPrefState(stored);
    setIsDark(resolveDark(stored));

    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => {
      if ((localStorage.getItem(STORAGE_KEY) ?? "system") === "system") {
        setIsDark(mq.matches);
      }
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const setPref = useCallback((p: ThemePreference) => {
    localStorage.setItem(STORAGE_KEY, p);
    setPrefState(p);
    setIsDark(resolveDark(p));
    document.documentElement.classList.toggle("dark", resolveDark(p));
  }, []);

  return { pref, setPref, isDark };
}
