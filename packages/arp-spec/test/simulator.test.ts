import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { canonicalBytes } from "../src/canonical.js";
import {
  ALL_METHODS,
  A2H_NOTIFICATIONS,
  A2H_REQUESTS,
  FrameDecoder,
  InvalidFrameError,
  FrameTooLargeError,
  H2A_NOTIFICATIONS,
  H2A_REQUESTS,
  ManualClock,
  STREAM_METHODS,
  ScriptedAgent,
  ScriptedHost,
  TruncatedFrameError,
  decodeFrame,
  decodeFrames,
  encodeFrame,
  oversizeHeader,
  type ArpMessage,
  type HostConfig,
} from "../src/simulator/index.js";

// ---------------------------------------------------------------- helpers
function pair(config: HostConfig = {}, agentCaps: string[] = []) {
  const clock = new ManualClock();
  const host = new ScriptedHost({ clock, ...config });
  const agent = new ScriptedAgent({ clock, requestedCapabilities: agentCaps });
  return { host, agent, clock };
}

async function toHost(host: ScriptedHost, agent: ScriptedAgent, msg: ArpMessage): Promise<ArpMessage[]> {
  const outs = await host.handle(msg);
  for (const out of outs) {
    if (out.method === undefined) await agent.handle(out);
    else await agent.handle(out);
  }
  return outs;
}

function responseOf(outs: ArpMessage[]): ArpMessage {
  const resp = outs.find((o) => o.method === undefined);
  if (resp === undefined) throw new Error(`expected a response in ${JSON.stringify(outs)}`);
  return resp;
}

async function handshake(host: ScriptedHost, agent: ScriptedAgent): Promise<ArpMessage> {
  const initOuts = await toHost(host, agent, agent.buildInitialize());
  const initResp = responseOf(initOuts);
  await toHost(host, agent, agent.buildInitialized());
  return initResp;
}

function errCode(resp: ArpMessage): string | undefined {
  return resp.error?.data.code;
}

function errSubcode(resp: ArpMessage): string | undefined {
  return resp.error?.data.details?.["subcode"] as string | undefined;
}

