// Package arp is the Layer 0 ARP client (03 §6.2–§6.4, §6.6): length-
// prefixed framing over an io.ReadWriter, JSON-RPC envelope with
// per-direction seq tracking, initialize handshake, id-correlated calls,
// notifications, and minimal consumer streams.
//
// Direction note: initialize is always an Agent->Host request; both Dial
// (generic client) and agentstore.Serve initiate it.
package arp

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	arpspec "github.com/agentstore/sdk-go/arp-spec"
)

var validLabels = map[string]bool{"secret": true, "tainted": true, "pii": true, "trusted": true}

// TraceContext mirrors the generated trace shape.
type TraceContext struct {
	Traceparent string `json:"traceparent"`
	Tracestate  string `json:"tracestate,omitempty"`
}

// Meta is the wire meta (03 §6.3.2). RunID/Attempt/Deadline/IdempotencyKey
// are pointers so pre-handshake nulls are emitted faithfully.
type Meta struct {
	Seq            int64        `json:"seq"`
	RunID          *string      `json:"run_id"`
	Attempt        *int64       `json:"attempt"`
	StepPath       string       `json:"step_path"`
	Trace          TraceContext `json:"trace"`
	Deadline       *string      `json:"deadline"`
	IdempotencyKey *string      `json:"idempotency_key"`
	Labels         []string     `json:"labels"`
}

// ToGenerated converts to the generated Meta shape (common.go).
func (m Meta) ToGenerated() arpspec.Meta {
	g := arpspec.Meta{
		Seq:      m.Seq,
		StepPath: arpspec.StepPath(m.StepPath),
		Trace:    arpspec.TraceContext{Traceparent: m.Trace.Traceparent, Tracestate: m.Trace.Tracestate},
	}
	if m.RunID != nil {
		g.RunID = *m.RunID
	}
	if m.Attempt != nil {
		g.Attempt = *m.Attempt
	}
	if m.Deadline != nil {
		g.Deadline = arpspec.Timestamp(*m.Deadline)
	}
	if m.IdempotencyKey != nil {
		g.IdempotencyKey = *m.IdempotencyKey
	}
	for _, l := range m.Labels {
		g.Labels = append(g.Labels, arpspec.LabelsItem(l))
	}
	return g
}

