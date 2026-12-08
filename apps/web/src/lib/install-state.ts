import { create } from "zustand";

/**
 * Single source of truth for every AddButton on the page (brief §11).
 * Keyed by agent id; mutations arrive from TanStack Query hooks at P2+.
 */
export type InstallStatus =
  | { status: "idle" }
  | { status: "provisioning"; progress: number }
  | { status: "paused"; progress: number }
  | { status: "ready" }
  | { status: "update" }
  | { status: "error"; reason: string };

interface InstallStore {
  byAgent: Record<string, InstallStatus>;
  set: (agentId: string, state: InstallStatus) => void;
  clear: (agentId: string) => void;
}

export const useInstallStore = create<InstallStore>()((set) => ({
  byAgent: {},
  set: (agentId, state) =>
    set((s) => ({ byAgent: { ...s.byAgent, [agentId]: state } })),
  clear: (agentId) =>
    set((s) => {
      const next = { ...s.byAgent };
      delete next[agentId];
      return { byAgent: next };
    }),
}));

const IDLE: InstallStatus = { status: "idle" };

/** Read one agent's install state; idle by default. */
export function useAgentInstallState(agentId: string): InstallStatus {
  return useInstallStore((s) => s.byAgent[agentId] ?? IDLE);
}
