import { create } from "zustand";

/**
 * Compare tray (brief §9.6): up to three agents, persists across pages
 * until cleared. UI state in zustand (brief §11).
 */
interface CompareState {
  slugs: string[];
  add: (slug: string) => void;
  remove: (slug: string) => void;
  clear: () => void;
  has: (slug: string) => boolean;
}

export const useCompareStore = create<CompareState>()((set, get) => ({
  slugs: [],
  add: (slug) =>
    set((s) => (s.slugs.includes(slug) || s.slugs.length >= 3 ? s : { slugs: [...s.slugs, slug] })),
  remove: (slug) => set((s) => ({ slugs: s.slugs.filter((x) => x !== slug) })),
  clear: () => set({ slugs: [] }),
  has: (slug) => get().slugs.includes(slug),
}));
