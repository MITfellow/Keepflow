// Package agentstore is the Go proof agent SDK (05 §9 G-01, App.C freeze):
// DefineAgent + Serve over ARP, with deterministic now/random/uuid, step
// replay memoization, tool.call, and non-streaming model.generate.
// Timers/signals/approvals/memory are honest ErrUnsupported stubs (M3+).
package agentstore

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/agentstore/sdk-go/arp"
	arpspec "github.com/agentstore/sdk-go/arp-spec"
)

// Handler is the agent run function: run(ctx) with ctx.Input (05 App.C).
type Handler func(ctx *Context, input map[string]any) (map[string]any, error)

// ToolRef binds a catalog tool by name with an idempotency tier (P-10).
type ToolRef struct {
	Name        string
	Idempotency string // "idempotent" (default) | "idempotent_with_key" | "non_idempotent"
}

// DefineToolRef binds a tool ref.
func DefineToolRef(name, idempotency string) ToolRef {
	if idempotency == "" {
		idempotency = "idempotent"
	}
	return ToolRef{Name: name, Idempotency: idempotency}
}

// Options are DefineAgent registration options.
type Options struct {
	Tiers    []string
	Tools    []string
	ToolRefs []ToolRef
}

// AgentDefinition is a registered agent.
type AgentDefinition struct {
	Name     string
	Handler  Handler
	Tiers    []string
	Tools    []string
	ToolRefs []ToolRef
}

// AgentDef is an alias for AgentDefinition.
type AgentDef = AgentDefinition

// DefineAgent registers an agent definition (P-60). Panics on programmer
// error (empty name or nil handler), mirroring the TS defineAgent throw.
func DefineAgent(name string, handler Handler, opts Options) AgentDefinition {
	if strings.TrimSpace(name) == "" {
		panic("agentstore: DefineAgent requires a non-empty name")
	}
	if handler == nil {
		panic("agentstore: DefineAgent requires a non-nil handler")
	}
	def := AgentDefinition{Name: name, Handler: handler, Tiers: opts.Tiers, Tools: opts.Tools, ToolRefs: opts.ToolRefs}
	return def
}

func (d AgentDefinition) declaredTools() map[string]string {
	out := make(map[string]string)
	for _, t := range d.Tools {
		if _, ok := out[t]; !ok {
			out[t] = "idempotent"
		}
	}
	for _, tr := range d.ToolRefs {
		tier := tr.Idempotency
		if tier == "" {
			tier = "idempotent"
		}
		out[tr.Name] = tier
	}
	return out
}

// RunSource is the generated run-source enum (production|developer_test|
// preview|eval|reviewer; host-set, ADR-0008).
type RunSource = arpspec.RunSource

const (
	RunSourceProduction    = arpspec.RunSourceProduction
	RunSourceDeveloperTest = arpspec.RunSourceDeveloperTest
	RunSourcePreview       = arpspec.RunSourcePreview
	RunSourceEval          = arpspec.RunSourceEval
	RunSourceReviewer      = arpspec.RunSourceReviewer
)

// RunMeta is the ctx.meta snapshot parsed from run_context (03 §6.4.5).
type RunMeta struct {
	RunID         string
	AgentID       string
	AgentVersion  string
	Source        string
	Attempt       int64
	ChainID       string
	SegmentSeq    int64
	ExecutionMode string
	GrantedScopes []string
	Raw           map[string]any
}

func metaFromRunContext(rc map[string]any) RunMeta {
	m := RunMeta{ExecutionMode: "durable", Attempt: 1, Raw: rc}
	if rc == nil {
		return m
	}
	getStr := func(k string) string {
		if s, ok := rc[k].(string); ok {
			return s
		}
		return ""
	}
	m.RunID = getStr("run_id")
	m.AgentID = getStr("agent_id")
	m.AgentVersion = getStr("agent_version")
	m.Source = getStr("source")
	if v, ok := numToInt64(rc["attempt"]); ok && v >= 1 {
		m.Attempt = v
	}
	m.ChainID = getStr("chain_id")
	if m.ChainID == "" {
		m.ChainID = m.RunID
	}
	if v, ok := numToInt64(rc["segment_seq"]); ok {
		m.SegmentSeq = v
	}
	if em := getStr("execution_mode"); em != "" {
		m.ExecutionMode = em
	}
	if scopes, ok := rc["granted_scopes"].([]any); ok {
		for _, s := range scopes {
			if str, ok := s.(string); ok {
				m.GrantedScopes = append(m.GrantedScopes, str)
			}
		}
	}
	return m
}

