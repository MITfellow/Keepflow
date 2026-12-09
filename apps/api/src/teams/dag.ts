/**
 * Team DAG validation (M11, pure): a team definition is a directed
 * acyclic graph of agent members with handoffs. Validation makes
 * cycles, unbounded fan-out/depth, unknown members, and negative
 * budgets impossible to represent in stored data. Property tests
 * assert: accepted graph ⇒ topological order exists within bounds.
 */

export interface TeamMemberDef {
  agentSlug: string;
  role: string;
  versionConstraint?: string;
}

export interface TeamEdgeDef {
  from: string;
  to: string;
  handoff: string | { inputSchema?: unknown; outputSchema?: unknown };
}

export interface TeamLimits {
  maxNodes?: number;
  maxDepth?: number;
  maxFanOut?: number;
  wallSeconds?: number;
}

export interface TeamDef {
  slug: string;
  name: string;
  summary: string;
  members: TeamMemberDef[];
  edges: TeamEdgeDef[];
  budgetMinor?: number;
  limits?: TeamLimits;
}

export interface TeamValidationIssue {
  code: string;
  path: string;
  message: string;
}

export class TeamValidationError extends Error {
  readonly code = "team_invalid" as const;
  constructor(readonly issues: TeamValidationIssue[]) {
    super(`Team rejected: ${issues.map((i) => `${i.path}: ${i.code}`).join(", ")}`);
    this.name = "TeamValidationError";
  }
}

export const DEFAULT_LIMITS = {
  maxNodes: 10,
  maxDepth: 5,
  maxFanOut: 3,
  wallSeconds: 600,
} as const;

const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** Kahn topological sort; returns order or null when a cycle exists. */
export function topoSort(def: Pick<TeamDef, "members" | "edges">): string[] | null {
  const indegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const m of def.members) {
    indegree.set(m.agentSlug, 0);
    adj.set(m.agentSlug, []);
  }
  for (const e of def.edges) {
    adj.get(e.from)?.push(e.to);
    indegree.set(e.to, (indegree.get(e.to) ?? 0) + 1);
  }
  const queue: string[] = [];
  for (const [slug, deg] of indegree) if (deg === 0) queue.push(slug);
  const order: string[] = [];
  while (queue.length > 0) {
    const node = queue.shift() as string;
    order.push(node);
    for (const next of adj.get(node) ?? []) {
      const d = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, d);
      if (d === 0) queue.push(next);
    }
  }
  return order.length === def.members.length ? order : null;
}

/** Longest path length (edges) in a DAG given topo order; -1 if cyclic. */
export function depthOf(def: Pick<TeamDef, "members" | "edges">): number {
  const order = topoSort(def);
  if (!order) return -1;
  const depth = new Map<string, number>(def.members.map((m) => [m.agentSlug, 0]));
  for (const node of order) {
    for (const e of def.edges) {
      if (e.from === node) {
        depth.set(e.to, Math.max(depth.get(e.to) ?? 0, (depth.get(node) ?? 0) + 1));
      }
    }
  }
  return Math.max(0, ...depth.values());
}

function schemaCompatible(fromOut: unknown, toIn: unknown): boolean {
  if (!fromOut && !toIn) return true;
  if (!fromOut || !toIn) return true; // one-sided declaration: nothing to contradict
  if (typeof fromOut !== "object" || typeof toIn !== "object") return true;
  const a = fromOut as { type?: string; properties?: Record<string, unknown> };
  const b = toIn as { type?: string; required?: string[] };
  if (a.type && b.type && a.type !== b.type) return false;
  const props = a.properties;
  if (Array.isArray(b.required) && props) {
    return b.required.every((key) => key in props);
  }
  return true;
}

