/**
 * Agent-version lifecycle (M2): pure transition table.
 * Content freezes once submitted; published versions are immutable and
 * can only be suspended/archived (never edited or rebuilt in place).
 */
// @ts-nocheck

export const VERSION_STATES = [
  "draft",
  "submitted",
  "changes_requested",
  "rejected",
  "published",
  "suspended",
  "archived",
] as const;

export type VersionState = (typeof VERSION_STATES)[number];

export const ALLOWED_TRANSITIONS: Record<VersionState, readonly VersionState[]> = {
  draft: ["submitted"],
  submitted: ["published", "changes_requested", "rejected"],
  changes_requested: ["submitted", "draft"],
  rejected: [],
  published: ["suspended", "archived"],
  suspended: ["published", "archived"],
  archived: [],
};

export class LifecycleError extends Error {
  readonly code = "invalid_transition" as const;
  constructor(
    readonly from: string,
    readonly to: string,
  ) {
    super(`Cannot transition version from ${from} to ${to}.`);
    this.name = "LifecycleError";
  }
}

/** States where manifest content may still be edited by the publisher. */
export const EDITABLE_STATES: readonly VersionState[] = ["draft", "changes_requested"];

export function canTransition(from: string, to: string): boolean {
  if (!(VERSION_STATES as readonly string[]).includes(from)) return false;
  if (!(VERSION_STATES as readonly string[]).includes(to)) return false;
  return ALLOWED_TRANSITIONS[from as VersionState].includes(to as VersionState);
}

export function assertTransition(from: string, to: string): void {
  if (!canTransition(from, to)) throw new LifecycleError(from, to);
}

export class ImmutableVersionError extends Error {
  readonly code = "version_immutable" as const;
  constructor(state: string) {
    super(`Version in state ${state} cannot be modified. Published versions are immutable.`);
    this.name = "ImmutableVersionError";
  }
}

export function assertEditable(state: string): void {
  if (!(EDITABLE_STATES as readonly string[]).includes(state)) {
    throw new ImmutableVersionError(state);
  }
}
