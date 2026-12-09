# agentstore-sdk-go (proof client, unpublished)

Go proof client for the Agent Runtime Protocol (`arp/1`), mirroring the
TypeScript (`packages/sdk-ts`) and Python (`packages/sdk-py`) M2 semantics.
Per ADR-0012 (5): `packages/sdk-go` remains an **unpublished proof client**;
the module-host decision is deferred to its own ADR, and it must not be
advertised as a supported SDK until promoted. Module:
`github.com/agentstore/sdk-go` (local `replace` to the generated types).

## Status / scope

Implemented (M2 proof slice):

- `arp` Layer 0 client: 4-byte BE length-prefixed framing over
  `io.ReadWriter` (`FrameDecoder`: split/coalesced tolerant, zero-length and
  oversize rejected before reading the claimed body), `initialize`
  handshake (agent-initiated; `supported_versions:["arp/1"]`, sdk
  `{name:"agentstore-sdk-go", version:"0.1.0", language:"go",
  runtime_version: runtime.Version()}`, `requested_capabilities:
  ["durable_replay"]`, `max_frame_bytes`), then `initialized`.
- `Call`/`Notify` with id correlation, per-direction monotonic `seq`
  (starting at 1), meta deadline from `context.Context`/options, and
  `ctx.Done` aborting the wait with the ctx error (no cancel frame in this
  slice). Inbound requests are dispatched concurrently; duplicate peer
  `seq` drops, gaps are fatal `protocol_error`.
- Consumer streams (basic): `OpenStream` sends `stream:true` + initial
  credits; chunks arrive on `Stream.Next`, which grants one chunk/byte
  credit back via `stream.credit` on consume.
- Agent runtime (`Serve`): handshake, then `run.start`/`run.resume`
  (acknowledged immediately, executed concurrently), `ping`,
  `shutdown.prepare`, `cancel` notification; terminates with
  `run.complete {output}` / `run.fail {code,message,details?.subcode}`.
- Determinism (ADR-0016): `Now()` anchored to run-start/history times
  (never the wall clock; zero time when unanchored), `Random()`/`UUID()`
  from the HMAC-SHA256 counter-mode PRNG with one shared seq, canonical
  JCS fingerprinting for `tool.call`/`model.generate` idempotency keys.
  PRNG and canonical implementations are tested byte-for-byte against
  `packages/arp-spec/vectors/{prng,canonical}.vectors.json`.
- Replay: on `run.resume`, paginated `history.read` is fetched (when
  `durable_replay` is granted) and merged with any history embedded in the
  resume params; `step.completed` events (plus TS-style
  `command.scheduled` `step.end` records and direct cache mappings) seed
  the step cache keyed by `step_path` (`parent/name#n`, `name#n`, `name`
  candidates, mirroring the Python SDK). A cached step returns its recorded
  value/error without executing `fn`. Fresh `run.start` fetches no history
  by default (embedded history still honored), keeping the hello wire —
  `initialize` → `tool.call` → `run.complete` — exact; set
  `ServeOptions.FetchHistoryOnStart` for TS-parity fetching on start.

Honest stubs (typed `ErrUnsupported`, M3+): timers (`Sleep`,
`SleepUntil`), signals (`SignalSend`/`SignalWait`), approvals
(`ApprovalRequest`), memory (`MemoryGet/Put/Delete/List/Query`),
streaming tools/models, `query.invoke`.

Not implemented: remote transports (HTTP/2 SSE+POST, WebSocket), checkpoint
mode/signals/approvals/memory/artifacts/children/sagas/budgets/secrets
execution, producer streams, reconnect/resume transport (protocol
`run.resume` over a fresh session is supported as above).

## API summary

