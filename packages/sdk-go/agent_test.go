package agentstore_test

import (
	"context"
	"io"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	agentstore "github.com/agentstore/sdk-go"
	"github.com/agentstore/sdk-go/arp"
)

type pipeRW struct {
	io.Reader
	io.Writer
}

type capturedTool struct {
	params map[string]any
	idem   string
	step   string
}

type hostState struct {
	mu            sync.Mutex
	initParams    map[string]any
	toolCalls     []capturedTool
	historyParams []map[string]any

	initializedCh chan struct{}
	completeCh    chan map[string]any
	failCh        chan map[string]any
	initOnce      sync.Once
}

type hostConfig struct {
	runID     string
	attempt   int64
	historyFn func(params map[string]any) (map[string]any, error)
	summaryFn func(text string) string
}

func setupHost(t *testing.T, hostRW io.ReadWriter, cfg hostConfig) (*arp.Client, *hostState) {
	t.Helper()
	st := &hostState{
		initializedCh: make(chan struct{}),
		completeCh:    make(chan map[string]any, 4),
		failCh:        make(chan map[string]any, 4),
	}
	client := arp.NewClient(hostRW, arp.Options{})
	client.OnNotification(func(msg *arp.Message) {
		if msg.MethodString() == "initialized" {
			st.initOnce.Do(func() { close(st.initializedCh) })
		}
	})
	client.OnRequest(func(msg *arp.Message) (map[string]any, error) {
		params := msg.Params
		if params == nil {
			params = map[string]any{}
		}
		switch msg.MethodString() {
		case "initialize":
			st.mu.Lock()
			st.initParams = params
			st.mu.Unlock()
			return map[string]any{
				"selected_version":     "arp/1",
				"granted_capabilities": []string{"durable_replay"},
				"limits":               map[string]any{"max_frame_bytes": float64(1048576)},
				"run_context": map[string]any{
					"run_id": cfg.runID, "attempt": float64(cfg.attempt),
					"agent_id": "com.example.summarizer", "agent_version": "1.0.0",
					"source": "developer_test", "execution_mode": "durable",
					"replay_info": map[string]any{"is_replay": cfg.attempt > 1, "history_event_count": float64(0), "resume_seq": float64(1)},
				},
			}, nil
		case "tool.call":
			text, _ := params["args"].(map[string]any)["text"].(string)
			cap := capturedTool{params: params, step: msg.Meta.StepPath}
			if msg.Meta.IdempotencyKey != nil {
				cap.idem = *msg.Meta.IdempotencyKey
			}
			st.mu.Lock()
			st.toolCalls = append(st.toolCalls, cap)
			st.mu.Unlock()
			summary := "summarized:" + text
			if cfg.summaryFn != nil {
				summary = cfg.summaryFn(text)
			}
			return map[string]any{"result": map[string]any{"summary": summary}}, nil
		case "history.read":
			st.mu.Lock()
			st.historyParams = append(st.historyParams, params)
			st.mu.Unlock()
			if cfg.historyFn != nil {
				return cfg.historyFn(params)
			}
			return map[string]any{"events": []any{}, "has_more": false}, nil
		case "run.complete":
			st.completeCh <- params
			return map[string]any{}, nil
		case "run.fail":
			st.failCh <- params
			return map[string]any{}, nil
		}
		return nil, &arp.ArpError{Code: "unsupported", Message: "host: unsupported " + msg.MethodString()}
	})
	return client, st
}

type sessionResult struct {
	complete      map[string]any
	fail          map[string]any
	toolCalls     []capturedTool
	historyParams []map[string]any
	initParams    map[string]any
}

