// Summarizer example mirroring packages/sdk-py/examples/hello_agent.py:
// input {text} -> tool text.summarize -> output {summary}, over stdio.
// Stdout is the wire: only framed ARP bytes go there; diagnostics to stderr.
package main

import (
	"fmt"
	"io"
	"os"

	agentstore "github.com/agentstore/sdk-go"
)

type stdioRW struct {
	in  io.Reader
	out io.Writer
}

func (s stdioRW) Read(p []byte) (int, error)  { return s.in.Read(p) }
func (s stdioRW) Write(p []byte) (int, error) { return s.out.Write(p) }

func main() {
	def := agentstore.DefineAgent("com.example.summarizer", func(ctx *agentstore.Context, input map[string]any) (map[string]any, error) {
		text, _ := input["text"].(string)
		v, err := ctx.Step("summarize", func() (any, error) {
			return ctx.ToolCall("text.summarize", map[string]any{"text": text})
		})
		if err != nil {
			return nil, err
		}
		m, _ := v.(map[string]any)
		summary, _ := m["summary"].(string)
		return map[string]any{"summary": summary}, nil
	}, agentstore.Options{
		Tiers: []string{"fast"},
		Tools: []string{"text.summarize"},
	})
	if err := agentstore.Serve(stdioRW{in: os.Stdin, out: os.Stdout}, def); err != nil {
		fmt.Fprintln(os.Stderr, "agentstore hello:", err)
		os.Exit(1)
	}
}
