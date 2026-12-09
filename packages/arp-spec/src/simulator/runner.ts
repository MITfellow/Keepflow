/**
 * Golden scenario runner (M1 self-consistency). Executes a JSON scenario
 * ({id,title,config?,steps,final?}) against ScriptedHost + ScriptedAgent
 * and throws on the first violated expectation. Steps are compact:
 *   {from:"agent",method,params?,idempotency_key?,labels?,step_path?,seq?,expect?}
 *   {from:"host",method,params?,expect?}   (host-built request/notification)
 *   {from:"host",action:"advanceClock"|"resolveApproval"|"provideInput"|
 *     "deliverSignal"|"completeChild"|"childReserve"|"childSpend"|
 *     "childArtifactGet"|"crash"|"restartAgent"|"resetSession"|
 *     "sendStreamChunk"|"endStream"|"creditStream"|"hostCancel"|
 *     "forceKill", ..., expect?}
 *   {from:"agent",frame:"oversize"|"invalidJson"|"zeroLength"|"truncated",expect?}
 * Captured ids (stream_id, approval_id, timer_id, wait_id, child_run_id,
 * reservation_id, handle_id, new_run_id, ...) are substituted into later
 * steps/expectations via "$field" exact-string templates.
 */
import { FrameDecoder, FrameError, DEFAULT_MAX_FRAME_BYTES } from "./framing.js";
import { ScriptedAgent } from "./agent.js";
import { HostError, ScriptedHost, type HostConfig } from "./host.js";
import { ManualClock, asRecord, deepClone, type ArpMessage } from "./types.js";

export interface GoldenExpect {
  status?: "ok" | "error";
  code?: string;
  subcode?: string;
  retryable?: boolean;
  messageContains?: string;
  resultContains?: Record<string, unknown>;
  resultNotHas?: string[];
  frameError?: string;
  closed?: boolean;
  ready?: boolean;
  terminated?: boolean;
  historyKinds?: string[];
  historyLength?: number;
  sideEffects?: Record<string, number>;
  toolExecutions?: Record<string, number>;
  modelCallCount?: number;
  credits?: { chunksRemaining?: number; bytesRemaining?: number };
  streamStatus?: string;
  streamErrorCode?: string;
  deduped?: boolean;
  firedTimerIds?: string[];
  waitCancelledIds?: string[];
  state?: Record<string, unknown>;
  noValueInResult?: boolean;
}

export interface GoldenStep {
  from?: string;
  to?: string;
  method?: string;
  params?: Record<string, unknown>;
  idempotency_key?: string;
  labels?: string[];
  step_path?: string;
  seq?: number;
  action?: string;
  frame?: string;
  // action args (loose, scenario-defined)
  ms?: number;
  approval_id?: string;
  decision?: string;
  reason?: string;
  input_id?: string;
  value?: unknown;
  signal_name?: string;
  payload?: unknown;
  sender_run_id?: string;
  signal_id?: string;
  child_run_id?: string;
  outcome?: string;
  output?: unknown;
  amount_minor?: number;
  artifact_id?: string;
  stream_id?: string;
  data?: unknown;
  chunk_credits?: number;
  byte_credits?: number;
  grace_deadline?: string;
  force_kill_deadline?: string;
  expect?: GoldenExpect;
  [key: string]: unknown;
}

export interface GoldenScenario {
  id: string;
  title: string;
  config?: HostConfig & { agent?: ConstructorParameters<typeof ScriptedAgent>[0] };
  steps: GoldenStep[];
  final?: GoldenExpect;
}

export interface GoldenRunResult {
  id: string;
  historyKinds: string[];
  checks: number;
}

function isRecordValue(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function subsetMatch(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false;
    return expected.every((e, i) => subsetMatch(actual[i], e));
  }
  if (isRecordValue(expected)) {
    if (!isRecordValue(actual)) return false;
    return Object.entries(expected).every(([k, v]) => subsetMatch(actual[k], v));
  }
  return actual === expected;
}