func numToInt64(v any) (int64, bool) {
	switch n := v.(type) {
	case float64:
		return int64(n), true
	case int:
		return int64(n), true
	case int64:
		return n, true
	case json.Number:
		i, err := n.Int64()
		return i, err == nil
	}
	return 0, false
}

// Context is the agent context passed to Handler (G-01 AgentContext).
type Context struct {
	Input map[string]any
	Meta  RunMeta

	client *arp.Client
	ctx    context.Context
	det    *DetRandom

	anchor    time.Time
	anchorSet bool

	declaredTiers []string
	declaredTools map[string]string // name -> idempotency tier (nil = undeclared/unchecked)

	stepCache    map[string]any
	stepErrCache map[string]*ArpError
	stepTimes    map[string]time.Time

	mu       sync.Mutex
	counters map[string]int
	stack    []string
}

// AgentContext is the G-01 sketch name for Context.
type AgentContext = Context

func newContext(client *arp.Client, runCtx context.Context, meta RunMeta, input map[string]any, tiers []string, tools map[string]string, cache map[string]any, errCache map[string]*ArpError, times map[string]time.Time, anchor time.Time, anchorSet bool) *Context {
	seed := meta.RunID
	if seed == "" {
		seed = "unknown-run"
	}
	det, _ := NewDetRandom(seed)
	if cache == nil {
		cache = map[string]any{}
	}
	if errCache == nil {
		errCache = map[string]*ArpError{}
	}
	if times == nil {
		times = map[string]time.Time{}
	}
	return &Context{
		Input: input, Meta: meta, client: client, ctx: runCtx, det: det,
		anchor: anchor, anchorSet: anchorSet,
		declaredTiers: tiers, declaredTools: tools,
		stepCache: cache, stepErrCache: errCache, stepTimes: times,
		counters: map[string]int{},
	}
}

// Context returns the run context (cancellation carrier for calls).
func (c *Context) Context() context.Context { return c.ctx }

// Done returns the run cancellation channel.
func (c *Context) Done() <-chan struct{} { return c.ctx.Done() }

// CancelRequested reports whether host cancel has fired.
func (c *Context) CancelRequested() bool { return c.ctx.Err() != nil }

// Now returns the anchored run time: the host run.start/run.resume anchor
// (started_at/event_time et al.) if present, else the latest recorded
// history event time consumed, else the zero time. It never reads the
// wall clock (recorded determinism, 04).
func (c *Context) Now() time.Time { return c.anchor }

// NowMs is Now in epoch milliseconds (0 when unanchored).
func (c *Context) NowMs() int64 {
	if !c.anchorSet {
		return 0
	}
	return c.anchor.UnixMilli()
}

// Random returns the next deterministic float in [0,1) (shared seq).
func (c *Context) Random() float64 { return c.det.NextFloat() }

// UUID returns the next deterministic UUIDv5-shaped string (shared seq).
func (c *Context) UUID() string { return c.det.NextUUID() }

// RandomInt returns a deterministic integer in [0, maxExclusive).
func (c *Context) RandomInt(maxExclusive uint64) (uint64, error) { return c.det.NextInt(maxExclusive) }

// StepPath returns the current step path ("" at root).
func (c *Context) StepPath() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.stack) == 0 {
		return ""
	}
	return c.stack[len(c.stack)-1]
}

func deepCopyJSON(v any) any {
	if v == nil {
		return nil
	}
	b, err := json.Marshal(v)
	if err != nil {
		return v
	}
	var out any
	if err := json.Unmarshal(b, &out); err != nil {
		return v
	}
	return out
}