// WireError is the JSON-RPC error object; Data carries the ARP ErrorBody.
type WireError struct {
	Code    int64           `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

// Message is one de-framed ARP envelope.
type Message struct {
	JSONRPC string         `json:"jsonrpc"`
	ID      *string        `json:"id,omitempty"`
	Method  *string        `json:"method,omitempty"`
	Params  map[string]any `json:"params,omitempty"`
	Result  map[string]any `json:"result,omitempty"`
	Error   *WireError     `json:"error,omitempty"`
	Meta    Meta           `json:"meta"`
}

func (m *Message) IDString() string {
	if m == nil || m.ID == nil {
		return ""
	}
	return *m.ID
}

func (m *Message) MethodString() string {
	if m == nil || m.Method == nil {
		return ""
	}
	return *m.Method
}

func (m *Message) IsRequest() bool      { return m != nil && m.Method != nil && m.ID != nil }
func (m *Message) IsNotification() bool { return m != nil && m.Method != nil && m.ID == nil }
func (m *Message) IsResponse() bool     { return m != nil && m.Method == nil && m.ID != nil }

// RequestHandler answers inbound requests; the returned map is the result.
type RequestHandler func(msg *Message) (map[string]any, error)

// NotificationHandler consumes inbound notifications.
type NotificationHandler func(msg *Message)

// CallOptions are per-call meta inputs.
type CallOptions struct {
	StepPath       string
	IdempotencyKey string
	Labels         []string
	Timeout        time.Duration
	Deadline       time.Time
}

// NotifyOptions are per-notification meta inputs.
type NotifyOptions struct {
	StepPath string
	Labels   []string
	Deadline time.Time
}

// SdkInfo is the initialize sdk block.
type SdkInfo struct {
	Name           string `json:"name"`
	Version        string `json:"version"`
	Language       string `json:"language"`
	RuntimeVersion string `json:"runtime_version"`
}

// HandshakeResult is the parsed initialize result.
type HandshakeResult struct {
	SelectedVersion     string
	GrantedCapabilities []string
	Limits              map[string]any
	RunContext          map[string]any
	Raw                 map[string]any
}

// Options configure a Client.
type Options struct {
	Sdk           SdkInfo
	Capabilities  []string
	MaxFrameBytes int
	// HandshakeTimeout bounds the initialize Call when ctx has no deadline.
	HandshakeTimeout time.Duration
}

func (o Options) withDefaults() Options {
	if o.Sdk.Name == "" {
		o.Sdk.Name = "agentstore-sdk-go"
	}
	if o.Sdk.Version == "" {
		o.Sdk.Version = "0.1.0"
	}
	if o.Sdk.Language == "" {
		o.Sdk.Language = "go"
	}
	if o.Sdk.RuntimeVersion == "" {
		o.Sdk.RuntimeVersion = runtime.Version()
	}
	if len(o.Capabilities) == 0 {
		o.Capabilities = []string{string(arpspec.CapabilityDurableReplay)}
	}
	if o.MaxFrameBytes <= 0 {
		o.MaxFrameBytes = DefaultMaxFrameBytes
	}
	if o.HandshakeTimeout <= 0 {
		o.HandshakeTimeout = 15 * time.Second
	}
	return o
}

type pendingRequest struct {
	id     string
	method string
	ch     chan pendingResult
}
type pendingResult struct {
	result map[string]any
	err    error
}

// Client is one ARP session over one io.ReadWriter.
type Client struct {
	rw   io.ReadWriter
	opts Options

	decoder *FrameDecoder
	maxProp atomic.Int64

	writeMu sync.Mutex
	seqMu   sync.Mutex
	outSeq  int64

	bindMu  sync.RWMutex
	runID   *string
	attempt *int64

	mu              sync.Mutex
	pending         map[string]*pendingRequest
	requestHandler  RequestHandler
	notifHandler    NotificationHandler
	consumerStreams map[string]*Stream
	producerStreams map[string]bool
	fatalErr        error
	unmatched       int64
	handshake       *HandshakeResult

	done     chan struct{}
	doneOnce sync.Once
}

func mintTraceparent() string {
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		// crypto/rand failure is practically unreachable; fall back to zeros
		// (still syntactically a traceparent shape).
	}
	return "00-" + hex.EncodeToString(b[:16]) + "-" + hex.EncodeToString(b[16:]) + "-01"
}

// NewClient creates a session and starts the receive loop. Call Handshake
// (or use Dial) before any other message.
func NewClient(rw io.ReadWriter, opts Options) *Client {
	opts = opts.withDefaults()
	c := &Client{
		rw:              rw,
		opts:            opts,
		decoder:         NewFrameDecoder(opts.MaxFrameBytes),
		pending:         make(map[string]*pendingRequest),
		consumerStreams: make(map[string]*Stream),
		done:            make(chan struct{}),
	}
	c.maxProp.Store(int64(opts.MaxFrameBytes))
	go c.readLoop()
	return c
}

// Dial creates a client and performs the handshake.
func Dial(rw io.ReadWriter, opts Options) (*Client, *HandshakeResult, error) {
	c := NewClient(rw, opts)
	hs, err := c.Handshake(context.Background())
	if err != nil {
		return c, nil, err
	}
	return c, hs, nil
}

func (c *Client) Done() <-chan struct{} { return c.done }
func (c *Client) Fatal() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.fatalErr
}
func (c *Client) UnmatchedResponses() int64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.unmatched
}

func (c *Client) MaxFrameBytes() int { return int(c.maxProp.Load()) }

func (c *Client) HandshakeInfo() *HandshakeResult { return c.handshake }

// BindRun binds run_id/attempt echoed in meta thereafter.
func (c *Client) BindRun(runID string, attempt int64) {
	if runID == "" {
		return
	}
	c.bindMu.Lock()
	c.runID = &runID
	a := attempt
	c.attempt = &a
	c.bindMu.Unlock()
}

func (c *Client) boundRun() (*string, *int64) {
	c.bindMu.RLock()
	defer c.bindMu.RUnlock()
	var r *string
	var a *int64
	if c.runID != nil {
		v := *c.runID
		r = &v
	}
	if c.attempt != nil {
		v := *c.attempt
		a = &v
	}
	return r, a
}

// RunID returns the bound run id, or "".
func (c *Client) RunID() string {
	r, _ := c.boundRun()
	if r == nil {
		return ""
	}
	return *r
}

func (c *Client) nextSeq() int64 {
	c.seqMu.Lock()
	c.outSeq++
	s := c.outSeq
	c.seqMu.Unlock()
	return s
}

func (c *Client) peekNextSeq() int64 {
	c.seqMu.Lock()
	defer c.seqMu.Unlock()
	return c.outSeq + 1
}

func strPtr(s string) *string { return &s }
func int64Ptr(v int64) *int64 { return &v }
func clonePtr(p *string) *string {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

func (c *Client) buildMeta(stepPath, idem string, labels []string, deadline *string, seq int64) (Meta, error) {
	for _, l := range labels {
		if !validLabels[l] {
			return Meta{}, &ArpError{Code: "invalid_argument", Subcode: "invalid_label", Message: "unknown security label: " + l}
		}
	}
	rid, att := c.boundRun()
	lbl := append([]string(nil), labels...)
	if lbl == nil {
		lbl = []string{}
	}
	m := Meta{
		Seq:      seq,
		RunID:    rid,
		Attempt:  att,
		StepPath: stepPath,
		Trace:    TraceContext{Traceparent: mintTraceparent()},
		Deadline: deadline,
		Labels:   lbl,
	}
	if idem != "" {
		m.IdempotencyKey = strPtr(idem)
	} else {
		m.IdempotencyKey = nil
	}
	return m, nil
}

func formatDeadline(t time.Time) *string {
	if t.IsZero() {
		return nil
	}
	s := t.UTC().Format(time.RFC3339Nano)
	return &s
}

func (c *Client) send(msg Message) error {
	if c.Fatal() != nil {
		// Still attempt the write for response paths during fatal handling;
		// a closed transport will surface its own error.
	}
	frame, err := EncodeFrame(msg, c.MaxFrameBytes())
	if err != nil {
		return err
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	_, err = c.rw.Write(frame)
	return err
}

var errTransportClosed = &ArpError{Code: "protocol_error", Message: "transport closed"}

// Call sends a request and awaits the correlated response. ctx cancellation
// aborts the wait with the ctx error (errors.Is-compatible); no cancel
// frame is sent in this proof slice (TS aborts locally the same way).
func (c *Client) Call(ctx context.Context, method string, params map[string]any, opts CallOptions) (map[string]any, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, fmt.Errorf("arp: %w", err)
	}
	deadlineT := opts.Deadline
	if deadlineT.IsZero() {
		if dl, ok := ctx.Deadline(); ok {
			deadlineT = dl
		}
	}
	if deadlineT.IsZero() && opts.Timeout > 0 {
		deadlineT = time.Now().Add(opts.Timeout)
	}
	if !deadlineT.IsZero() && time.Now().After(deadlineT) {
		return nil, &ArpError{Code: "deadline_exceeded", Subcode: "deadline_passed", Message: "deadline for " + method + " has already passed", Retryable: true}
	}
	seq := c.peekNextSeq()
	id := fmt.Sprintf("req-%d", seq)
	meta, err := c.buildMeta(opts.StepPath, opts.IdempotencyKey, opts.Labels, formatDeadline(deadlineT), c.nextSeq())
	if err != nil {
		return nil, err
	}
	if params == nil {
		params = map[string]any{}
	}
	pr := &pendingRequest{id: id, method: method, ch: make(chan pendingResult, 1)}
	c.mu.Lock()
	if c.fatalErr != nil {
		fe := c.fatalErr
		c.mu.Unlock()
		return nil, fe
	}
	c.pending[id] = pr
	c.mu.Unlock()
	msg := Message{JSONRPC: "2.0", ID: strPtr(id), Method: strPtr(method), Params: params, Meta: meta}
	if err := c.send(msg); err != nil {
		c.removePending(id)
		return nil, err
	}
	select {
	case res := <-pr.ch:
		return res.result, res.err
	case <-ctx.Done():
		c.removePending(id)
		return nil, fmt.Errorf("arp: call %s: %w", method, ctx.Err())
	}
}

// Request is an alias for Call (TS spelling).
func (c *Client) Request(ctx context.Context, method string, params map[string]any, opts CallOptions) (map[string]any, error) {
	return c.Call(ctx, method, params, opts)
}

func (c *Client) removePending(id string) {
	c.mu.Lock()
	delete(c.pending, id)
	c.mu.Unlock()
}

// Notify sends a notification (no response expected).
func (c *Client) Notify(ctx context.Context, method string, params map[string]any, opts NotifyOptions) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return fmt.Errorf("arp: %w", err)
	}
	meta, err := c.buildMeta(opts.StepPath, "", opts.Labels, formatDeadline(opts.Deadline), c.nextSeq())
	if err != nil {
		return err
	}
	if params == nil {
		params = map[string]any{}
	}
	return c.send(Message{JSONRPC: "2.0", Method: strPtr(method), Params: params, Meta: meta})
}

func (c *Client) responseMeta(req *Message) Meta {
	labels := []string{}
	traceparent := mintTraceparent()
	var deadline, idem *string
	stepPath := ""
	if req != nil {
		stepPath = req.Meta.StepPath
		if req.Meta.Trace.Traceparent != "" {
			traceparent = req.Meta.Trace.Traceparent
		}
		deadline = clonePtr(req.Meta.Deadline)
		idem = clonePtr(req.Meta.IdempotencyKey)
		if req.Meta.Labels != nil {
			labels = append([]string(nil), req.Meta.Labels...)
		}
	}
	rid, att := c.boundRun()
	return Meta{
		Seq: c.nextSeq(), RunID: rid, Attempt: att, StepPath: stepPath,
		Trace: TraceContext{Traceparent: traceparent}, Deadline: deadline,
		IdempotencyKey: idem, Labels: labels,
	}
}

// RespondOk answers an inbound request with a result.
func (c *Client) RespondOk(req *Message, result map[string]any) error {
	if result == nil {
		result = map[string]any{}
	}
	return c.send(Message{JSONRPC: "2.0", ID: strPtr(req.IDString()), Result: result, Meta: c.responseMeta(req)})
}

// RespondError answers an inbound request with a typed wire error. Non-ARP
// errors are mapped to a generic internal error (no internals leaked).
func (c *Client) RespondError(req *Message, err error) error {
	var ae *ArpError
	if errors.As(err, &ae) {
		// ae is the extracted copy target
	} else {
		ae = &ArpError{Code: "internal", Message: fmt.Sprintf("handler for %s failed", req.MethodString())}
	}
	dataRaw, _ := json.Marshal(ae.WireData())
	wire := &WireError{Code: rpcCodeFor(ae.Code), Message: ae.Message, Data: dataRaw}
	return c.send(Message{JSONRPC: "2.0", ID: strPtr(req.IDString()), Error: wire, Meta: c.responseMeta(req)})
}

func (c *Client) OnRequest(h RequestHandler) {
	c.mu.Lock()
	c.requestHandler = h
	c.mu.Unlock()
}

func (c *Client) OnNotification(h NotificationHandler) {
	c.mu.Lock()
	c.notifHandler = h
	c.mu.Unlock()
}

// Handshake performs initialize -> result -> initialized.
func (c *Client) Handshake(ctx context.Context) (*HandshakeResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if _, hasDeadline := ctx.Deadline(); !hasDeadline && c.opts.HandshakeTimeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, c.opts.HandshakeTimeout)
		defer cancel()
	}
	params := map[string]any{
		"supported_versions":     []string{"arp/1"},
		"sdk":                    map[string]any{"name": c.opts.Sdk.Name, "version": c.opts.Sdk.Version, "language": c.opts.Sdk.Language, "runtime_version": c.opts.Sdk.RuntimeVersion},
		"requested_capabilities": c.opts.Capabilities,
		"max_frame_bytes":        c.opts.MaxFrameBytes,
	}
	result, err := c.Call(ctx, "initialize", params, CallOptions{})
	if err != nil {
		return nil, err
	}
	selected, _ := result["selected_version"].(string)
	if selected != "arp/1" {
		return nil, &ArpError{
			Code: "unsupported", Message: fmt.Sprintf("no common arp version: host selected %q", selected),
			Details: map[string]any{"supported_versions": []string{"arp/1"}},
		}
	}
	hs := &HandshakeResult{SelectedVersion: selected, Raw: result}
	if gc, ok := result["granted_capabilities"].([]any); ok {
		for _, v := range gc {
			if s, ok := v.(string); ok {
				hs.GrantedCapabilities = append(hs.GrantedCapabilities, s)
			}
		}
	}
	if limits, ok := result["limits"].(map[string]any); ok {
		hs.Limits = limits
		if mf, ok := toInt64(limits["max_frame_bytes"]); ok && mf > 0 {
			c.maxProp.Store(mf)
			c.decoder.SetMaxFrameBytes(int(mf))
		}
	}
	if rc, ok := result["run_context"].(map[string]any); ok {
		hs.RunContext = rc
		if rid, ok := rc["run_id"].(string); ok && rid != "" {
			att := int64(1)
			if a, ok := toInt64(rc["attempt"]); ok && a >= 1 {
				att = a
			}
			c.BindRun(rid, att)
		}
	}
	if hs.Limits == nil {
		hs.Limits = map[string]any{}
	}
	if hs.RunContext == nil {
		hs.RunContext = map[string]any{}
	}
	c.mu.Lock()
	c.handshake = hs
	c.mu.Unlock()
	if err := c.Notify(context.Background(), "initialized", map[string]any{}, NotifyOptions{}); err != nil {
		return nil, err
	}
	return hs, nil
}

func toInt64(v any) (int64, bool) {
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

// errorFromWireMessage maps a JSON-RPC error object to *ArpError.
func errorFromWireMessage(w *WireError) *ArpError {
	if w == nil {
		return &ArpError{Code: "internal", Message: "unknown peer error"}
	}
	if len(w.Data) > 0 {
		var body arpspec.ErrorBody
		if err := json.Unmarshal(w.Data, &body); err == nil && body.Code != "" {
			e := ArpErrorFromWireBody(body)
			if e.Message == "" {
				e.Message = w.Message
			}
			return e
		}
		// Tolerant fallback: generic map shape {code,message,...}
		var m map[string]any
		if err := json.Unmarshal(w.Data, &m); err == nil {
			code, _ := m["code"].(string)
			msg, _ := m["message"].(string)
			if msg == "" {
				msg = w.Message
			}
			e := &ArpError{Code: code, Message: msg}
			if r, ok := m["retryable"].(bool); ok {
				e.Retryable = r
			}
			if d, ok := m["details"].(map[string]any); ok {
				if s, ok := d["subcode"].(string); ok {
					e.Subcode = s
				}
				e.Details = d
			}
			if code != "" {
				return e
			}
		}
	}
	code := "internal"
	switch w.Code {
	case -32601:
		code = "unsupported"
	case -32602:
		code = "invalid_argument"
	case -32600:
		code = "protocol_error"
	}
	return &ArpError{Code: code, Message: w.Message}
}

func (c *Client) setFatal(err error) {
	c.mu.Lock()
	if c.fatalErr == nil {
		c.fatalErr = err
	}
	pending := make(map[string]*pendingRequest, len(c.pending))
	for k, v := range c.pending {
		pending[k] = v
	}
	c.pending = make(map[string]*pendingRequest)
	c.mu.Unlock()
	for _, pr := range pending {
		select {
		case pr.ch <- pendingResult{err: err}:
		default:
		}
	}
}

func (c *Client) readLoop() {
	defer c.doneOnce.Do(func() { close(c.done) })
	var lastReceived int64
	buf := make([]byte, 32*1024)
	for {
		n, err := c.rw.Read(buf)
		if n > 0 {
			bodies, ferr := c.decoder.PushRaw(buf[:n])
			if ferr != nil {
				c.setFatal(&ArpError{Code: "protocol_error", Subcode: "invalid_frame", Message: ferr.Error()})
				return
			}
			for _, body := range bodies {
				var msg Message
				if jerr := json.Unmarshal(body, &msg); jerr != nil {
					c.setFatal(&ArpError{Code: "protocol_error", Subcode: "invalid_frame", Message: "frame body is not valid JSON"})
					return
				}
				seq := msg.Meta.Seq
				if seq < 1 {
					c.setFatal(&ArpError{Code: "protocol_error", Subcode: "missing_meta:seq", Message: "inbound message missing or invalid meta.seq"})
					return
				}
				if seq <= lastReceived {
					continue // duplicate: dropped without re-execution
				}
				if seq > lastReceived+1 {
					gerr := &ArpError{Code: "protocol_error", Subcode: "seq_gap", Message: fmt.Sprintf("sequence gap: expected %d, received %d", lastReceived+1, seq)}
					c.setFatal(gerr)
					if msg.IsRequest() {
						_ = c.RespondError(&msg, gerr)
					}
					return
				}
				lastReceived = seq
				if !c.dispatch(&msg) {
					return
				}
			}
		}
		if err != nil {
			if c.decoder.HasPartial() {
				_ = c.decoder.Finish()
				c.setFatal(&ArpError{Code: "protocol_error", Subcode: "truncated_frame", Message: "transport closed with a partial frame"})
			} else if !errors.Is(err, io.EOF) {
				c.setFatal(&ArpError{Code: "protocol_error", Message: "transport closed: " + err.Error()})
			} else {
				c.setFatal(errTransportClosed)
			}
			return
		}
	}
}

// dispatch handles one message. Returns false when the loop must stop.
func (c *Client) dispatch(msg *Message) bool {
	if msg.IsResponse() {
		id := msg.IDString()
		c.mu.Lock()
		pr, ok := c.pending[id]
		if ok {
			delete(c.pending, id)
		} else {
			c.unmatched++
		}
		c.mu.Unlock()
		if !ok {
			return true
		}
		if msg.Error != nil {
			pr.ch <- pendingResult{err: errorFromWireMessage(msg.Error)}
		} else {
			res := msg.Result
			if res == nil {
				res = map[string]any{}
			}
			pr.ch <- pendingResult{result: res}
		}
		return true
	}
	if msg.Method != nil && strings.HasPrefix(msg.MethodString(), "stream.") {
		c.handleStreamMessage(msg)
		return true
	}
	if msg.IsRequest() {
		// Deadline already passed: refuse without dispatching (03 §6.7.1).
		if msg.Meta.Deadline != nil {
			if dl, perr := time.Parse(time.RFC3339Nano, *msg.Meta.Deadline); perr == nil && time.Now().After(dl) {
				_ = c.RespondError(msg, &ArpError{Code: "deadline_exceeded", Subcode: "deadline_passed", Message: "request deadline has passed", Retryable: true})
				return true
			}
		}
		c.mu.Lock()
		h := c.requestHandler
		c.mu.Unlock()
		go func() {
			if h == nil {
				_ = c.RespondError(msg, &ArpError{Code: "unsupported", Message: "no request handler for " + msg.MethodString()})
				return
			}
			result, herr := h(msg)
			if herr != nil {
				_ = c.RespondError(msg, herr)
				return
			}
			_ = c.RespondOk(msg, result)
		}()
		return true
	}
	// Notification.
	c.mu.Lock()
	h := c.notifHandler
	c.mu.Unlock()
	if h != nil {
		func() {
			defer func() { _ = recover() }()
			h(msg)
		}()
	}
	return true
}

// Close closes the transport if it is closable and fails pending calls.
func (c *Client) Close() error {
	c.setFatal(errTransportClosed)
	if cl, ok := c.rw.(io.Closer); ok {
		return cl.Close()
	}
	return nil
}

// ---------------- consumer streams (minimal, 03 §6.6) ----------------

type streamItem struct {
	data  any
	cost  int
	isEnd bool
	err   *ArpError
}

// Stream is a consumer stream. Next credits one chunk back on consume.
type Stream struct {
	client *Client
	id     string
	ch     chan streamItem

	mu   sync.Mutex
	err  *ArpError
	done bool
	// nextChunkSeq tracks producer sequencing when chunk_seq present.
	nextSeq int64
	hasSeq  bool
}

func (s *Stream) ID() string { return s.id }

func (c *Client) OpenStream(ctx context.Context, method string, params map[string]any, opts CallOptions) (*Stream, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	p := make(map[string]any, len(params)+2)
	for k, v := range params {
		p[k] = v
	}
	p["stream"] = true
	p["initial_stream_credits"] = map[string]any{"chunks": 16, "bytes": 65536}
	result, err := c.Call(ctx, method, p, opts)
	if err != nil {
		return nil, err
	}
	streamID, _ := result["stream_id"].(string)
	if result["streaming"] != true || streamID == "" {
		return nil, &ArpError{Code: "protocol_error", Message: method + " did not return a streaming result"}
	}
	s := &Stream{client: c, id: streamID, ch: make(chan streamItem, 64)}
	c.mu.Lock()
	c.consumerStreams[streamID] = s
	c.mu.Unlock()
	return s, nil
}

func (s *Stream) Next(ctx context.Context) (any, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	s.mu.Lock()
	if s.err != nil {
		e := s.err
		s.mu.Unlock()
		return nil, e
	}
	if s.done {
		s.mu.Unlock()
		return nil, nil
	}
	s.mu.Unlock()
	select {
	case item := <-s.ch:
		if item.err != nil {
			return nil, item.err
		}
		if item.isEnd {
			return nil, nil
		}
		// Replenish-on-consume: return the consumed chunk/byte credit.
		_ = s.client.Notify(context.Background(), "stream.credit", map[string]any{
			"stream_id": s.id, "chunk_credits": 1, "byte_credits": item.cost,
		}, NotifyOptions{})
		return item.data, nil
	case <-ctx.Done():
		return nil, fmt.Errorf("arp: stream %s: %w", s.id, ctx.Err())
	}
}

// Close cancels the stream peer-side (best effort).
func (s *Stream) Close() error {
	s.client.mu.Lock()
	delete(s.client.consumerStreams, s.id)
	s.client.mu.Unlock()
	return s.client.Notify(context.Background(), "stream.cancel", map[string]any{"stream_id": s.id, "reason": "cancelled"}, NotifyOptions{})
}

func (c *Client) handleStreamMessage(msg *Message) {
	method := msg.MethodString()
	params := msg.Params
	if params == nil {
		params = map[string]any{}
	}
	streamID, _ := params["stream_id"].(string)
	c.mu.Lock()
	s, ok := c.consumerStreams[streamID]
	c.mu.Unlock()
	switch method {
	case "stream.credit", "stream.chunk":
		if !ok {
			return
		}
		if method == "stream.credit" {
			// Producer-side credits are not tracked in this minimal client.
			return
		}
		data := params["data"]
		cost := chunkCost(data)
		// chunk_seq gap check when the producer provides it.
		if cs, has := toInt64(params["chunk_seq"]); has {
			s.mu.Lock()
			if s.hasSeq && cs != s.nextSeq {
				s.err = &ArpError{Code: "protocol_error", Subcode: "chunk_seq_gap", Message: fmt.Sprintf("stream chunk_seq gap: expected %d, received %d", s.nextSeq, cs)}
				e := s.err
				s.mu.Unlock()
				select {
				case s.ch <- streamItem{err: e}:
				default:
				}
				return
			}
			s.hasSeq = true
			s.nextSeq = cs + 1
			s.mu.Unlock()
		}
		select {
		case s.ch <- streamItem{data: data, cost: cost}:
		default:
			// Buffered channel full: drop rather than block the read loop.
			s.mu.Lock()
			if s.err == nil {
				s.err = &ArpError{Code: "protocol_error", Subcode: "stream_buffer_full", Message: "stream chunk buffer full"}
			}
			s.mu.Unlock()
		}
	case "stream.end":
		if !ok {
			return
		}
		s.mu.Lock()
		s.done = true
		s.mu.Unlock()
		select {
		case s.ch <- streamItem{isEnd: true}:
		default:
		}
	case "stream.cancel":
		if !ok {
			return
		}
		reason, _ := params["reason"].(string)
		var e *ArpError
		switch reason {
		case "quota_exceeded":
			e = &ArpError{Code: "quota_exceeded", Subcode: "credit_exceeded", Message: "stream cancelled by peer (quota_exceeded)"}
		case "protocol_error":
			e = &ArpError{Code: "protocol_error", Subcode: "stream_cancelled", Message: "stream cancelled by peer (protocol_error)"}
		default:
			e = &ArpError{Code: "cancelled", Message: "stream cancelled by peer"}
		}
		s.mu.Lock()
		s.err = e
		s.mu.Unlock()
		select {
		case s.ch <- streamItem{err: e}:
		default:
		}
	}
}

func chunkCost(data any) int {
	b, err := json.Marshal(data)
	if err != nil {
		return 0
	}
	return len(b)
}