function template(value: unknown, vars: Map<string, unknown>): unknown {
  if (typeof value === "string") {
    if (vars.has(value.slice(1)) && value.startsWith("$")) return vars.get(value.slice(1));
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => template(v, vars));
  if (isRecordValue(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = template(v, vars);
    return out;
  }
  return value;
}

function captureVars(source: unknown, vars: Map<string, unknown>): void {
  if (!isRecordValue(source)) return;
  for (const key of ["stream_id", "approval_id", "timer_id", "wait_id", "step_id", "child_run_id", "reservation_id", "handle_id", "new_run_id", "input_id", "checkpoint_id", "artifact_id", "registration_id", "export_id", "notification_id", "render_id"]) {
    const v = source[key];
    if (typeof v === "string") vars.set(key, v);
  }
}

interface StepOutput {
  response: ArpMessage | null;
  notificationsToAgent: ArpMessage[];
  actionResult: unknown;
  frameErrorName: string | null;
  streamIdTouched: string | null;
}

export async function runGolden(scenario: GoldenScenario): Promise<GoldenRunResult> {
  const clockIso = "2026-12-09T12:00:00.000Z";
  const clock = new ManualClock(clockIso);
  const hostConfig: HostConfig = { ...(scenario.config ?? {}), clock };
  delete (hostConfig as Record<string, unknown>)["agent"];
  const host = new ScriptedHost(hostConfig);
  let agent = new ScriptedAgent({ clock, ...(scenario.config?.agent ?? {}) });
  const vars = new Map<string, unknown>();
  vars.set("old_run_id", host.currentRunId);
  let checks = 0;

  const assert = (cond: boolean, label: string, detail: unknown): void => {
    checks += 1;
    if (!cond) {
      throw new Error(`[${scenario.id}] ${label} FAILED — ${JSON.stringify(detail)}`);
    }
  };

  const stateProjection = (): Record<string, unknown> => {
    const childId = typeof vars.get("child_run_id") === "string" ? (vars.get("child_run_id") as string) : null;
    const child = childId !== null ? host.childRecord(childId) : undefined;
    const snap = host.budgetSnapshot();
    return {
      hostClosed: host.closed,
      ready: host.ready,
      terminated: host.isTerminated,
      runState: host.runState,
      paused: host.runState === "paused",
      sagaIncomplete: host.sagaIncomplete,
      attempt: host.currentAttempt,
      run_id: host.currentRunId,
      segment_seq: (host.successorContext()?.["segment_seq"] as number) ?? undefined,
      chain_id: (host.successorContext()?.["chain_id"] as string) ?? undefined,
      root_run_id: (host.successorContext()?.["root_run_id"] as string) ?? undefined,
      predecessor_run_id: (host.successorContext()?.["predecessor_run_id"] as string | null) ?? undefined,
      budget_total_minor: snap.total_minor,
      budget_reserved_minor: snap.reserved_minor,
      budget_spent_minor: snap.spent_minor,
      child_total_minor: child?.budget_snapshot.total_minor,
      child_spent_minor: child?.budget_snapshot.spent_minor,
      child_reserved_minor: child?.budget_snapshot.reserved_minor,
      child_status: child?.status,
      child_parent_run_id: child?.parent_run_id,
      child_root_run_id: child?.root_run_id,
      modelCallCount: host.modelCallCount,
      agentDedupedTimerCount: agent.dedupedTimerIds.length,
      agentDedupedSignalCount: agent.dedupedSignalIds.length,
      granted_capabilities: host.grantedCapabilities,
    };
  };

  const deliverToAgent = async (msg: ArpMessage, depth: number): Promise<ArpMessage[]> => {
    const outs = await agent.handle(msg);
    const reactions: ArpMessage[] = [];
    for (const out of outs) {
      if (out.method !== undefined) {
        reactions.push(...(await deliverToHost(out, depth + 1)));
      } else {
        host.handleResponse(out);
        captureVars(out.result, vars);
      }
    }
    return reactions;
  };

  const deliverToHost = async (msg: ArpMessage, depth: number): Promise<ArpMessage[]> => {
    if (depth > 12) throw new Error(`[${scenario.id}] delivery recursion bound tripped`);
    const outs = await host.handle(msg);
    const all: ArpMessage[] = [...outs];
    for (const out of outs) {
      if (out.method !== undefined) {
        all.push(...(await deliverToAgent(out, depth + 1)));
      } else {
        captureVars(out.result, vars);
        const agentOuts = await agent.handle(out);
        for (const ao of agentOuts) {
          if (ao.method !== undefined) all.push(...(await deliverToHost(ao, depth + 1)));
        }
      }
    }
    // Side-effect notifications (signal.send routing).
    for (const pending of host.drainPendingNotifications()) {
      all.push(pending);
      await deliverToAgent(pending, depth + 1);
    }
    return all;
  };

  const checkExpect = (stepLabel: string, expect: GoldenExpect | undefined, out: StepOutput): void => {
    if (expect === undefined) return;
    const exp = template(expect, vars) as GoldenExpect;
    const resp = out.response;
    const errBody = resp?.error?.data;
    if (exp.status === "ok") {
      assert(resp !== null && resp.result !== undefined, `${stepLabel} status ok`, resp ?? out.actionResult);
    }
    if (exp.status === "error") {
      assert(resp !== null && resp.error !== undefined, `${stepLabel} status error`, resp ?? out.actionResult);
    }
    if (exp.code !== undefined) {
      const actual = errBody?.code ?? (isRecordValue(out.actionResult) ? (out.actionResult["code"] as string | undefined) : undefined);
      assert(actual === exp.code, `${stepLabel} code=${exp.code}`, { actual, resp: resp?.error });
    }
    if (exp.subcode !== undefined) {
      const actual = (errBody?.details?.["subcode"] as string | undefined) ?? (isRecordValue(out.actionResult) ? ((out.actionResult["details"] as Record<string, unknown> | undefined)?.["subcode"] as string | undefined) : undefined);
      assert(actual === exp.subcode, `${stepLabel} subcode=${exp.subcode}`, { actual });
    }
    if (exp.retryable !== undefined) {
      assert(errBody?.retryable === exp.retryable, `${stepLabel} retryable=${String(exp.retryable)}`, errBody);
    }
    if (exp.messageContains !== undefined) {
      assert(errBody?.message.includes(exp.messageContains) === true, `${stepLabel} messageContains=${exp.messageContains}`, errBody?.message);
    }
    if (exp.resultContains !== undefined) {
      assert(resp?.result !== undefined && subsetMatch(resp.result, exp.resultContains), `${stepLabel} resultContains`, resp?.result);
    }
    if (exp.resultNotHas !== undefined && resp?.result !== undefined) {
      for (const k of exp.resultNotHas) assert(!(k in resp.result), `${stepLabel} resultNotHas ${k}`, resp.result);
    }
    if (exp.noValueInResult === true && resp?.result !== undefined) {
      assert(!("value" in resp.result), `${stepLabel} noValueInResult`, resp.result);
    }
    if (exp.frameError !== undefined) {
      assert(out.frameErrorName === exp.frameError, `${stepLabel} frameError=${exp.frameError}`, out.frameErrorName);
    }
    if (exp.closed !== undefined) assert(agent.closed === exp.closed || host.closed === exp.closed, `${stepLabel} closed=${String(exp.closed)}`, { hostClosed: host.closed, agentClosed: agent.closed });
    if (exp.ready !== undefined) assert(host.ready === exp.ready, `${stepLabel} ready=${String(exp.ready)}`, host.ready);
    if (exp.terminated !== undefined) assert(host.isTerminated === exp.terminated, `${stepLabel} terminated=${String(exp.terminated)}`, host.isTerminated);
    if (exp.historyKinds !== undefined) assert(JSON.stringify(host.historyKinds()) === JSON.stringify(exp.historyKinds), `${stepLabel} historyKinds`, host.historyKinds());
    if (exp.historyLength !== undefined) assert(host.history.length === exp.historyLength, `${stepLabel} historyLength=${exp.historyLength}`, host.history.length);
    if (exp.sideEffects !== undefined) {
      for (const [toolId, count] of Object.entries(exp.sideEffects)) {
        assert(host.toolEffectCount(toolId) === count, `${stepLabel} sideEffect ${toolId}=${count}`, host.toolEffectCount(toolId));
      }
    }
    if (exp.toolExecutions !== undefined) {
      for (const [toolId, count] of Object.entries(exp.toolExecutions)) {
        assert(host.toolExecutionCount(toolId) === count, `${stepLabel} toolExecutions ${toolId}=${count}`, host.toolExecutionCount(toolId));
      }
    }
    if (exp.modelCallCount !== undefined) assert(host.modelCallCount === exp.modelCallCount, `${stepLabel} modelCallCount=${exp.modelCallCount}`, host.modelCallCount);
    if (exp.credits !== undefined) {
      const sid = out.streamIdTouched ?? (typeof vars.get("stream_id") === "string" ? (vars.get("stream_id") as string) : null);
      const st = sid !== null ? host.streamState(sid) : undefined;
      assert(st !== undefined, `${stepLabel} credits stream exists`, sid);
      if (st !== undefined) {
        if (exp.credits.chunksRemaining !== undefined) assert(st.chunksRemaining === exp.credits.chunksRemaining, `${stepLabel} chunksRemaining=${exp.credits.chunksRemaining}`, st.chunksRemaining);
        if (exp.credits.bytesRemaining !== undefined) assert(st.bytesRemaining === exp.credits.bytesRemaining, `${stepLabel} bytesRemaining=${exp.credits.bytesRemaining}`, st.bytesRemaining);
      }
    }
    if (exp.streamStatus !== undefined) {
      const sid = out.streamIdTouched ?? (typeof vars.get("stream_id") === "string" ? (vars.get("stream_id") as string) : null);
      assert(sid !== null && host.streamState(sid)?.status === exp.streamStatus, `${stepLabel} streamStatus=${exp.streamStatus}`, sid !== null ? host.streamState(sid)?.status : sid);
    }
    if (exp.streamErrorCode !== undefined) {
      const sid = out.streamIdTouched ?? (typeof vars.get("stream_id") === "string" ? (vars.get("stream_id") as string) : null);
      assert(sid !== null && host.streamErrors.get(sid)?.code === exp.streamErrorCode, `${stepLabel} streamErrorCode=${exp.streamErrorCode}`, sid !== null ? host.streamErrors.get(sid) : sid);
    }
    if (exp.deduped !== undefined) {
      const dedupedNow = agent.dedupedTimerIds.length + agent.dedupedSignalIds.length > 0;
      assert(dedupedNow === exp.deduped, `${stepLabel} deduped=${String(exp.deduped)}`, { timers: agent.dedupedTimerIds, signals: agent.dedupedSignalIds });
    }
    if (exp.firedTimerIds !== undefined) {
      const fired = (Array.isArray(out.actionResult) ? (out.actionResult as ArpMessage[]) : [])
        .filter((m) => m.method === "timer.fired")
        .map((m) => (m.params?.["timer_id"] as string) ?? "");
      assert(JSON.stringify(fired) === JSON.stringify(exp.firedTimerIds), `${stepLabel} firedTimerIds`, fired);
    }
    if (exp.waitCancelledIds !== undefined) {
      const ids = agent.receivedNotifications.filter((m) => m.method === "wait.cancelled").map((m) => m.params?.["wait_id"] as string);
      assert(JSON.stringify(ids) === JSON.stringify(exp.waitCancelledIds), `${stepLabel} waitCancelledIds`, ids);
    }
    if (exp.state !== undefined) {
      const proj = stateProjection();
      for (const [k, v] of Object.entries(exp.state)) {
        assert(JSON.stringify(proj[k]) === JSON.stringify(v), `${stepLabel} state.${k}`, { expected: v, actual: proj[k] });
      }
    }
  };

  for (let i = 0; i < scenario.steps.length; i += 1) {
    const rawStep = scenario.steps[i] as GoldenStep;
    const step = template(rawStep, vars) as GoldenStep;
    const label = `step ${i + 1} (${step.action ?? step.method ?? step.frame ?? "?"})`;
    const out: StepOutput = { response: null, notificationsToAgent: [], actionResult: null, frameErrorName: null, streamIdTouched: null };

    if (step.frame !== undefined) {
      const decoder = new FrameDecoder(host.limits.max_frame_bytes || DEFAULT_MAX_FRAME_BYTES);
      try {
        decoder.push(agent.badFrameBytes(step.frame as "oversize" | "invalidJson" | "zeroLength" | "truncated"));
        if (step.frame === "truncated") decoder.finish();
      } catch (err) {
        out.frameErrorName = err instanceof FrameError ? err.name : err instanceof Error ? err.name : "Unknown";
      }
      checkExpect(label, step.expect, out);
      continue;
    }

    if (step.action !== undefined) {
      const action = step.action;
      try {
        switch (action) {
          case "advanceClock": {
            const msgs = host.advanceTime(step.ms ?? 0);
            out.actionResult = msgs;
            out.notificationsToAgent = msgs;
            for (const m of msgs) await deliverToAgent(m, 1);
            break;
          }
          case "resolveApproval": {
            const msgs = host.resolveApproval(step.approval_id ?? null, (step.decision as "approved" | "denied" | "expired") ?? "approved", step.reason);
            out.actionResult = msgs;
            for (const m of msgs) await deliverToAgent(m, 1);
            break;
          }
          case "provideInput": {
            const msgs = host.provideInput(step.input_id ?? null, step.value ?? null);
            out.actionResult = msgs;
            for (const m of msgs) await deliverToAgent(m, 1);
            break;
          }
          case "deliverSignal": {
            const msgs = host.deliverSignal({ signal_name: step.signal_name ?? "", payload: step.payload ?? null, ...(step.sender_run_id !== undefined ? { sender_run_id: step.sender_run_id } : {}), ...(step.signal_id !== undefined ? { signal_id: step.signal_id } : {}) });
            out.actionResult = msgs;
            for (const m of msgs) await deliverToAgent(m, 1);
            break;
          }
          case "completeChild": {
            const msgs = host.completeChild(step.child_run_id ?? null, (step.outcome as "completed" | "failed" | "cancelled") ?? "completed", step.output);
            out.actionResult = msgs;
            for (const m of msgs) await deliverToAgent(m, 1);
            break;
          }
          case "childReserve": {
            try {
              const snap = host.attemptChildReserve(String(vars.get("child_run_id") ?? step.child_run_id ?? ""), step.amount_minor ?? 0);
              out.actionResult = snap;
            } catch (err) {
              out.actionResult = err instanceof HostError ? err.body : { code: "internal" };
              out.response = { jsonrpc: "2.0", id: "child", error: { code: -32000, message: (out.actionResult as { message: string }).message, data: out.actionResult as never }, meta: undefined as never };
            }
            break;
          }
          case "childSpend": {
            try {
              out.actionResult = host.attemptChildSpend(String(vars.get("child_run_id") ?? step.child_run_id ?? ""), step.amount_minor ?? 0);
            } catch (err) {
              out.actionResult = err instanceof HostError ? err.body : { code: "internal" };
            }
            break;
          }
          case "childArtifactGet": {
            try {
              out.actionResult = host.attemptChildArtifactGet(String(vars.get("child_run_id") ?? ""), step.artifact_id ?? "");
            } catch (err) {
              out.actionResult = err instanceof HostError ? err.body : { code: "internal" };
              const body = out.actionResult as { code: string; message: string; retryable: boolean };
              out.response = { jsonrpc: "2.0", id: "child", error: { code: -32000, message: body.message, data: body }, meta: undefined as never };
            }
            break;
          }
          case "crash": {
            host.fenceAttempt();
            agent = new ScriptedAgent({ clock, ...(scenario.config?.agent ?? {}) });
            out.actionResult = { crashed: true, attempt: host.currentAttempt };
            break;
          }
          case "restartAgent": {
            agent = new ScriptedAgent({ clock, ...(scenario.config?.agent ?? {}) });
            break;
          }
          case "resetSession": {
            host.resetSession();
            agent = new ScriptedAgent({ clock, ...(scenario.config?.agent ?? {}) });
            break;
          }
          case "sendStreamChunk": {
            const sid = step.stream_id ?? (vars.get("stream_id") as string);
            out.streamIdTouched = sid;
            const produced = host.produceStreamChunk(sid, step.data ?? null);
            out.actionResult = produced.error ?? produced.message;
            if (produced.message !== null) await deliverToAgent(produced.message, 1);
            if (produced.error !== null) {
              out.response = { jsonrpc: "2.0", id: "stream", error: { code: -32000, message: produced.error.message, data: produced.error }, meta: undefined as never };
            }
            break;
          }
          case "endStream": {
            const sid = step.stream_id ?? (vars.get("stream_id") as string);
            out.streamIdTouched = sid;
            const end = host.endStream(sid, (step.outcome as "completed" | "cancelled" | "failed" | "quota_exceeded") ?? "completed");
            out.actionResult = end;
            if (end !== null) await deliverToAgent(end, 1);
            break;
          }
          case "creditStream": {
            const sid = step.stream_id ?? (vars.get("stream_id") as string);
            out.streamIdTouched = sid;
            out.actionResult = host.creditStream(sid, step.chunk_credits ?? 0, step.byte_credits ?? 0);
            break;
          }
          case "hostCancel": {
            const msg = host.cancelRun({ grace_deadline: step.grace_deadline ?? new Date(clock.nowMs() + 30000).toISOString(), ...(step.force_kill_deadline !== undefined ? { force_kill_deadline: step.force_kill_deadline } : {}), ...(step.reason !== undefined ? { reason: step.reason } : {}) });
            out.actionResult = msg;
            await deliverToAgent(msg, 1);
            break;
          }
          case "forceKill": {
            host.forceKill();
            out.actionResult = { runState: host.runState, sagaIncomplete: host.sagaIncomplete };
            break;
          }
          default:
            throw new Error(`[${scenario.id}] unknown action ${action}`);
        }
      } catch (err) {
        if (err instanceof HostError && step.expect?.status === "error") {
          out.actionResult = err.body;
          out.response = { jsonrpc: "2.0", id: "action", error: { code: -32000, message: err.body.message, data: err.body }, meta: undefined as never };
        } else {
          throw err;
        }
      }
      checkExpect(label, step.expect, out);
      continue;
    }

    if (step.from === "agent") {
      const method = step.method ?? "";
      let msg: ArpMessage;
      if (method === "initialize") {
        msg = agent.buildInitialize();
        if (step.params !== undefined) {
          // Allow scenario overrides (e.g. arp/2 mismatch leg).
          msg.params = { ...msg.params, ...(step.params as Record<string, unknown>) };
        }
      } else if (step.seq !== undefined) {
        msg = agent.buildRequest(method, step.params ?? {}, { idempotency_key: step.idempotency_key ?? null, labels: step.labels ?? [], step_path: step.step_path ?? "", seqOverride: step.seq });
      } else if (msgIsNotification(method)) {
        msg = agent.buildNotification(method, step.params ?? {}, { labels: step.labels ?? [], step_path: step.step_path ?? "" });
      } else {
        msg = agent.buildRequest(method, step.params ?? {}, { idempotency_key: step.idempotency_key ?? null, labels: step.labels ?? [], step_path: step.step_path ?? "" });
      }
      captureVars(msg.params, vars);
      const before = host.lastAgentResponse;
      const outs = await deliverToHost(msg, 0);
      const response = outs.find((o) => o.method === undefined && o.id !== undefined) ?? null;
      out.response = response ?? (host.lastAgentResponse !== null && host.lastAgentResponse !== before ? host.lastAgentResponse : null);
      if (out.response !== null) captureVars(out.response.result, vars);
      if (typeof (out.response?.result as Record<string, unknown> | undefined)?.["stream_id"] === "string") {
        out.streamIdTouched = (out.response?.result as Record<string, unknown>)["stream_id"] as string;
      }
      checkExpect(label, step.expect, out);
      continue;
    }

    if (step.from === "host") {
      const method = step.method ?? "";
      const isNotification = msgIsNotification(method) || method === "stream.chunk" || method === "stream.end";
      let msg: ArpMessage;
      if (isNotification) {
        msg = host.buildNotification(method, step.params ?? {}, { labels: step.labels ?? [], step_path: step.step_path ?? "" });
      } else {
        msg = host.buildRequest(method, step.params ?? {}, { labels: step.labels ?? [], step_path: step.step_path ?? "" });
      }
      const agentOuts = await agent.handle(msg);
      out.notificationsToAgent = [msg];
      for (const ao of agentOuts) {
        if (ao.method === undefined) {
          out.response = ao;
          captureVars(ao.result, vars);
          host.handleResponse(ao);
        } else {
          await deliverToHost(ao, 1);
        }
      }
      checkExpect(label, step.expect, out);
      continue;
    }

    throw new Error(`[${scenario.id}] step ${i + 1} has no recognized shape`);
  }

  if (scenario.final !== undefined) {
    checkExpect("final", scenario.final, { response: host.lastAgentResponse, notificationsToAgent: [], actionResult: null, frameErrorName: null, streamIdTouched: null });
  }

  // Cross-check: every step expectation consumed at least the sanity checks above.
  void deepClone;
  return { id: scenario.id, historyKinds: host.historyKinds(), checks };
}

function msgIsNotification(method: string): boolean {
  const notifs = new Set([
    "initialized", "log", "metric", "span", "event.emit", "error.report", "heartbeat", "status.set",
    "timer.fired", "signal.deliver", "approval.resolved", "input.provided", "child.completed",
    "trigger.fired", "budget.warning", "pause", "cancel", "wait.cancelled", "history.warning",
    "stream.chunk", "stream.end", "stream.credit", "stream.cancel",
  ]);
  return notifs.has(method);
}

export { asRecord };