```go
package agentstore // module root, github.com/agentstore/sdk-go

type Handler func(ctx *Context, input map[string]any) (map[string]any, error)
type ToolRef struct{ Name, Idempotency string }
func DefineToolRef(name, idempotency string) ToolRef
type Options struct{ Tiers, Tools []string; ToolRefs []ToolRef }
func DefineAgent(name string, handler Handler, opts Options) AgentDefinition
func Serve(rw io.ReadWriter, def AgentDefinition) error
func ServeWithOptions(rw io.ReadWriter, def AgentDefinition, opts ServeOptions) error

type Context struct{ Input map[string]any; Meta RunMeta } // AgentContext alias
func (c *Context) Now() time.Time
func (c *Context) Random() float64
func (c *Context) UUID() string
func (c *Context) Step(name string, fn func() (any, error)) (any, error)
func (c *Context) ToolCall(name string, args map[string]any) (map[string]any, error)
func (c *Context) ToolCallAny(name string, args map[string]any) (any, error)
func (c *Context) ToolCallWithKey(name string, args map[string]any, callerKey string) (map[string]any, error)
func (c *Context) ModelGenerate(tier, prompt string) (map[string]any, error) // non-streaming
func (c *Context) ModelGenerateText(tier, prompt string) (string, error)
func (c *Context) Sleep(d time.Duration) error                 // ErrUnsupported stub
func (c *Context) SignalSend(name string, payload any) error   // ErrUnsupported stub
func (c *Context) SignalWait(name string) (any, error)         // ErrUnsupported stub
func (c *Context) ApprovalRequest(opts ApprovalOptions) error  // ErrUnsupported stub
func (c *Context) MemoryGet(key string) (any, error)           // ErrUnsupported stub
// ... MemoryPut/Delete/List/Query likewise

func Canonicalize(v any) (string, error)
func FingerprintCommand(typ, stepPath string, target any) (string, error)
func NewDetRandom(runID string) (*DetRandom, error) // NextFloat/NextInt/NextInt64/NextUUID, shared seq
```

```go
package arp // github.com/agentstore/sdk-go/arp

func NewClient(rw io.ReadWriter, opts Options) *Client
func Dial(rw io.ReadWriter, opts Options) (*Client, *HandshakeResult, error)
func (c *Client) Handshake(ctx context.Context) (*HandshakeResult, error)
func (c *Client) Call(ctx context.Context, method string, params map[string]any, opts CallOptions) (map[string]any, error)
func (c *Client) Notify(ctx context.Context, method string, params map[string]any, opts NotifyOptions) error
func (c *Client) OpenStream(ctx context.Context, method string, params map[string]any, opts CallOptions) (*Stream, error)
func (c *Client) OnRequest(h RequestHandler); func (c *Client) OnNotification(h NotificationHandler)
func EncodeFrame(v any, maxFrameBytes int) ([]byte, error)
type FrameDecoder struct{ /* Push([]byte) ([]any, error), PushRaw, Finish, HasPartial, IsDead */ }
```

Errors: `ArpError{Code, Subcode, Message, Retryable, ...}` with sentinels
`ErrInvalidArgument`, `ErrPermissionDenied`, `ErrBudgetExceeded`,
`ErrDeadlineExceeded`, `ErrCancelled`, `ErrUnavailable`, `ErrToolFailed`,
`ErrModelFailed`, `ErrUnsupported`, `ErrNondeterminism` (match by code via
`errors.Is`). `RunFailCodeFor` maps Go errors onto the closed `run.fail`
code set.

## Example

`cmd/hello` mirrors `packages/sdk-py/examples/hello_agent.py`: reads
`{text}`, calls `text.summarize` via `ToolCall` inside `Step("summarize")`,
returns `{summary}` — over stdio (`os.Stdin`/`os.Stdout`; stdout is the wire).

```powershell
& "C:\Users\DELL\AppData\Local\Temp\opencode\go-sdk\go\bin\go.exe" build -o "$env:TEMP\hello.exe" ./cmd/hello
```

## Build / test

Go toolchain on this machine is portable and **not on PATH** — call it by
full path (below). `go.mod` requires Go 1.22+; generated ARP types are
consumed from `packages/arp-spec/src/generated-go` via `replace`
(stdlib-only; no other dependencies).

```powershell
cd packages/sdk-go
& "C:\Users\DELL\AppData\Local\Temp\opencode\go-sdk\go\bin\go.exe" vet ./...
& "C:\Users\DELL\AppData\Local\Temp\opencode\go-sdk\go\bin\go.exe" test ./... -count=1
& "C:\Users\DELL\AppData\Local\Temp\opencode\go-sdk\go\bin\go.exe" build ./...
```