export function validateTeam(raw: unknown): TeamDef {
  const issues: TeamValidationIssue[] = [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new TeamValidationError([{ code: "schema_invalid", path: "$", message: "Team definition must be an object." }]);
  }
  const def = raw as TeamDef;
  const limits = { ...DEFAULT_LIMITS, ...(def.limits ?? {}) };

  if (!SLUG_RE.test(def.slug ?? "")) {
    issues.push({ code: "slug_invalid", path: "slug", message: "Team slug must be lowercase hyphenated." });
  }
  if (!def.name || def.name.trim().length === 0) {
    issues.push({ code: "schema_invalid", path: "name", message: "Team name is required." });
  }
  if (!def.summary || def.summary.trim().length === 0) {
    issues.push({ code: "schema_invalid", path: "summary", message: "Team summary is required." });
  }
  if (!Array.isArray(def.members) || def.members.length === 0) {
    issues.push({ code: "members_empty", path: "members", message: "A team needs at least one member agent." });
  }
  const slugs = new Set<string>();
  for (const m of def.members ?? []) {
    if (!SLUG_RE.test(m.agentSlug ?? "")) {
      issues.push({ code: "member_slug_invalid", path: "members", message: `Invalid member slug "${m.agentSlug}".` });
    }
    if (slugs.has(m.agentSlug)) {
      issues.push({ code: "member_duplicate", path: "members", message: `Duplicate member ${m.agentSlug}.` });
    }
    slugs.add(m.agentSlug);
    if (!m.role || m.role.trim().length === 0) {
      issues.push({ code: "schema_invalid", path: "members", message: "Every member needs a role." });
    }
  }
  if ((def.members?.length ?? 0) > limits.maxNodes) {
    issues.push({ code: "too_many_nodes", path: "members", message: `At most ${limits.maxNodes} members allowed.` });
  }

  const edges = def.edges ?? [];
  if (!Array.isArray(edges)) {
    issues.push({ code: "schema_invalid", path: "edges", message: "edges must be an array." });
  }
  const outDegree = new Map<string, number>();
  for (const e of edges) {
    if (!slugs.has(e.from) || !slugs.has(e.to)) {
      issues.push({ code: "edge_unknown_member", path: "edges", message: `Edge ${e.from} -> ${e.to} references an unknown member.` });
      continue;
    }
    if (e.from === e.to) {
      issues.push({ code: "edge_self_loop", path: "edges", message: `Self-loop on ${e.from} is a cycle.` });
    }
    outDegree.set(e.from, (outDegree.get(e.from) ?? 0) + 1);
    if (typeof e.handoff === "object" && e.handoff !== null) {
      const h = e.handoff as { inputSchema?: unknown; outputSchema?: unknown };
      // Compatibility is checked between consecutive edges sharing a node
      // in validateTeamPairwise below via the member's declared schemas —
      // here we only enforce declared shapes are objects when present.
      if (h.inputSchema !== undefined && (typeof h.inputSchema !== "object" || h.inputSchema === null)) {
        issues.push({ code: "handoff_schema_invalid", path: "edges", message: "handoff.inputSchema must be an object." });
      }
    }
  }
  for (const [slug, deg] of outDegree) {
    if (deg > limits.maxFanOut) {
      issues.push({ code: "fan_out_exceeded", path: "edges", message: `${slug} fans out to ${deg} members (max ${limits.maxFanOut}).` });
    }
  }

  // Handoff compatibility along chains: edge A's outputSchema vs edge
  // B's inputSchema where A.to === B.from.
  for (const a of edges) {
    for (const b of edges) {
      if (a.to === b.from && typeof a.handoff === "object" && typeof b.handoff === "object") {
        const ah = a.handoff as { outputSchema?: unknown };
        const bh = b.handoff as { inputSchema?: unknown };
        if (!schemaCompatible(ah.outputSchema, bh.inputSchema)) {
          issues.push({
            code: "handoff_incompatible",
            path: "edges",
            message: `Handoff ${a.from}->${a.to} output is incompatible with ${b.to} input.`,
          });
        }
      }
    }
  }

  if (issues.length === 0) {
    if (!topoSort(def)) {
      issues.push({ code: "cycle_detected", path: "edges", message: "Team graph contains a cycle; teams must be acyclic." });
    } else if (depthOf(def) > limits.maxDepth) {
      issues.push({ code: "depth_exceeded", path: "edges", message: `Team depth exceeds max ${limits.maxDepth}.` });
    }
  }

  if (def.budgetMinor !== undefined && (!Number.isInteger(def.budgetMinor) || def.budgetMinor < 0)) {
    issues.push({ code: "budget_invalid", path: "budgetMinor", message: "budgetMinor must be a non-negative integer (minor units)." });
  }
  if (limits.wallSeconds !== undefined && (!(limits.wallSeconds > 0) || limits.wallSeconds > 3600)) {
    issues.push({ code: "limits_invalid", path: "limits.wallSeconds", message: "wallSeconds must be 1..3600." });
  }

  if (issues.length > 0) throw new TeamValidationError(issues);
  return { ...def, edges, limits };
}