// Step runs fn as a recorded step. On replay (resume with a seeded
// step.completed history cache for this step_path), fn is NOT executed
// and the recorded value (or recorded error) is returned. Step paths
// mirror the Python SDK: candidates parent/name#n, name#n, name.
func (c *Context) Step(name string, fn func() (any, error)) (any, error) {
	if strings.TrimSpace(name) == "" {
		return nil, &ArpError{Code: "invalid_argument", Message: "step name must be non-empty"}
	}
	if fn == nil {
		return nil, &ArpError{Code: "invalid_argument", Message: "step fn must be non-nil"}
	}
	parent := c.StepPath()
	key := parent + "\x00" + name
	c.mu.Lock()
	counter := c.counters[key]
	c.counters[key] = counter + 1
	c.mu.Unlock()
	stepPath := fmt.Sprintf("%s#%d", name, counter)
	if parent != "" {
		stepPath = parent + "/" + stepPath
	}
	for _, cand := range []string{stepPath, fmt.Sprintf("%s#%d", name, counter), name} {
		c.mu.Lock()
		if e, ok := c.stepErrCache[cand]; ok {
			errCopy := *e
			c.mu.Unlock()
			c.advanceAnchor(c.stepTimes[cand])
			return nil, &errCopy
		}
		if v, ok := c.stepCache[cand]; ok {
			copied := deepCopyJSON(v)
			t := c.stepTimes[cand]
			c.mu.Unlock()
			c.advanceAnchor(t)
			return copied, nil
		}
		c.mu.Unlock()
	}
	c.mu.Lock()
	c.stack = append(c.stack, stepPath)
	c.mu.Unlock()
	result, err := fn()
	c.mu.Lock()
	c.stack = c.stack[:len(c.stack)-1]
	if err == nil {
		c.stepCache[stepPath] = deepCopyJSON(result)
	}
	c.mu.Unlock()
	return result, err
}

func (c *Context) advanceAnchor(t time.Time) {
	if t.IsZero() {
		return
	}
	c.mu.Lock()
	if !c.anchorSet || t.After(c.anchor) {
		c.anchor = t
		c.anchorSet = true
	}
	c.mu.Unlock()
}

func (c *Context) toolCallAny(name string, args map[string]any, callerKey string) (any, error) {
	if strings.TrimSpace(name) == "" {
		return nil, &ArpError{Code: "invalid_argument", Message: "tool name must be non-empty"}
	}
	tier := "idempotent"
	if c.declaredTools != nil {
		t, ok := c.declaredTools[name]
		if !ok {
			return nil, &ArpError{Code: "permission_denied", Subcode: "tool_not_declared", Message: fmt.Sprintf("tool %q is not declared by this agent", name)}
		}
		tier = t
	}
	if tier == "idempotent_with_key" && callerKey == "" {
		return nil, &ArpError{Code: "invalid_argument", Subcode: "idempotency_key_required", Message: fmt.Sprintf("tool %q requires an idempotency key", name)}
	}
	if args == nil {
		args = map[string]any{}
	}
	target := map[string]any{"tool_id": name, "args": args}
	if callerKey != "" {
		target["caller_key"] = callerKey
	}
	wireKey, err := FingerprintCommand("tool.call", c.StepPath(), target)
	if err != nil {
		return nil, &ArpError{Code: "invalid_argument", Message: "tool.call fingerprint failed: " + err.Error()}
	}
	if c.client == nil {
		return nil, unsupportedError("tools.call without a connected host")
	}
	result, err := c.client.Call(c.ctx, "tool.call", map[string]any{"tool_id": name, "args": args},
		arp.CallOptions{StepPath: c.StepPath(), IdempotencyKey: wireKey})
	if err != nil {
		return nil, err
	}
	if result["streaming"] == true {
		return nil, &ArpError{Code: "tool_failed", Subcode: "streaming_unsupported", Message: fmt.Sprintf("tool %q returned a streaming result; streaming tools are not in the Go proof SDK", name)}
	}
	if v, ok := result["result"]; ok {
		return v, nil
	}
	return result, nil
}

// ToolCallAny calls a tool and returns the raw result value.
func (c *Context) ToolCallAny(name string, args map[string]any) (any, error) {
	return c.toolCallAny(name, args, "")
}

// ToolCall calls a tool; the result value is returned as a map (a non-map
// result is wrapped as {"result": value}; a nil result as {}).
func (c *Context) ToolCall(name string, args map[string]any) (map[string]any, error) {
	v, err := c.toolCallAny(name, args, "")
	if err != nil {
		return nil, err
	}
	return resultToMap(v), nil
}

// ToolCallWithKey calls a tool with a caller idempotency key (required for
// idempotent_with_key tools).
func (c *Context) ToolCallWithKey(name string, args map[string]any, callerKey string) (map[string]any, error) {
	v, err := c.toolCallAny(name, args, callerKey)
	if err != nil {
		return nil, err
	}
	return resultToMap(v), nil
}