func runSession(t *testing.T, def agentstore.AgentDefinition, cfg hostConfig, startMethod string, startParams map[string]any) sessionResult {
	t.Helper()
	a2hR, a2hW := io.Pipe()
	h2aR, h2aW := io.Pipe()
	agentRW := pipeRW{h2aR, a2hW}
	hostRW := pipeRW{a2hR, h2aW}
	hostClient, st := setupHost(t, hostRW, cfg)

	serveErr := make(chan error, 1)
	go func() { serveErr <- agentstore.Serve(agentRW, def) }()

	select {
	case <-st.initializedCh:
	case <-time.After(10 * time.Second):
		t.Fatal("timeout waiting for initialized")
	}
	startErr := make(chan error, 1)
	go func() {
		_, err := hostClient.Call(context.Background(), startMethod, startParams, arp.CallOptions{})
		startErr <- err
	}()

	var res sessionResult
	select {
	case res.complete = <-st.completeCh:
	case res.fail = <-st.failCh:
		t.Fatalf("unexpected run.fail: %v", res.fail)
	case <-time.After(10 * time.Second):
		t.Fatal("timeout waiting for run.complete")
	}
	select {
	case err := <-serveErr:
		if err != nil {
			t.Fatalf("Serve error: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("timeout waiting for Serve to return")
	}
	if err := <-startErr; err != nil {
		t.Fatalf("start call error: %v", err)
	}
	_ = h2aW.Close()
	st.mu.Lock()
	res.toolCalls = append([]capturedTool(nil), st.toolCalls...)
	res.historyParams = append([]map[string]any(nil), st.historyParams...)
	res.initParams = st.initParams
	st.mu.Unlock()
	return res
}

const testRunID = "11111111-1111-4111-8111-111111111111"

func summarizerDef(stepExec *atomic.Int32) agentstore.AgentDefinition {
	return agentstore.DefineAgent("com.example.summarizer", func(ctx *agentstore.Context, input map[string]any) (map[string]any, error) {
		text, _ := input["text"].(string)
		v, err := ctx.Step("summarize", func() (any, error) {
			stepExec.Add(1)
			return ctx.ToolCall("text.summarize", map[string]any{"text": text})
		})
		if err != nil {
			return nil, err
		}
		m, _ := v.(map[string]any)
		summary, _ := m["summary"].(string)
		return map[string]any{"summary": summary}, nil
	}, agentstore.Options{Tiers: []string{"fast"}, Tools: []string{"text.summarize"}})
}

func TestServeE2EFreshRun(t *testing.T) {
	var stepExec atomic.Int32
	def := summarizerDef(&stepExec)
	res := runSession(t, def, hostConfig{runID: testRunID, attempt: 1}, "run.start", map[string]any{
		"run_id": testRunID, "attempt": float64(1),
		"input":      map[string]any{"text": "hello world"},
		"started_at": "2026-12-09T12:00:00Z",
	})

	// Handshake shape.
	if res.initParams == nil {
		t.Fatal("no initialize captured")
	}
	if sv, _ := res.initParams["supported_versions"].([]any); len(sv) != 1 || sv[0] != "arp/1" {
		t.Fatalf("supported_versions = %v", res.initParams["supported_versions"])
	}
	sdk, _ := res.initParams["sdk"].(map[string]any)
	if sdk["name"] != "agentstore-sdk-go" || sdk["version"] != "0.1.0" || sdk["language"] != "go" {
		t.Fatalf("sdk = %v", sdk)
	}
	if sdk["runtime_version"] == nil || sdk["runtime_version"] == "" {
		t.Fatalf("sdk.runtime_version missing: %v", sdk)
	}
	if mf, ok := res.initParams["max_frame_bytes"].(float64); !ok || mf <= 0 {
		t.Fatalf("max_frame_bytes = %v", res.initParams["max_frame_bytes"])
	}

	// Tool call + idempotency fingerprint.
	if len(res.toolCalls) != 1 {
		t.Fatalf("toolCalls = %d, want 1", len(res.toolCalls))
	}
	tc := res.toolCalls[0]
	if tc.params["tool_id"] != "text.summarize" {
		t.Fatalf("tool_id = %v", tc.params["tool_id"])
	}
	if tc.step != "summarize#0" {
		t.Fatalf("tool step_path = %q, want summarize#0", tc.step)
	}
	wantKey, err := agentstore.FingerprintCommand("tool.call", "summarize#0", map[string]any{
		"tool_id": "text.summarize", "args": map[string]any{"text": "hello world"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if tc.idem != wantKey {
		t.Fatalf("idempotency_key = %s, want %s", tc.idem, wantKey)
	}
	if stepExec.Load() != 1 {
		t.Fatalf("stepExec = %d, want 1", stepExec.Load())
	}

	// Terminal output.
	out, _ := res.complete["output"].(map[string]any)
	if out["summary"] != "summarized:hello world" {
		t.Fatalf("run.complete output = %v", res.complete["output"])
	}
}

func TestServeReplaySkipsStepExecution(t *testing.T) {
	// Run 1 (fresh): executes once.
	var exec1 atomic.Int32
	res1 := runSession(t, summarizerDef(&exec1), hostConfig{runID: testRunID, attempt: 1}, "run.start", map[string]any{
		"run_id": testRunID, "attempt": float64(1), "input": map[string]any{"text": "hello world"},
	})
	if exec1.Load() != 1 || len(res1.toolCalls) != 1 {
		t.Fatalf("run1 exec=%d tools=%d", exec1.Load(), len(res1.toolCalls))
	}

	// Run 2 (resume): history.read paginated; step.completed seeded.
	var exec2 atomic.Int32
	historyFn := func(params map[string]any) (map[string]any, error) {
		after, _ := params["after_event_seq"].(float64)
		if after < 0 {
			return map[string]any{
				"events": []any{
					map[string]any{
						"event_id": float64(7), "kind": "step.completed", "step_path": "summarize#0",
						"payload": map[string]any{"result": map[string]any{"summary": "cached summary"}},
					},
				},
				"has_more": true,
			}, nil
		}
		return map[string]any{"events": []any{}, "has_more": false}, nil
	}
	res2 := runSession(t, summarizerDef(&exec2), hostConfig{runID: testRunID, attempt: 2, historyFn: historyFn}, "run.resume", map[string]any{
		"run_id": testRunID, "attempt": float64(2), "input": map[string]any{"text": "different text"},
	})

	if exec2.Load() != 0 {
		t.Fatalf("replay executed step fn %d times, want 0", exec2.Load())
	}
	if len(res2.toolCalls) != 0 {
		t.Fatalf("replay sent %d tool.calls, want 0", len(res2.toolCalls))
	}
	if len(res2.historyParams) != 2 {
		t.Fatalf("history.read calls = %d, want 2 (paginated)", len(res2.historyParams))
	}
	if after, _ := res2.historyParams[1]["after_event_seq"].(float64); after != 7 {
		t.Fatalf("second history.read after_event_seq = %v, want 7", res2.historyParams[1]["after_event_seq"])
	}
	out, _ := res2.complete["output"].(map[string]any)
	if out["summary"] != "cached summary" {
		t.Fatalf("replay output = %v, want cached summary", res2.complete["output"])
	}
}

func TestExtractStepCacheShapes(t *testing.T) {
	events := []any{
		map[string]any{"kind": "command.scheduled", "step_path": "a#0", "payload": map[string]any{"result": "ignored"}},
		map[string]any{"kind": "step.completed", "step_path": "b#0", "payload": map[string]any{"result": "kept"}},
		map[string]any{"kind": "command.scheduled", "payload": map[string]any{"type": "step.end", "step_path": "d#0", "value": "ts-step-value"}},
	}
	cache, _, _ := agentstore.ExtractStepCache(events, map[string]any{"c#0": "direct"})
	if _, ok := cache["a#0"]; ok {
		t.Fatal("command.scheduled should be skipped")
	}
	if cache["b#0"] != "kept" {
		t.Fatalf("b#0 = %v, want kept", cache["b#0"])
	}
	if cache["c#0"] != "direct" {
		t.Fatalf("c#0 = %v, want direct", cache["c#0"])
	}
	if cache["d#0"] != "ts-step-value" {
		t.Fatalf("d#0 = %v, want ts-step-value", cache["d#0"])
	}
}
