"use client";

import * as React from "react";
import { api } from "./api/client";
import type { RunEvent } from "./api/contract";
import { initialRunState, reduceRunEvent, type RunState } from "./run-reducer";

/**
 * Plays a scripted run stream into the reducer (brief §11). Pauses at
 * approval.requested until the person decides; resumes with
 * approval.resolved. Stop cancels and records run.stopped.
 */
export function useRunPlayback(runId: string | null) {
  const [state, setState] = React.useState<RunState>(initialRunState);
  /** Raw events played so far (incl. types the reducer ignores, e.g.
   *  ui.render) — the Run Console S-UI derives hints from this. */
  const [rawEvents, setRawEvents] = React.useState<unknown[]>([]);
  const [loaded, setLoaded] = React.useState(false);
  const timers = React.useRef<Array<ReturnType<typeof setTimeout>>>([]);
  const queue = React.useRef<Array<{ delayMs: number; event: RunEvent }>>([]);
  const waitingApprovalId = React.useRef<string | null>(null);
  const stopped = React.useRef(false);

  React.useEffect(() => {
    if (!runId) return;
    let cancelled = false;
    stopped.current = false;
    setState(initialRunState);
    setRawEvents([]);
    setLoaded(false);
    timers.current.forEach(clearTimeout);
    timers.current = [];

    const playNext = () => {
      if (cancelled || stopped.current) return;
      const next = queue.current.shift();
      if (!next) return;
      const timer = setTimeout(() => {
        setRawEvents((prev) => [...prev, next.event]);
        setState((s) => {
          const ns = reduceRunEvent(s, next.event);
          if (next.event.type === "approval.requested") {
            waitingApprovalId.current = next.event.approvalId;
            return ns;
          }
          return ns;
        });
        if (next.event.type !== "approval.requested") playNext();
      }, next.delayMs);
      timers.current.push(timer);
    };

    api
      .runScript(runId)
      .then((script) => {
        if (cancelled) return;
        queue.current = script.events as unknown as Array<{ delayMs: number; event: RunEvent }>;
        setLoaded(true);
        playNext();
      })
      .catch(() => {
        if (!cancelled) setLoaded(true);
      });

    return () => {
      cancelled = true;
      timers.current.forEach(clearTimeout);
      timers.current = [];
    };
  }, [runId]);

  const decide = React.useCallback(
    (decision: "approved" | "edited" | "denied") => {
      const approvalId = waitingApprovalId.current;
      if (!approvalId || !runId) return;
      waitingApprovalId.current = null;
      // Best-effort server record (mock persists; real backend audits).
      void api.decideApproval(approvalId, decision).catch(() => undefined);
      setState((s) =>
        reduceRunEvent(s, {
          type: "approval.resolved",
          runId,
          at: Date.now(),
          approvalId,
          decision,
        }),
      );
      // Resume playback only when the action was approved/edited. A denial
      // means the run should not continue executing queued steps.
      if (decision !== "denied") {
        const resume = () => {
          const next = queue.current.shift();
          if (!next || stopped.current) return;
          const timer = setTimeout(() => {
            setRawEvents((prev) => [...prev, next.event]);
            setState((s) => reduceRunEvent(s, next.event));
            if (next.event.type === "run.completed" || next.event.type === "run.failed") return;
            resume();
          }, next.delayMs);
          timers.current.push(timer);
        };
        const t = setTimeout(resume, 250);
        timers.current.push(t);
      }
    },
    [runId],
  );

  const stop = React.useCallback(() => {
    stopped.current = true;
    timers.current.forEach(clearTimeout);
    timers.current = [];
    queue.current = [];
    setState((s) => (s.runId ? reduceRunEvent(s, { type: "run.stopped", runId: s.runId, at: Date.now() }) : s));
  }, []);

  return { state, loaded, decide, stop, rawEvents };
}