func resultToMap(v any) map[string]any {
	if v == nil {
		return map[string]any{}
	}
	if m, ok := v.(map[string]any); ok {
		return m
	}
	return map[string]any{"result": v}
}

// CanonicalTier maps SDK tier aliases to canonical wire tiers (App.C).
func CanonicalTier(tier string) string {
	switch tier {
	case "fast":
		return "fast-small"
	case "reasoning":
		return "deep-reasoning"
	default:
		return tier
	}
}

func (c *Context) checkTier(tier string) (string, error) {
	canonical := CanonicalTier(tier)
	if len(c.declaredTiers) > 0 {
		allowed := map[string]bool{}
		for _, t := range c.declaredTiers {
			allowed[t] = true
			allowed[CanonicalTier(t)] = true
		}
		if !allowed[tier] && !allowed[canonical] {
			return "", &ArpError{Code: "permission_denied", Subcode: "model_tier_not_declared", Message: fmt.Sprintf("model tier %q is not declared by this agent", tier)}
		}
	}
	return canonical, nil
}

func (c *Context) modelGenerateWire(model string, messages []map[string]any) (map[string]any, error) {
	if c.client == nil {
		return nil, unsupportedError("model.generate without a connected host")
	}
	params := map[string]any{"model": model, "messages": messages}
	wireKey, err := FingerprintCommand("model.generate", c.StepPath(), params)
	if err != nil {
		return nil, &ArpError{Code: "invalid_argument", Message: "model.generate fingerprint failed: " + err.Error()}
	}
	result, err := c.client.Call(c.ctx, "model.generate", params,
		arp.CallOptions{StepPath: c.StepPath(), IdempotencyKey: wireKey})
	if err != nil {
		return nil, err
	}
	if result["streaming"] == true {
		return nil, &ArpError{Code: "model_failed", Subcode: "streaming_unsupported", Message: "model.generate returned a streaming result; streaming is not in the Go proof SDK"}
	}
	return result, nil
}

// ModelGenerate runs a non-streaming model.generate for prompt and returns
// the wire result map ({content, usage?, ...}).
func (c *Context) ModelGenerate(tier, prompt string) (map[string]any, error) {
	model, err := c.checkTier(tier)
	if err != nil {
		return nil, err
	}
	return c.modelGenerateWire(model, []map[string]any{{"role": "user", "content": prompt}})
}

// ModelGenerateText is ModelGenerate returning the content text.
func (c *Context) ModelGenerateText(tier, prompt string) (string, error) {
	res, err := c.ModelGenerate(tier, prompt)
	if err != nil {
		return "", err
	}
	return ContentToText(res["content"]), nil
}

// ContentToText extracts text from a model content value (string or parts).
func ContentToText(content any) string {
	switch v := content.(type) {
	case nil:
		return ""
	case string:
		return v
	case []any:
		var sb strings.Builder
		for _, part := range v {
			if m, ok := part.(map[string]any); ok {
				if t, ok := m["text"].(string); ok {
					sb.WriteString(t)
				}
			}
		}
		return sb.String()
	default:
		return fmt.Sprint(v)
	}
}

// ---- M3+ primitives: honest typed stubs (never fabricated) ----

// Sleep is a Timer stub (durable timers land in M3).
func (c *Context) Sleep(d time.Duration) error { return unsupportedError("sleep") }

// SleepUntil is a Timer stub (M3).
func (c *Context) SleepUntil(at time.Time) error { return unsupportedError("sleepUntil") }

// SignalSend is a Signal stub (M3+).
func (c *Context) SignalSend(name string, payload any) error { return unsupportedError("signal.send") }

// SignalWait is a Signal stub (M3+).
func (c *Context) SignalWait(name string) (any, error) { return nil, unsupportedError("signal.wait") }

// ApprovalOptions are approval.request inputs (stub surface).
type ApprovalOptions struct {
	Key       string
	Title     string
	TimeoutMs int64
	OnTimeout string
}

// ApprovalRequest is a HITL stub (M4).
func (c *Context) ApprovalRequest(opts ApprovalOptions) error {
	return unsupportedError("approval.request")
}

// MemoryGet is a Memory stub (M4).
func (c *Context) MemoryGet(key string) (any, error) { return nil, unsupportedError("memory.get") }