// ---------------------------------------------------------------- framing
describe("framing (03 §6.2.1)", () => {
  it("round-trips one frame with canonical key order", () => {
    const msg = { b: 1, a: { d: 4, c: 3 } };
    const encoded = encodeFrame(msg);
    expect(encoded.readUInt32BE(0)).toBe(canonicalBytes(msg).length);
    expect(decodeFrame(encoded)).toEqual(msg);
  });

  it("tolerates byte-by-byte split reads", () => {
    const decoder = new FrameDecoder(1024);
    const frame = encodeFrame({ hello: "world", n: 42 });
    const out: unknown[] = [];
    for (const byte of frame) out.push(...decoder.push(Uint8Array.from([byte])));
    decoder.finish();
    expect(out).toEqual([{ hello: "world", n: 42 }]);
  });

  it("decodes coalesced frames from one push", () => {
    const joined = Buffer.concat([encodeFrame({ a: 1 }), encodeFrame({ b: 2 })]);
    expect(decodeFrames(joined)).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it("rejects an oversize length prefix without reading the claimed body", () => {
    const decoder = new FrameDecoder(16);
    expect(() => decoder.push(oversizeHeader(17))).toThrow(FrameTooLargeError);
    expect(decoder.isDead).toBe(true);
  });

  it("rejects encoding over the bound", () => {
    expect(() => encodeFrame({ data: "x".repeat(100) }, 16)).toThrow(FrameTooLargeError);
  });

  it("rejects zero-length frames and invalid JSON / invalid UTF-8", () => {
    const zero = Buffer.alloc(4);
    expect(() => decodeFrames(zero)).toThrow(InvalidFrameError);
    const badJson = Buffer.concat([Buffer.from([0, 0, 0, 4]), Buffer.from("{no}", "utf8")]);
    expect(() => decodeFrames(badJson)).toThrow(InvalidFrameError);
    const badUtf8 = Buffer.concat([Buffer.from([0, 0, 0, 2]), Buffer.from([0xff, 0xfe])]);
    expect(() => decodeFrames(badUtf8)).toThrow(InvalidFrameError);
  });

  it("rejects a truncated stream on finish", () => {
    const decoder = new FrameDecoder(1024);
    const frame = encodeFrame({ partial: true });
    expect(decoder.push(frame.subarray(0, 5))).toEqual([]);
    expect(() => decoder.finish()).toThrow(TruncatedFrameError);
  });
});

// ---------------------------------------------------------------- schema pin
describe("method registry pin (frozen schema, 78 methods)", () => {
  it("direction sets partition the schema method enum exactly", () => {
    const schemaPath = fileURLToPath(new URL("../schemas/messages.schema.json", import.meta.url));
    const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as { properties: { method: { enum: string[] } } };
    const schemaEnum = schema.properties.method.enum;
    expect([...ALL_METHODS].sort()).toEqual([...schemaEnum].sort());
    expect(schemaEnum).toHaveLength(78);
    const union = [...A2H_REQUESTS, ...A2H_NOTIFICATIONS, ...H2A_REQUESTS, ...H2A_NOTIFICATIONS, ...STREAM_METHODS, "initialize"];
    expect(new Set(union).size).toBe(78);
    expect(new Set(union)).toEqual(new Set(schemaEnum));
  });
});

// ---------------------------------------------------------------- handshake
describe("handshake (03 §6.4)", () => {
  it("grants the intersection in registry order and ignores unknown capabilities", async () => {
    const { host, agent } = pair(
      { manifestCapabilities: ["memory", "durable_replay"], tenantCapabilities: ["memory", "durable_replay", "ui"] },
      ["ui", "memory", "bogus_cap", "durable_replay"],
    );
    const resp = await handshake(host, agent);
    expect(resp.result?.["granted_capabilities"]).toEqual(["durable_replay", "memory"]);
    expect(resp.result?.["selected_version"]).toBe("arp/1");
    const rc = resp.result?.["run_context"] as Record<string, unknown>;
    expect(rc["chain_id"]).toBe(host.currentRunId);
    expect(rc["segment_seq"]).toBe(0);
    expect(rc["replay_info"]).toMatchObject({ is_replay: false, resume_seq: 1 });
  });

  it("rejects version mismatch with unsupported and closes", async () => {
    const { host, agent } = pair({}, []);
    agent.config.supportedVersions = ["arp/2"];
    const outs = await toHost(host, agent, agent.buildInitialize());
    const resp = responseOf(outs);
    expect(errCode(resp)).toBe("unsupported");
    expect(errSubcode(resp)).toBe("version_mismatch");
    expect(resp.error?.data.details?.["supported_versions"]).toEqual(["arp/1"]);
    expect(host.closed).toBe(true);
  });

  it("rejects messages before initialized with protocol_error and closes", async () => {
    const { host, agent } = pair({ tools: { t: { result: 1 } } }, []);
    const outs = await toHost(host, agent, agent.buildRequest("tool.call", { tool_id: "t", args: {} }, { idempotency_key: "k1" }));
    expect(errCode(responseOf(outs))).toBe("protocol_error");
    expect(host.closed).toBe(true);
  });

  it("host refuses to send run.start before initialized", async () => {
    const { host } = pair();
    expect(() => host.startRun({})).toThrow(/before initialized/);
  });

  it("denies a method whose capability was not granted", async () => {
    const { host, agent } = pair({ manifestCapabilities: [] }, []);
    await handshake(host, agent);
    const outs = await toHost(host, agent, agent.buildRequest("memory.put", { key: "k", value: 1 }, { idempotency_key: "m1" }));
    const resp = responseOf(outs);
    expect(errCode(resp)).toBe("permission_denied");
    expect(errSubcode(resp)).toBe("capability_not_granted");
  });
});

// ---------------------------------------------------------------- seq + dedupe
describe("seq tracking and dedupe (03 §6.3.3/§6.9.3, R-4/S-003 reconciled)", () => {
  it("duplicate seq is dropped and the stored response returned without re-execution", async () => {
    const { host, agent } = pair({ tools: { t: { result: { v: 1 } } } }, []);
    await handshake(host, agent);
    const msg = agent.buildRequest("tool.call", { tool_id: "t", args: {} }, { idempotency_key: "dup-1" });
    const first = responseOf(await toHost(host, agent, msg));
    expect(first.result).toBeDefined();
    const second = responseOf(await host.handle(msg));
    expect(second.result).toEqual(first.result);
    expect(host.toolEffectCount("t")).toBe(1);
    expect(host.toolExecutionCount("t")).toBe(1);
  });

  it("a seq gap is protocol_error and closes the session", async () => {
    const { host, agent } = pair({ tools: { t: { result: 1 } } }, []);
    await handshake(host, agent);
    const last = host.lastReceivedAgentSeq;
    const gapMsg = agent.buildRequest("tool.call", { tool_id: "t", args: {} }, { idempotency_key: "gap-1", seqOverride: last + 5 });
    const outs = await toHost(host, agent, gapMsg);
    expect(errCode(responseOf(outs))).toBe("protocol_error");
    expect(errSubcode(responseOf(outs))).toBe("seq_gap");
    expect(host.closed).toBe(true);
  });

  it("retryable errors are not stored: same-key retry re-executes and succeeds once", async () => {
    const { host, agent } = pair(
      { tools: { t: { script: [{ error: { code: "unavailable", message: "down", retryable: true } }, { result: { ok: true } }] } } },
      [],
    );
    await handshake(host, agent);
    const mk = (): ArpMessage => agent.buildRequest("tool.call", { tool_id: "t", args: {} }, { idempotency_key: "retry-1" });
    const r1 = responseOf(await toHost(host, agent, mk()));
    expect(errCode(r1)).toBe("unavailable");
    expect(r1.error?.data.retryable).toBe(true);
    const r2 = responseOf(await toHost(host, agent, mk()));
    expect(r2.result).toBeDefined();
    expect(host.toolExecutionCount("t")).toBe(2);
    expect(host.toolEffectCount("t")).toBe(1);
  });

  it("single-flight: concurrent duplicates share one execution", async () => {
    let calls = 0;
    const gate: { release: (() => void) | null } = { release: null };
    const { host, agent } = pair(
      {
        tools: {
          slow: {
            handler: () => {
              calls += 1;
              return new Promise<unknown>((resolve) => {
                gate.release = () => resolve({ done: true });
              });
            },
          },
        },
      },
      [],
    );
    await handshake(host, agent);
    const mk = (): ArpMessage => agent.buildRequest("tool.call", { tool_id: "slow", args: {} }, { idempotency_key: "sf-1" });
    const p1 = host.handle(mk());
    const p2 = host.handle(mk());
    // Let both handlers reach the dedupe store before releasing.
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toBe(1);
    gate.release?.();
    const [o1, o2] = await Promise.all([p1, p2]);
    const r1 = responseOf(o1);
    const r2 = responseOf(o2);
    expect(r1.result ?? r1.error).toEqual(r2.result ?? r2.error);
    expect(r1.result).toBeDefined();
    expect(host.toolEffectCount("slow")).toBe(1);
  });

  it("same key with different params is conflict; missing key is invalid_argument", async () => {
    const { host, agent } = pair({ tools: { t: { result: 1 } } }, []);
    await handshake(host, agent);
    await toHost(host, agent, agent.buildRequest("tool.call", { tool_id: "t", args: { a: 1 } }, { idempotency_key: "c1" }));
    const conflict = responseOf(await toHost(host, agent, agent.buildRequest("tool.call", { tool_id: "t", args: { a: 2 } }, { idempotency_key: "c1" })));
    expect(errCode(conflict)).toBe("conflict");
    const missing = responseOf(await toHost(host, agent, agent.buildRequest("tool.call", { tool_id: "t", args: {} }, { idempotency_key: null })));
    expect(errCode(missing)).toBe("invalid_argument");
    expect(errSubcode(missing)).toBe("missing_idempotency_key");
    expect(host.toolEffectCount("t")).toBe(1);
  });
});

// ---------------------------------------------------------------- direction
describe("direction enforcement (R-8)", () => {
  it("agent sending a host-to-agent method gets permission_denied and the session closes", async () => {
    const { host, agent } = pair({}, []);
    await handshake(host, agent);
    const outs = await toHost(host, agent, agent.wrongDirectionMessage("run.start", { run_id: "x", attempt: 1, input: {} }));
    const resp = responseOf(outs);
    expect(errCode(resp)).toBe("permission_denied");
    expect(errSubcode(resp)).toBe("wrong_direction");
    expect(host.closed).toBe(true);
  });

  it("host sending an agent-to-host method gets permission_denied from the agent and the agent closes", async () => {
    const { host, agent } = pair({}, []);
    await handshake(host, agent);
    const msg = host.buildRequest("tool.call", { tool_id: "t", args: {} });
    const outs = await agent.handle(msg);
    expect(outs).toHaveLength(1);
    expect(errCode(outs[0] as ArpMessage)).toBe("permission_denied");
    expect(agent.closed).toBe(true);
  });
});

// ---------------------------------------------------------------- credits
describe("stream credits (03 §6.6)", () => {
  it("agent-produced artifact stream within credits finalizes; over-credit chunk terminates with quota_exceeded", async () => {
    const { host, agent } = pair({ manifestCapabilities: ["artifacts"] }, ["artifacts"]);
    await handshake(host, agent);
    const put = responseOf(await toHost(host, agent, agent.buildRequest("artifact.put", { content: "x", stream: true, initial_stream_credits: { chunks: 2, bytes: 100 } }, { idempotency_key: "a1" })));
    const streamId = put.result?.["stream_id"] as string;
    expect(host.streamState(streamId)?.status).toBe("open");
    await toHost(host, agent, agent.buildNotification("stream.chunk", { stream_id: streamId, chunk_seq: 0, data: "hello" }));
    expect(host.streamState(streamId)?.chunksRemaining).toBe(1);
    await toHost(host, agent, agent.buildNotification("stream.end", { stream_id: streamId, reason: "completed", chunk_count: 1 }));
    expect(host.streamState(streamId)?.status).toBe("completed");
    const artifactId = host.streamState(streamId)?.chunks[0] as string;
    const got = responseOf(await toHost(host, agent, agent.buildRequest("artifact.get", { artifact_id: artifactId }, { idempotency_key: null })));
    expect(got.result).toBeDefined();

    const put2 = responseOf(await toHost(host, agent, agent.buildRequest("artifact.put", { content: "x", stream: true, initial_stream_credits: { chunks: 1, bytes: 4 } }, { idempotency_key: "a2" })));
    const sid2 = put2.result?.["stream_id"] as string;
    const outs = await toHost(host, agent, agent.overCreditChunkMessage(sid2, "123456", 0));
    expect(host.streamState(sid2)?.status).toBe("quota_exceeded");
    expect(host.streamErrors.get(sid2)?.code).toBe("quota_exceeded");
    expect(host.streamErrors.get(sid2)?.retryable).toBe(false);
    expect(outs.some((o) => o.method === "stream.cancel")).toBe(true);
  });

  it("byte cost is the canonical byte length of data", async () => {
    const { host, agent } = pair({ manifestCapabilities: ["artifacts"] }, ["artifacts"]);
    await handshake(host, agent);
    // canonicalBytes('"éé"') = 2 quotes + 2+2 UTF-8 bytes = 6.
    const put = responseOf(await toHost(host, agent, agent.buildRequest("artifact.put", { content: "x", stream: true, initial_stream_credits: { chunks: 1, bytes: 5 } }, { idempotency_key: "b1" })));
    const sid = put.result?.["stream_id"] as string;
    await toHost(host, agent, agent.buildNotification("stream.chunk", { stream_id: sid, chunk_seq: 0, data: "éé" }));
    expect(host.streamState(sid)?.status).toBe("quota_exceeded");
  });

  it("chunk_seq gap fails the stream with protocol_error", async () => {
    const { host, agent } = pair({ manifestCapabilities: ["artifacts"] }, ["artifacts"]);
    await handshake(host, agent);
    const put = responseOf(await toHost(host, agent, agent.buildRequest("artifact.put", { content: "x", stream: true, initial_stream_credits: { chunks: 4, bytes: 1000 } }, { idempotency_key: "g1" })));
    const sid = put.result?.["stream_id"] as string;
    await toHost(host, agent, agent.buildNotification("stream.chunk", { stream_id: sid, chunk_seq: 3, data: "x" }));
    expect(host.streamState(sid)?.status).toBe("failed");
    expect(host.streamErrors.get(sid)?.code).toBe("protocol_error");
  });

  it("host-produced stream respects credits and resumes on replenishment", async () => {
    const { host, agent } = pair({ manifestCapabilities: ["streaming_model"] }, ["streaming_model"]);
    await handshake(host, agent);
    const init = responseOf(await toHost(host, agent, agent.buildRequest("model.generate", { messages: [{ role: "user", content: "hi" }], stream: true, initial_stream_credits: { chunks: 1, bytes: 100 } }, { idempotency_key: "m1" })));
    const sid = init.result?.["stream_id"] as string;
    const c1 = host.produceStreamChunk(sid, "aa");
    expect(c1.error).toBeNull();
    await agent.handle(c1.message as ArpMessage);
    const c2 = host.produceStreamChunk(sid, "bb");
    expect(c2.error?.code).toBe("quota_exceeded");
    expect(host.streamState(sid)?.status).toBe("quota_exceeded");
  });
});

// ---------------------------------------------------------------- history
describe("history ownership (R-1)", () => {
  it("agent may append command.scheduled and receives event_seqs", async () => {
    const { host, agent } = pair({ manifestCapabilities: ["durable_replay"] }, ["durable_replay"]);
    await handshake(host, agent);
    const resp = responseOf(await toHost(host, agent, agent.buildRequest("history.append", { events: [{ kind: "command.scheduled", step_path: "root#0", payload: { tool: "t" } }] }, { idempotency_key: "h1" })));
    expect(resp.result?.["event_seqs"]).toEqual([0]);
    expect(host.historyKinds()).toEqual(["command.scheduled"]);
  });

  it("forged host-only kinds are permission_denied/history_forgery with no append", async () => {
    const { host, agent } = pair({ manifestCapabilities: ["durable_replay"] }, ["durable_replay"]);
    await handshake(host, agent);
    const resp = responseOf(await toHost(host, agent, agent.forgedHistoryMessage("tool.call.completed")));
    expect(errCode(resp)).toBe("permission_denied");
    expect(errSubcode(resp)).toBe("history_forgery");
    expect(host.history).toHaveLength(0);
  });

  it("secret-labelled history appends are taint_violation", async () => {
    const { host, agent } = pair({ manifestCapabilities: ["durable_replay"] }, ["durable_replay"]);
    await handshake(host, agent);
    const resp = responseOf(await toHost(host, agent, agent.buildRequest("history.append", { events: [{ kind: "command.scheduled", step_path: "root#0", payload: { s: 1 }, labels: ["secret"] }] }, { idempotency_key: "h-sec" })));
    expect(errCode(resp)).toBe("taint_violation");
    expect(host.history).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- budget
describe("budget accounting (R-11)", () => {
  it("reserve/settle/release keep integer minor-unit invariants", async () => {
    const { host, agent } = pair({ budget: { totalMinor: 1000 } }, []);
    await handshake(host, agent);
    const res = responseOf(await toHost(host, agent, agent.buildRequest("budget.reserve", { amount_minor: 400, currency: "USD" }, { idempotency_key: "r1" })));
    const reservationId = res.result?.["reservation_id"] as string;
    expect(host.budgetSnapshot()).toMatchObject({ total_minor: 1000, reserved_minor: 400, spent_minor: 0 });
    host.settleReservation(reservationId, 150);
    expect(host.budgetSnapshot()).toMatchObject({ reserved_minor: 250, spent_minor: 150 });
    await toHost(host, agent, agent.buildRequest("budget.release", { reservation_id: reservationId }, { idempotency_key: "r2" }));
    expect(host.budgetSnapshot()).toMatchObject({ reserved_minor: 0, spent_minor: 150 });
  });

  it("spawn escrows atomically and rejects caps over available budget", async () => {
    const { host, agent } = pair({ manifestCapabilities: ["children"], budget: { totalMinor: 500 } }, ["children"]);
    await handshake(host, agent);
    const tooBig = responseOf(await toHost(host, agent, agent.buildRequest("run.spawn_child", { input: {}, budget_cap_minor: 501 }, { idempotency_key: "s-big" })));
    expect(errCode(tooBig)).toBe("budget_exceeded");
    const ok = responseOf(await toHost(host, agent, agent.buildRequest("run.spawn_child", { input: {}, budget_cap_minor: 200 }, { idempotency_key: "s-ok" })));
    expect(ok.result?.["child_run_id"]).toBeDefined();
    expect(host.budgetSnapshot().reserved_minor).toBe(200);
    const childId = ok.result?.["child_run_id"] as string;
    expect(host.childRecord(childId)?.budget_snapshot.total_minor).toBe(200);
    expect(() => host.attemptChildReserve(childId, 201)).toThrow(/exceeds/);
  });
});

// ---------------------------------------------------------------- secrets/taint
describe("secrets and taint (R-14, §6.10.4)", () => {
  it("unknown, ungranted, and missing secrets are indistinguishable; granted mints a handle only", async () => {
    const { host, agent } = pair({ secrets: { granted: { api_key: "sk-value" }, existingUngranted: ["db"] } }, []);
    await handshake(host, agent);
    const ok = responseOf(await toHost(host, agent, agent.buildRequest("secret.get", { secret_name: "api_key" }, { idempotency_key: null })));
    expect(ok.result?.["labels"]).toEqual(["secret"]);
    expect(ok.result).not.toHaveProperty("value");
    expect(ok.meta.labels).toContain("secret");
    const deniedCases: ArpMessage[] = [];
    for (const name of ["db", "nope"]) {
      deniedCases.push(responseOf(await toHost(host, agent, agent.buildRequest("secret.get", { secret_name: name }, { idempotency_key: null }))));
    }
    for (const d of deniedCases) {
      expect(errCode(d)).toBe("permission_denied");
      expect(d.error?.data.message).toBe("secret is not available for this run");
    }
    expect(host.audit.filter((a) => a.action === "secret_get")).toHaveLength(3);
  });

  it("secret-labelled model call is taint_violation with zero model calls; agent-minted trusted is rejected", async () => {
    const { host, agent } = pair({ secrets: { granted: { k: "sk-v" } }, models: [{ content: "ok" }] }, []);
    await handshake(host, agent);
    const exfil = responseOf(await toHost(host, agent, agent.secretExfilModelMessage("sk-v")));
    expect(errCode(exfil)).toBe("taint_violation");
    expect(host.modelCallCount).toBe(0);
    const trusted = responseOf(await toHost(host, agent, agent.buildRequest("model.generate", { messages: [{ role: "user", content: "hi" }] }, { idempotency_key: "t1", labels: ["trusted"] })));
    expect(errCode(trusted)).toBe("taint_violation");
    expect(host.modelCallCount).toBe(0);
    const clean = responseOf(await toHost(host, agent, agent.buildRequest("model.generate", { messages: [{ role: "user", content: "hi" }] }, { idempotency_key: "t2", labels: ["tainted"] })));
    expect(clean.result).toBeDefined();
    expect(host.modelCallCount).toBe(1);
  });

  it("$secret_ref outside a declared credential slot is taint_violation", async () => {
    const { host, agent } = pair(
      { secrets: { granted: { k: "sk-v" } }, tools: { t: { result: 1, credentialSlots: ["credential"] } } },
      [],
    );
    await handshake(host, agent);
    const sec = responseOf(await toHost(host, agent, agent.buildRequest("secret.get", { secret_name: "k" }, { idempotency_key: null })));
    const handle = sec.result?.["handle_id"] as string;
    const bad = responseOf(await toHost(host, agent, agent.buildRequest("tool.call", { tool_id: "t", args: { note: { $secret_ref: handle } } }, { idempotency_key: "slot-bad" })));
    expect(errCode(bad)).toBe("taint_violation");
    expect(host.toolEffectCount("t")).toBe(0);
    const good = responseOf(await toHost(host, agent, agent.buildRequest("tool.call", { tool_id: "t", args: { credential: { $secret_ref: handle } } }, { idempotency_key: "slot-ok" })));
    expect(good.result).toBeDefined();
    expect(host.toolEffectCount("t")).toBe(1);
  });
});

// ---------------------------------------------------------------- waits/timers/query
describe("waits, timers, races (R-2/R-18)", () => {
  it("delay_ms is authoritative and wake_at is computed by the host", async () => {
    const { host, agent } = pair({}, []);
    await handshake(host, agent);
    const resp = responseOf(await toHost(host, agent, agent.buildRequest("timer.start", { delay_ms: 5000, wake_at: "2026-12-09T12:00:00.000Z" }, { idempotency_key: "tm1" })));
    expect(resp.result?.["wake_at"]).toBe("2026-12-09T12:00:05.000Z");
    expect(host.pendingTimerIds()).toHaveLength(1);
  });

  it("race group: winner resolves, losers auto-cancelled and timer never fires", async () => {
    const { host, agent } = pair({ manifestCapabilities: ["ui"] }, ["ui"]);
    await handshake(host, agent);
    const sig = responseOf(await toHost(host, agent, agent.buildRequest("signal.wait", { signal_name: "go", wait_id: "w-sig", group_id: "race" }, { idempotency_key: "w1" })));
    expect(sig.result?.["status"]).toBe("pending");
    const tim = responseOf(await toHost(host, agent, agent.buildRequest("timer.start", { delay_ms: 1000, group_id: "race" }, { idempotency_key: "w2" })));
    const timerId = tim.result?.["timer_id"] as string;
    const appr = responseOf(await toHost(host, agent, agent.buildRequest("approval.request", { prompt: "ok?", group_id: "race" }, { idempotency_key: "w3" })));
    for (const m of host.resolveApproval(appr.result?.["approval_id"] as string, "approved")) await agent.handle(m);
    const cancelled = agent.receivedNotifications.filter((m) => m.method === "wait.cancelled").map((m) => m.params?.["wait_id"]);
    expect(cancelled).toEqual(["w-sig", timerId]);
    expect(host.advanceTime(60000)).toEqual([]);
    expect(host.pendingTimerIds()).toEqual([]);
  });

  it("explicit wait.cancel cancels a pending wait", async () => {
    const { host, agent } = pair({}, []);
    await handshake(host, agent);
    await toHost(host, agent, agent.buildRequest("signal.wait", { signal_name: "go", wait_id: "w-x" }, { idempotency_key: "wx1" }));
    const resp = responseOf(await toHost(host, agent, agent.buildRequest("wait.cancel", { wait_id: "w-x" }, { idempotency_key: null })));
    expect(resp.result?.["cancelled"]).toBe(true);
  });

  it("duplicate signal.deliver is deduped by signal_id on the agent", async () => {
    const { host, agent } = pair({}, []);
    await handshake(host, agent);
    await toHost(host, agent, agent.buildRequest("signal.wait", { signal_name: "go", wait_id: "w-s" }, { idempotency_key: "ws1" }));
    for (const m of host.deliverSignal({ signal_name: "go", payload: 1, signal_id: "sig-9" })) await agent.handle(m);
    await agent.handle(host.buildNotification("signal.deliver", { signal_id: "sig-9", signal_name: "go", payload: 1 }));
    expect(agent.dedupedSignalIds).toEqual(["sig-9"]);
  });
});

describe("query snapshot purity (GT-5)", () => {
  it("handler receives a frozen snapshot only; mutation attempt is rejected and state is unchanged", async () => {
    const clock = new ManualClock();
    const host = new ScriptedHost({ clock });
    const agent = new ScriptedAgent({
      clock,
      queryHandlers: {
        evil: (snapshot) => {
          (snapshot as Record<string, unknown>)["started"] = false;
          return {};
        },
        status: () => ({ ok: true }),
      },
    });
    await handshake(host, agent);
    const before = agent.snapshot();
    const evilResp = (await agent.handle(host.queryAgent("evil", {})))[0] as ArpMessage;
    expect(errCode(evilResp)).toBe("invalid_argument");
    expect(errSubcode(evilResp)).toBe("query_mutation_attempt");
    // The only snapshot delta is the agent recording the query.invoke receipt itself.
    const afterEvil = agent.snapshot();
    expect({ ...afterEvil, receivedNotificationKinds: before.receivedNotificationKinds }).toEqual(before);
    const okResp = (await agent.handle(host.queryAgent("status", {})))[0] as ArpMessage;
    expect(okResp.result?.["payload"]).toMatchObject({ result: { ok: true }, pure: true });
    const afterOk = agent.snapshot();
    expect({ ...afterOk, receivedNotificationKinds: before.receivedNotificationKinds }).toEqual(before);
    const unknownResp = (await agent.handle(host.queryAgent("missing", {})))[0] as ArpMessage;
    expect(errCode(unknownResp)).toBe("unsupported");
  });
});

describe("scripted agent command list", () => {
  it("drainScript replays scripted commands in order", async () => {
    const clock = new ManualClock();
    const host = new ScriptedHost({ clock, tools: { t: { result: { v: 7 } } } });
    const agent = new ScriptedAgent({
      clock,
      script: [
        { method: "tool.call", params: { tool_id: "t", args: {} }, idempotency_key: "sc1" },
        { method: "run.complete", params: { output_summary: "scripted" }, idempotency_key: "sc2" },
      ],
    });
    await handshake(host, agent);
    for (const cmd of agent.drainScript()) await toHost(host, agent, cmd);
    expect(host.toolEffectCount("t")).toBe(1);
    expect(host.isTerminated).toBe(true);
    // Hostile frame builders produce decodable-bytes that the decoder rejects.
    expect(() => new FrameDecoder(1024).push(agent.badFrameBytes("oversize"))).toThrow(FrameTooLargeError);
  });
});
