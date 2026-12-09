import { and, eq, inArray } from "drizzle-orm";
import type { Review } from "@agentstore/contracts";
import type { Db } from "../db/client.js";
import {
  agents,
  reviews,
  reviewVotes,
  runs,
  users,
  workspaceMembers,
} from "../db/schema.js";

/**
 * Reviews service (M10): upsert-per-user reviews, helpful-vote toggles,
 * verified-run badges computed from logged completed runs. Public list
 * sortings mirror the web UI.
 */

export class ReviewError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ReviewError";
  }
}

/** Workspaces the user belongs to (for verified-run checks). */
async function userWorkspaceIds(db: Db, userId: string | null): Promise<string[]> {
  if (!userId) return [];
  const rows = await db
    .select({ workspaceId: workspaceMembers.workspaceId })
    .from(workspaceMembers)
    .where(eq(workspaceMembers.userId, userId));
  return rows.map((r) => r.workspaceId);
}

async function hasVerifiedRun(db: Db, userId: string | null, agentSlug: string): Promise<boolean> {
  if (!userId) return false;
  const wsIds = await userWorkspaceIds(db, userId);
  if (wsIds.length === 0) return false;
  const rows = await db
    .select()
    .from(runs)
    .where(inArray(runs.workspaceId, wsIds));
  return rows.some((r) => {
    const input = (r.input ?? {}) as { agentSlug?: string };
    return input.agentSlug === agentSlug && r.status === "completed";
  });
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? "")
    .join("") || "?";
}

async function toContract(
  db: Db,
  row: typeof reviews.$inferSelect,
  agentSlug: string,
  viewerUserId: string | null,
): Promise<Review> {
  const authorRows = await db.select({ name: users.name }).from(users).where(eq(users.id, row.userId));
  const voteRows = await db.select().from(reviewVotes).where(eq(reviewVotes.reviewId, row.id));
  const mine = viewerUserId ? voteRows.some((v) => v.userId === viewerUserId) : false;
  const runRows = await db
    .select()
    .from(runs)
    .where(inArray(runs.workspaceId, await userWorkspaceIds(db, row.userId)));
  const verifiedRun = runRows.some((r) => {
    const input = (r.input ?? {}) as { agentSlug?: string };
    return input.agentSlug === agentSlug && r.status === "completed";
  });
  const name = authorRows[0]?.name ?? "Anonymous";
  return {
    id: row.id,
    agentSlug,
    authorName: name,
    authorInitials: initials(name),
    stars: row.stars,
    title: row.title,
    body: row.body,
    tags: (row.tags as string[]) ?? [],
    verifiedRun,
    helpfulCount: voteRows.length,
    votedHelpful: mine,
    createdAt: row.createdAt.toISOString(),
    publisherResponse: row.publisherResponse ?? null,
  };
}

export async function listReviews(
  db: Db,
  agentSlug: string,
  sort = "most_helpful",
  viewerUserId: string | null = null,
): Promise<Review[]> {
  const agentRows = await db.select({ id: agents.id }).from(agents).where(eq(agents.slug, agentSlug));
  const agent = agentRows[0];
  if (!agent) return [];
  const rows = await db.select().from(reviews).where(eq(reviews.agentId, agent.id));
  const contracts = await Promise.all(rows.map((r) => toContract(db, r, agentSlug, viewerUserId)));
  const byDate = (a: Review, b: Review) => b.createdAt.localeCompare(a.createdAt);
  switch (sort) {
    case "newest":
      return contracts.sort(byDate);
    case "highest":
      return contracts.sort((a, b) => b.stars - a.stars || byDate(a, b));
    case "lowest":
      return contracts.sort((a, b) => a.stars - b.stars || byDate(a, b));
    default: // most_helpful
      return contracts.sort((a, b) => b.helpfulCount - a.helpfulCount || byDate(a, b));
  }
}

export async function upsertReview(
  db: Db,
  input: {
    agentSlug: string;
    userId: string;
    stars: number;
    title: string;
    body: string;
    tags?: string[];
  },
): Promise<Review> {
  if (!Number.isInteger(input.stars) || input.stars < 1 || input.stars > 5) {
    throw new ReviewError("validation_error", "stars must be an integer 1–5.");
  }
  const agentRows = await db.select({ id: agents.id }).from(agents).where(eq(agents.slug, input.agentSlug));
  const agent = agentRows[0];
  if (!agent) throw new ReviewError("not_found", "Agent not found.");

  const existing = await db
    .select()
    .from(reviews)
    .where(and(eq(reviews.agentId, agent.id), eq(reviews.userId, input.userId)));
  let row = existing[0];
  if (row) {
    const updated = await db
      .update(reviews)
      .set({
        stars: input.stars,
        title: input.title,
        body: input.body,
        tags: input.tags ?? [],
        updatedAt: new Date(),
      })
      .where(eq(reviews.id, row.id))
      .returning();
    row = updated[0] ?? row;
  } else {
    const inserted = await db
      .insert(reviews)
      .values({
        agentId: agent.id,
        userId: input.userId,
        stars: input.stars,
        title: input.title,
        body: input.body,
        tags: input.tags ?? [],
      })
      .returning();
    row = inserted[0];
  }
  if (!row) throw new Error("review upsert returned nothing");
  return toContract(db, row, input.agentSlug, input.userId);
}

export async function toggleVote(
  db: Db,
  input: { reviewId: string; userId: string },
): Promise<{ votedHelpful: boolean; helpfulCount: number }> {
  const rows = await db.select().from(reviews).where(eq(reviews.id, input.reviewId));
  if (!rows[0]) throw new ReviewError("not_found", "Review not found.");

  const existing = await db
    .select()
    .from(reviewVotes)
    .where(and(eq(reviewVotes.reviewId, input.reviewId), eq(reviewVotes.userId, input.userId)));
  let voted: boolean;
  if (existing[0]) {
    await db.delete(reviewVotes).where(eq(reviewVotes.id, existing[0].id));
    voted = false;
  } else {
    await db.insert(reviewVotes).values({ reviewId: input.reviewId, userId: input.userId });
    voted = true;
  }
  const all = await db.select().from(reviewVotes).where(eq(reviewVotes.reviewId, input.reviewId));
  return { votedHelpful: voted, helpfulCount: all.length };
}

export { hasVerifiedRun };
