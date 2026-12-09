package arp_test

import (
	"encoding/binary"
	"errors"
	"testing"

	"github.com/agentstore/sdk-go/arp"
)

func TestFrameDecoderSplitAndCoalesced(t *testing.T) {
	f1, err := arp.EncodeFrame(map[string]any{"a": float64(1)}, arp.DefaultMaxFrameBytes)
	if err != nil {
		t.Fatal(err)
	}
	f2, err := arp.EncodeFrame(map[string]any{"b": "two"}, arp.DefaultMaxFrameBytes)
	if err != nil {
		t.Fatal(err)
	}

	// Split: one byte at a time.
	dec := arp.NewFrameDecoder(arp.DefaultMaxFrameBytes)
	var got []any
	for _, b := range append(append([]byte{}, f1...), f2...) {
		out, err := dec.Push([]byte{b})
		if err != nil {
			t.Fatal(err)
		}
		got = append(got, out...)
	}
	if len(got) != 2 {
		t.Fatalf("split: got %d values, want 2: %v", len(got), got)
	}
	if err := dec.Finish(); err != nil {
		t.Fatal(err)
	}

	// Coalesced: both frames in one chunk.
	dec2 := arp.NewFrameDecoder(arp.DefaultMaxFrameBytes)
	out, err := dec2.Push(append(append([]byte{}, f1...), f2...))
	if err != nil {
		t.Fatal(err)
	}
	if len(out) != 2 {
		t.Fatalf("coalesced: got %d values, want 2", len(out))
	}
}

func TestFrameDecoderOversizeRejects(t *testing.T) {
	dec := arp.NewFrameDecoder(1024)
	header := make([]byte, 4)
	binary.BigEndian.PutUint32(header, 2048)
	if _, err := dec.Push(header); !errors.Is(err, arp.ErrFrameTooLarge) {
		t.Fatalf("oversize: err = %v, want ErrFrameTooLarge", err)
	}
	if !dec.IsDead() {
		t.Fatal("decoder should be dead after oversize")
	}
	if _, err := dec.Push([]byte{1}); err == nil {
		t.Fatal("dead decoder should refuse further input")
	}
	if _, err := arp.EncodeFrameBody(make([]byte, 2048), 1024); !errors.Is(err, arp.ErrFrameTooLarge) {
		t.Fatalf("encode oversize: err = %v", err)
	}
}

func TestFrameDecoderZeroLengthAndTruncated(t *testing.T) {
	dec := arp.NewFrameDecoder(1024)
	if _, err := dec.Push([]byte{0, 0, 0, 0}); err == nil {
		t.Fatal("zero-length frame should be rejected")
	}
	dec2 := arp.NewFrameDecoder(1024)
	f, _ := arp.EncodeFrame(map[string]any{"x": 1}, 1024)
	if _, err := dec2.Push(f[:3]); err != nil {
		t.Fatal(err)
	}
	if err := dec2.Finish(); !errors.Is(err, arp.ErrTruncatedFrame) {
		t.Fatalf("truncated: err = %v", err)
	}
}