// MemoryPut is a Memory stub (M4).
func (c *Context) MemoryPut(key string, value any) error { return unsupportedError("memory.put") }

// MemoryDelete is a Memory stub (M4).
func (c *Context) MemoryDelete(key string) error { return unsupportedError("memory.delete") }

// MemoryList is a Memory stub (M4).
func (c *Context) MemoryList(prefix string) (any, error) { return nil, unsupportedError("memory.list") }

// MemoryQuery is a Memory stub (M4).
func (c *Context) MemoryQuery(prefix string) (any, error) {
	return nil, unsupportedError("memory.query")
}

// ---------------- history / step cache ----------------

func parseAnchorValue(v any) (time.Time, bool) {
	switch val := v.(type) {
	case string:
		if val == "" {
			return time.Time{}, false
		}
		if t, err := time.Parse(time.RFC3339Nano, val); err == nil {
			return t, true
		}
		if t, err := time.Parse(time.RFC3339, val); err == nil {
			return t, true
		}
	case float64:
		if val != 0 {
			return time.UnixMilli(int64(val)).UTC(), true
		}
	case int:
		if val != 0 {
			return time.UnixMilli(int64(val)).UTC(), true
		}
	case int64:
		if val != 0 {
			return time.UnixMilli(val).UTC(), true
		}
	}
	return time.Time{}, false
}

var anchorKeys = []string{"event_time", "started_at", "startedAt", "run_started_at"}

func extractAnchor(params, runContext map[string]any, events []any) (time.Time, bool) {
	for _, src := range []map[string]any{params, runContext} {
		for _, k := range anchorKeys {
			if t, ok := parseAnchorValue(src[k]); ok {
				return t, true
			}
		}
	}
	if ri, ok := params["replay_info"].(map[string]any); ok {
		for _, k := range []string{"started_at", "event_time", "run_started_at"} {
			if t, ok := parseAnchorValue(ri[k]); ok {
				return t, true
			}
		}
	}
	for _, ev := range events {
		m, ok := ev.(map[string]any)
		if !ok {
			continue
		}
		for _, k := range []string{"recorded_at", "event_time", "started_at", "time", "timestamp"} {
			if t, ok := parseAnchorValue(m[k]); ok {
				return t, true
			}
		}
		if payload, ok := m["payload"].(map[string]any); ok {
			for _, k := range append(append([]string{}, anchorKeys...), "recorded_at") {
				if t, ok := parseAnchorValue(payload[k]); ok {
					return t, true
				}
			}
		}
	}
	return time.Time{}, false
}

func errorFromHistoryMap(m map[string]any) *ArpError {
	code, _ := m["code"].(string)
	if code == "" {
		code = "internal"
	}
	msg, _ := m["message"].(string)
	e := &ArpError{Code: code, Message: msg}
	if d, ok := m["details"].(map[string]any); ok {
		if s, ok := d["subcode"].(string); ok {
			e.Subcode = s
		}
	}
	if r, ok := m["retryable"].(bool); ok {
		e.Retryable = r
	}
	return e
}

