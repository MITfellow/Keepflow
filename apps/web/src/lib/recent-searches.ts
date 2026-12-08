import { create } from "zustand";

/** Recent searches (UI state, brief §11) persisted to localStorage. */
interface RecentState {
  queries: string[];
  add: (q: string) => void;
  remove: (q: string) => void;
  clear: () => void;
}

const KEY = "agentstore-recents";

function load(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export const useRecentSearches = create<RecentState>()((set, get) => ({
  queries: typeof window === "undefined" ? [] : load(),
  add: (q) => {
    const trimmed = q.trim();
    if (!trimmed) return;
    const next = [trimmed, ...get().queries.filter((x) => x !== trimmed)].slice(0, 8);
    set({ queries: next });
    try {
      window.localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      /* storage unavailable */
    }
  },
  remove: (q) => {
    const next = get().queries.filter((x) => x !== q);
    set({ queries: next });
    try {
      window.localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      /* storage unavailable */
    }
  },
  clear: () => {
    set({ queries: [] });
    try {
      window.localStorage.removeItem(KEY);
    } catch {
      /* storage unavailable */
    }
  },
}));
