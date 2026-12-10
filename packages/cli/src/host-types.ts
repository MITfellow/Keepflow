/**
 * Structural subsets of the runtime-host / sdk-ts public types.
 *
 * Why local shapes: the CLI build (`tsc -p tsconfig.build.json`, rootDir
 * src) must not pull workspace TypeScript sources into its emit graph
 * (TS6059). Every runtime value is loaded dynamically and cast at that
 * boundary (see load-agent.ts), so these types document — and compile-
 * check — exactly the surface the emulator uses. The authoritative
 * definitions live in services/runtime-host/src/ports.ts and
 * packages/sdk-ts/src/agent.ts; keep these subsets in sync with them.
 */

export type TenantKind = "workspace" | "organization" | "local";

export interface TenantRef {
  tenantKind: TenantKind;
  tenantId: string;
}

export interface RunKey extends TenantRef {
  runId: string;
}

export interface ArpMessage {
  jsonrpc: "2.0";
  id?: string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data: Record<string, unknown> };
  meta: Record<string, unknown>;
  [key: string]: unknown;
}

export interface HistoryEventDraft {
  kind: string;
  step_path: string;
  payload?: unknown;
  command_fingerprint?: string;
  labels?: string[];
  recorded_at?: string;
}

export interface StoredHistoryEvent {
  event_id: number;
  kind: string;
  step_path: string;
  payload?: unknown;
  command_fingerprint?: string;
  labels: string[];
  recorded_at: string;
  bytes?: number;
  chain_id: string;
  segment_seq: number;
  [key: string]: unknown;
}

export interface SegmentRecord {
  tenantKind: TenantKind;
  tenantId: string;
  runId: string;
  chainId: string;
  segmentSeq: number;
  predecessorRunId: string | null;
  createdAt: string;
  [key: string]: unknown;
}

export interface HistoryAppendOptions {
  expectedLastSeq?: number;
  chainId?: string;
  segmentSeq?: number;
  nowIso?: string;
}

export interface HistoryAppendResult {
  seqs: number[];
  lastSeq: number;
}

export interface HistoryReadResult {
  events: StoredHistoryEvent[];
  hasMore: boolean;
  nextAfterSeq?: number;
  historyEventCount: number;
}

export interface SegmentCloseInput {
  closeEvent: HistoryEventDraft;
  successorRunKey: RunKey;
  successor: {
    chainId: string;
    segmentSeq: number;
    predecessorRunId: string | null;
    createdAt?: string;
  };
  successorHeader?: HistoryEventDraft;
  expectedLastSeq?: number;
  predecessorSegmentSeq?: number;
}

export interface SegmentCloseResult {
  closeSeq: number;
  segment: SegmentRecord;
  successorHeaderSeq?: number;
}

export interface HistoryStore {
  append(runKey: RunKey, events: HistoryEventDraft[], opts?: HistoryAppendOptions): Promise<HistoryAppendResult>;
  read(runKey: RunKey, afterSeq: number, limit: number): Promise<HistoryReadResult>;
  lastSeq(runKey: RunKey): Promise<number>;
  byteTotal(runKey: RunKey): Promise<number>;
  createSegment(
    runKey: RunKey,
    input: { chainId: string; segmentSeq: number; predecessorRunId: string | null; createdAt?: string },
  ): Promise<SegmentRecord>;
  listSegments(tenant: TenantRef, chainId: string): Promise<SegmentRecord[]>;
  readChain(tenant: TenantRef, chainId: string): Promise<StoredHistoryEvent[]>;
  closeSegmentAndCreateSuccessor?(runKey: RunKey, input: SegmentCloseInput): Promise<SegmentCloseResult>;
}

export interface KernelDecision {
  outcome: "allow" | "deny" | "needs_approval";
  code: string;
  reasons: string[];
  matchedGrantId?: string;
  approvalId?: string;
}

export interface KernelEvaluateRequest {
  tenant: TenantRef;
  runId: string;
  attempt: number;
  stepPath: string;
  scope: string;
  resourcePattern?: string;
  risk?: string;
  costMinor?: number;
  [key: string]: unknown;
}

export interface KernelPolicy {
  evaluate(req: KernelEvaluateRequest): Promise<KernelDecision>;
}

export interface ToolCallRequest {
  tenant: TenantRef;
  runId: string;
  toolId: string;
  args: unknown;
  [key: string]: unknown;
}

export interface ToolCallResult {
  result: unknown;
  labels?: string[];
  costMinor?: number;
  provider?: string;
  [key: string]: unknown;
}

export interface ToolGateway {
  call(req: ToolCallRequest): Promise<ToolCallResult>;
}

export interface ModelGenerateRequest {
  tenant: TenantRef;
  runId: string;
  model?: string;
  messages?: unknown;
  prompt?: string;
  [key: string]: unknown;
}

export interface ModelGenerateResult {
  content: string;
  modelRef?: string;
  providerKind?: string;
  costMinor?: number;
  labels?: string[];
  usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
}

export interface ModelGateway {
  generate(req: ModelGenerateRequest): Promise<ModelGenerateResult>;
}

export interface BudgetSnapshot {
  currency: string;
  total_minor: number;
  reserved_minor: number;
  spent_minor: number;
  [key: string]: unknown;
}

export interface CoordinatorConfig {
  tenantKind: TenantKind;
  tenantId: string;
  runId: string;
  agentId?: string;
  agentVersion?: string;
  source?: string;
  manifestCapabilities?: string[];
  grantedScopes?: string[];
  budget?: { currency?: string; totalMinor?: number };
  executionMode?: string;
  startInput?: unknown;
  [key: string]: unknown;
}

/** Structural ExecutionCoordinator surface used by the emulator. */
export interface ExecutionCoordinator {
  readonly runState: string;
  handleMessage(msg: ArpMessage): Promise<ArpMessage[]>;
  tick(nowMs?: number): Promise<ArpMessage[]>;
  deliverSignal(args: { signal_name: string; payload: unknown }): Promise<ArpMessage[]>;
  resolveApproval(approvalId: string | null, decision: "approved" | "denied" | "expired", reason?: string): Promise<ArpMessage[]>;
  cancelRun(params: { grace_deadline: string; reason?: string }): ArpMessage;
  closeTransport(): void;
  takeOutboundMessages(): ArpMessage[];
  budgetSnapshot(): BudgetSnapshot;
}

/** sdk-ts ByteTransport subset (serve() side). */
export interface ByteTransport {
  readable: AsyncIterable<Uint8Array>;
  writable: { write(data: Uint8Array): void | Promise<void> };
}