// ExtractStepCache builds the resume step cache from history events and/or
// a direct {step_path: result} mapping, mirroring the Python SDK
// (extract_step_cache): step.completed events (and tolerant result-bearing
// shapes) keyed by step_path. command.scheduled entries are skipped.
func ExtractStepCache(events []any, direct map[string]any) (map[string]any, map[string]*ArpError, map[string]time.Time) {
	cache := map[string]any{}
	errCache := map[string]*ArpError{}
	times := map[string]time.Time{}
	record := func(path string, result any, errMap map[string]any, recordedAt any) {
		if path == "" {
			return
		}
		if result != nil || errMap == nil {
			cache[path] = deepCopyJSON(result)
			delete(errCache, path)
		}
		if errMap != nil {
			errCache[path] = errorFromHistoryMap(errMap)
			delete(cache, path)
		}
		if t, ok := parseAnchorValue(recordedAt); ok {
			times[path] = t
		}
	}
	for path, entry := range direct {
		if m, ok := entry.(map[string]any); ok {
			isWrapper := false
			for k := range m {
				switch k {
				case "result", "value", "output", "recorded_at":
				default:
					isWrapper = false
					goto nextDirect
				}
				isWrapper = true
			}
		nextDirect:
			if isWrapper {
				var v any
				for _, k := range []string{"result", "value", "output"} {
					if val, has := m[k]; has {
						v = val
						break
					}
				}
				record(path, v, nil, m["recorded_at"])
				continue
			}
		}
		record(path, entry, nil, nil)
	}
	for _, evAny := range events {
		ev, ok := evAny.(map[string]any)
		if !ok {
			continue
		}
		kind, _ := ev["kind"].(string)
		if kind == "" {
			kind, _ = ev["type"].(string)
		}
		payload, _ := ev["payload"].(map[string]any)
		stepPath, _ := ev["step_path"].(string)
		if stepPath == "" {
			stepPath, _ = ev["stepPath"].(string)
		}
		if stepPath == "" && payload != nil {
			stepPath, _ = payload["step_path"].(string)
			if stepPath == "" {
				stepPath, _ = payload["stepPath"].(string)
			}
		}
		if stepPath == "" {
			continue
		}
		if strings.Contains(kind, "scheduled") && !strings.Contains(kind, "completed") {
			// TS-style appended step.end records carry the step value;
			// other command.scheduled entries record commands, not
			// completions, and are skipped (Python extract parity).
			if payload != nil && (payload["type"] == "step.end" || payload["type"] == "step.completed") {
				if val, has := payload["value"]; has {
					record(stepPath, val, nil, payload["recorded_at"])
				} else if val, has := payload["result"]; has {
					record(stepPath, val, nil, payload["recorded_at"])
				} else if em, ok := payload["error"].(map[string]any); ok {
					record(stepPath, nil, em, payload["recorded_at"])
				}
			}
			continue
		}
		var result any
		hasResult := false
		for _, src := range []map[string]any{ev, payload} {
			if src == nil {
				continue
			}
			for _, k := range []string{"result", "value", "output"} {
				if val, has := src[k]; has {
					result = val
					hasResult = true
					break
				}
			}
			if hasResult {
				break
			}
		}
		var errMap map[string]any
		for _, src := range []map[string]any{ev, payload} {
			if src == nil {
				continue
			}
			if em, ok := src["error"].(map[string]any); ok {
				errMap = em
				break
			}
		}
		if !hasResult && errMap == nil {
			continue
		}
		recordedAt := ev["recorded_at"]
		if payload != nil && recordedAt == nil {
			recordedAt = payload["recorded_at"]
		}
		if errMap != nil && !hasResult {
			record(stepPath, nil, errMap, recordedAt)
		} else {
			record(stepPath, result, nil, recordedAt)
		}
	}
	return cache, errCache, times
}

func eventsFromParams(params map[string]any) []any {
	for _, k := range []string{"history", "events", "history_events"} {
		if v, ok := params[k].([]any); ok {
			return append([]any(nil), v...)
		}
	}
	return nil
}

func inputFromEvents(events []any) (map[string]any, bool) {
	// Recorded run.input command (TS splitRecordedInput).
	for _, evAny := range events {
		ev, ok := evAny.(map[string]any)
		if !ok {
			continue
		}
		payload, _ := ev["payload"].(map[string]any)
		if payload != nil && payload["type"] == "run.input" {
			if m, ok := payload["result"].(map[string]any); ok {
				return m, true
			}
		}
	}
	// Header/started events, then any event carrying input (Python tolerant).
	for _, pass := range []bool{true, false} {
		for _, evAny := range events {
			ev, ok := evAny.(map[string]any)
			if !ok {
				continue
			}
			kind, _ := ev["kind"].(string)
			if pass && !strings.Contains(kind, "started") && !strings.Contains(kind, "header") {
				continue
			}
			payload, _ := ev["payload"].(map[string]any)
			for _, src := range []map[string]any{payload, ev} {
				if src == nil {
					continue
				}
				if m, ok := src["input"].(map[string]any); ok {
					return m, true
				}
			}
		}
	}
	return nil, false
}

// ---------------- serve loop ----------------

// ServeOptions configure ServeWithOptions.
type ServeOptions struct {
	Capabilities     []string
	Sdk              arp.SdkInfo
	MaxFrameBytes    int
	HandshakeTimeout time.Duration
	// FetchHistoryOnStart fetches paginated history.read on run.start too
	// (TS parity). Default false: fresh starts use embedded history only,
	// keeping the hello contract wire (initialize -> tool.call ->
	// run.complete) exact; run.resume always fetches when granted.
	FetchHistoryOnStart bool
	History             []any
	HistoryCache        map[string]any
}

