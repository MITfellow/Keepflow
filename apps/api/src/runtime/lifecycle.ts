/**
 * Run lifecycle state machine (spec §5, pure):
 * queued → starting → running ⇄ waiting_approval →
 * completed | failed | stopped; queued → stopped | expired.
 * Terminal states are immutable; anything not listed is rejected.
 */
export const RUN_STATES = [
  "queued",
  "starting",
  "running",
  "waiting_approval",
  "completed",
  "failed",
  "stopped",
  "expired",
] as const;

export type RunState = (typeof RUN_STATES)[number];

export const TERMINAL_STATES: readonly RunState[] = ["completed", "failed", "stopped", "expired"];

export const ALLOWED_RUN_TRANSITIONS: Record<RunState, readonly RunState[]> = {
  queued: ["starting", "stopped", "expired"],
  starting: ["running", "failed", "stopped"],
  running: ["waiting_approval", "completed", "failed", "stopped"],
  waiting_approval: ["running", "failed", "stopped"],
  completed: [],
  failed: [],
  stopped: [],
  expired: [],
};

export class RunTransitionError extends Error {
  readonly code = "invalid_transition" as const;
  constructor(
    readonly from: string,
    readonly to: string,
  ) {
    super(`Cannot transition run from ${from} to ${to}.`);
    this.name = "RunTransitionError";
  }
}

export function canRunTransition(from: string, to: string): boolean {
  if (!(RUN_STATES as readonly string[]).includes(from)) return false;
  if (!(RUN_STATES as readonly string[]).includes(to)) return false;
  return ALLOWED_RUN_TRANSITIONS[from as RunState].includes(to as RunState);
}

export function assertRunTransition(from: string, to: string): void {
  if (!canRunTransition(from, to)) throw new RunTransitionError(from, to);
}

export function isTerminal(state: string): boolean {
  return (TERMINAL_STATES as readonly string[]).includes(state);
}
