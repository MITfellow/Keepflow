/**
 * Mock database: seeded fixtures in memory, user mutations persisted to
 * localStorage so they survive a refresh (brief §11). Lives only in
 * src/mocks. The UI never sees whether data is real or mocked.
 */
import type {
  Approval,
  Installation,
  Review,
  RunSummary,
  Subscription,
} from "@/lib/api/contract";
import { generateSeed, type SeedData } from "./seed";

export interface UserState {
  installed: Installation[];
  wishlist: string[];
  connections: Record<string, "connected" | "expired" | "revoked">;
  addedReviews: Review[];
  helpfulVotes: string[];
  runs: RunSummary[];
  approvals: Approval[];
  trialUsed: Record<string, number>;
  subscriptions: Subscription[];
}

const STORAGE_KEY = "agentstore-mock-v3";
const MODE_KEY = "agentstore-mock-mode";

export type MockMode = "normal" | "slow" | "failing" | "offline";

export function getMockMode(): MockMode {
  if (typeof window === "undefined") return "normal";
  const v = window.localStorage.getItem(MODE_KEY);
  return v === "slow" || v === "failing" || v === "offline" ? v : "normal";
}
export function setMockMode(mode: MockMode): void {
  window.localStorage.setItem(MODE_KEY, mode);
}

function defaultUserState(data: SeedData): UserState {
  const installed: Installation[] = data.installedSlugs.map((slug, i) => {
    const agent = data.agents.find((a) => a.slug === slug);
    return {
      id: `inst-seed-${i + 1}`,
      agentSlug: slug,
      agentName: agent?.name ?? slug,
      version: agent?.version ?? "1.0.0",
      state: i === 1 ? "paused" : "active",
      approvalMode: "ask_risky",
      spendCapMinor: 500,
      schedule: null,
      updateAvailable: i === 0,
      newScopes: i === 0 ? ["mail:send"] : undefined,
    };
  });
  return {
    installed,
    wishlist: [...data.wishlistSlugs],
    connections: {},
    addedReviews: [],
    helpfulVotes: [],
    runs: [...data.seededRuns],
    approvals: [
      {
        id: "appr-seed-1",
        runId: "run-seed-1",
        agentSlug: data.seededRuns[0]?.agentSlug ?? "",
        title: "Send the summary email?",
        preview: "Here is the summary you asked for.",
        details: { To: "you@example.com", Via: "Mailbox" },
        risk: "medium",
        expiresAt: new Date(Date.now() + 14 * 60000).toISOString(),
        state: "pending",
      },
    ],
    trialUsed: {},
    subscriptions: [
      {
        id: "sub-expired-1",
        planId: "plus",
        planName: "AgentStore Plus",
        priceMinor: 1200,
        currency: "USD",
        state: "expired",
        renewsAt: null,
        cancelAt: "2026-10-08T00:00:00.000Z",
      },
    ],
  };
}

class MockDb {
  data: SeedData;
  user: UserState;

  constructor() {
    this.data = generateSeed();
    this.user = defaultUserState(this.data);
    if (typeof window !== "undefined") {
      try {
        const raw = window.localStorage.getItem(STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw) as Partial<UserState>;
          this.user = { ...this.user, ...parsed };
        }
      } catch {
        /* corrupted storage — fall back to seeded defaults */
      }
    }
  }

  save(): void {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(this.user));
    } catch {
      /* storage full/blocked — mock keeps working in memory */
    }
  }

  agentBySlug(slug: string) {
    return this.data.agents.find((a) => a.slug === slug);
  }
  teamBySlug(slug: string) {
    return this.data.teams.find((t) => t.slug === slug);
  }
  toolBySlug(slug: string) {
    return this.data.tools.find((t) => t.slug === slug);
  }
  publisherBySlug(slug: string) {
    return this.data.publishers.find((p) => p.slug === slug);
  }
  storyBySlug(slug: string) {
    return this.data.stories.find((s) => s.slug === slug);
  }
  reviewsFor(slug: string): Review[] {
    const added = this.user.addedReviews.filter((r) => r.agentSlug === slug);
    const seeded = this.data.reviews.filter((r) => r.agentSlug === slug);
    return [...added, ...seeded].map((r) => ({
      ...r,
      votedHelpful: this.user.helpfulVotes.includes(r.id),
      helpfulCount: r.helpfulCount + (this.user.helpfulVotes.includes(r.id) ? 1 : 0),
    }));
  }
}

let singleton: MockDb | null = null;
export function getDb(): MockDb {
  if (!singleton) singleton = new MockDb();
  return singleton;
}