// DefaultServeOptions returns the proof defaults.
func DefaultServeOptions() ServeOptions { return ServeOptions{} }

type serveState struct {
	mu          sync.Mutex
	inProgress  bool
	cancel      context.CancelFunc
	runDone     chan struct{}
	runDoneOnce sync.Once
}

func (s *serveState) finishRun() { s.runDoneOnce.Do(func() { close(s.runDone) }) }

// Serve runs the agent side of ARP over rw until the run terminates or the
// transport closes. rw is typically a stdio pair (stdin reader + stdout
// writer); stdout is the wire.
func Serve(rw io.ReadWriter, def AgentDefinition) error {
	return ServeWithOptions(rw, def, ServeOptions{})
}

// ServeWithOptions is Serve with options.
func ServeWithOptions(rw io.ReadWriter, def AgentDefinition, opts ServeOptions) error {
	return serveInternal(rw, def, opts)
}

func serveInternal(rw io.ReadWriter, def AgentDefinition, opts ServeOptions) error {
	client := arp.NewClient(rw, arp.Options{
		Sdk:              opts.Sdk,
		Capabilities:     opts.Capabilities,
		MaxFrameBytes:    opts.MaxFrameBytes,
		HandshakeTimeout: opts.HandshakeTimeout,
	})
	st := &serveState{runDone: make(chan struct{})}
	declared := def.declaredTools()
	var declaredPtr map[string]string
	if len(def.Tools) > 0 || len(def.ToolRefs) > 0 {
		declaredPtr = declared
	}

	client.OnNotification(func(msg *arp.Message) {
		if msg.MethodString() == "cancel" {
			st.mu.Lock()
			cancel := st.cancel
			st.mu.Unlock()
			if cancel != nil {
				cancel()
			}
		}
	})

	var hsRef atomic.Pointer[arp.HandshakeResult]
	client.OnRequest(func(msg *arp.Message) (map[string]any, error) {
		method := msg.MethodString()
		params := msg.Params
		if params == nil {
			params = map[string]any{}
		}
		switch method {
		case "ping":
			return map[string]any{}, nil
		case "shutdown.prepare":
			st.mu.Lock()
			ready := !st.inProgress
			st.mu.Unlock()
			return map[string]any{"ready": ready}, nil
		case "query.invoke":
			return nil, unsupportedError("query.invoke")
		case "run.start", "run.resume":
			st.mu.Lock()
			if st.inProgress {
				st.mu.Unlock()
				return nil, &ArpError{Code: "conflict", Subcode: "run_in_progress", Message: "a run is already in progress on this session"}
			}
			st.inProgress = true
			st.mu.Unlock()
			go executeRun(client, st, def, opts, &hsRef, declaredPtr, params, method == "run.resume")
			return map[string]any{}, nil
		default:
			return nil, &ArpError{Code: "unsupported", Message: "unsupported host request: " + method}
		}
	})

	hs, err := client.Handshake(context.Background())
	if err != nil {
		return err
	}
	hsRef.Store(hs)

	select {
	case <-st.runDone:
		return nil
	case <-client.Done():
		select {
		case <-st.runDone:
			return nil
		default:
		}
		if fe := client.Fatal(); fe != nil {
			// Clean EOF before any run is a normal shutdown for the
			// shutdown.prepare path; a fatal protocol error is not.
			if ae := arp.AsArpError(fe); ae != nil && ae.Code == "protocol_error" {
				return fe
			}
		}
		return nil
	}
}

func containsStr(list []string, want string) bool {
	for _, s := range list {
		if s == want {
			return true
		}
	}
	return false
}

func fetchHistory(ctx context.Context, client *arp.Client) []any {
	var events []any
	after := int64(-1)
	for {
		page, err := client.Call(ctx, "history.read", map[string]any{"after_event_seq": after, "limit": 100}, arp.CallOptions{})
		if err != nil {
			return events
		}
		pageEvents, _ := page["events"].([]any)
		for _, ev := range pageEvents {
			events = append(events, ev)
			if m, ok := ev.(map[string]any); ok {
				if id, ok := numToInt64(m["event_id"]); ok && id > after {
					after = id
				}
			}
		}
		if page["has_more"] != true || len(pageEvents) == 0 {
			break
		}
	}
	return events
}

func executeRun(client *arp.Client, st *serveState, def AgentDefinition, opts ServeOptions, hsPtr *atomic.Pointer[arp.HandshakeResult], declaredTools map[string]string, params map[string]any, isResume bool) {
	runCtx, cancel := context.WithCancel(context.Background())
	st.mu.Lock()
	st.cancel = cancel
	st.mu.Unlock()
	defer func() {
		st.mu.Lock()
		st.inProgress = false
		st.cancel = nil
		st.mu.Unlock()
		cancel()
		st.finishRun()
	}()

	// The host may send run.start the instant it sees `initialized`,
	// which the client emits before serveInternal stores the handshake
	// result. Wait briefly for the store (bounded), then fall back to an
	// empty result rather than dereferencing nil.
	hs := hsPtr.Load()
	for i := 0; hs == nil && i < 1000; i++ {
		time.Sleep(time.Millisecond)
		hs = hsPtr.Load()
	}
	if hs == nil {
		hs = &arp.HandshakeResult{}
	}

	granted := hs.GrantedCapabilities
	runContext := hs.RunContext
	// Bind run_id/attempt from run params when the host provides them.
	if rid, ok := params["run_id"].(string); ok && rid != "" {
		att := int64(1)
		if a, ok2 := numToInt64(params["attempt"]); ok2 && a >= 1 {
			att = a
		} else if a, ok2 := numToInt64(runContext["attempt"]); ok2 && a >= 1 {
			att = a
		}
		client.BindRun(rid, att)
	}

	embedded := eventsFromParams(params)
	var fetched []any
	if (isResume || opts.FetchHistoryOnStart) && containsStr(granted, "durable_replay") {
		fetched = fetchHistory(runCtx, client)
	}
	allEvents := append(append([]any(nil), embedded...), fetched...)

	var direct map[string]any
	if dc, ok := params["history_cache"].(map[string]any); ok {
		direct = dc
	}
	cache, errCache, times := ExtractStepCache(allEvents, direct)
	if len(opts.History) > 0 || len(opts.HistoryCache) > 0 {
		extraCache, extraErr, extraTimes := ExtractStepCache(opts.History, opts.HistoryCache)
		for k, v := range extraCache {
			cache[k] = v
		}
		for k, v := range extraErr {
			errCache[k] = v
		}
		for k, v := range extraTimes {
			times[k] = v
		}
	}

	meta := metaFromRunContext(runContext)
	if rid, ok := params["run_id"].(string); ok && rid != "" {
		meta.RunID = rid
	}
	if a, ok := numToInt64(params["attempt"]); ok && a >= 1 {
		meta.Attempt = a
	}

	terminalCtx, terminalCancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer terminalCancel()

	fail := func(err error) {
		ae := arp.AsArpError(err)
		paramsOut := map[string]any{"code": RunFailCodeFor(err), "message": err.Error()}
		if ae != nil && ae.Subcode != "" {
			paramsOut["details"] = map[string]any{"subcode": ae.Subcode}
		}
		_, _ = client.Call(terminalCtx, "run.fail", paramsOut,
			arp.CallOptions{IdempotencyKey: SHA256Hex([]byte(meta.RunID + "|run.fail"))})
	}

	// Input: run params first, then recorded input from history.
	var input map[string]any
	inputFound := false
	for _, k := range []string{"input", "initial_input"} {
		if v, has := params[k]; has {
			if m, ok := v.(map[string]any); ok {
				input = m
				inputFound = true
			} else if v != nil {
				fail(&ArpError{Code: "invalid_argument", Subcode: "input_not_object", Message: "run input must be a JSON object"})
				return
			}
			break
		}
	}
	if !inputFound {
		if m, ok := inputFromEvents(allEvents); ok {
			input = m
			inputFound = true
		}
	}
	if !inputFound {
		input = map[string]any{}
	}

	anchor, anchorSet := extractAnchor(params, runContext, allEvents)
	ctx := newContext(client, runCtx, meta, input, def.Tiers, declaredTools, cache, errCache, times, anchor, anchorSet)

	output, herr := def.Handler(ctx, input)
	if herr != nil {
		fail(herr)
		return
	}
	if output == nil {
		output = map[string]any{}
	}
	_, _ = client.Call(terminalCtx, "run.complete", map[string]any{"output": output},
		arp.CallOptions{IdempotencyKey: SHA256Hex([]byte(meta.RunID + "|run.complete"))})
}
