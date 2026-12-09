package arp

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"unicode/utf8"
)

// DefaultMaxFrameBytes mirrors the TS/Python SDK pre-negotiation default.
const DefaultMaxFrameBytes = 1048576

var (
	ErrFrameTooLarge  = errors.New("frame too large")
	ErrInvalidFrame   = errors.New("invalid frame")
	ErrTruncatedFrame = errors.New("truncated frame")
	ErrDecoderDead    = errors.New("frame decoder is dead after a prior framing error")
)

// FrameTooLargeError is returned before the claimed body is read/allocated.
type FrameTooLargeError struct{ Length, Max int }

func (e *FrameTooLargeError) Error() string {
	return fmt.Sprintf("frame length %d exceeds max_frame_bytes %d", e.Length, e.Max)
}
func (e *FrameTooLargeError) Is(target error) bool { return target == ErrFrameTooLarge }

type InvalidFrameError struct{ Message string }

func (e *InvalidFrameError) Error() string   { return e.Message }
func (e *InvalidFrameError) Is(t error) bool { return t == ErrInvalidFrame }

type TruncatedFrameError struct{ Pending int }

func (e *TruncatedFrameError) Error() string {
	return fmt.Sprintf("truncated stream: %d byte(s) of an incomplete frame remain", e.Pending)
}
func (e *TruncatedFrameError) Is(t error) bool { return t == ErrTruncatedFrame }

// EncodeFrameBody frames raw body bytes (4-byte BE length prefix).
func EncodeFrameBody(body []byte, maxFrameBytes int) ([]byte, error) {
	if maxFrameBytes <= 0 {
		maxFrameBytes = DefaultMaxFrameBytes
	}
	if len(body) == 0 {
		return nil, &InvalidFrameError{Message: "zero-length frame rejected"}
	}
	if len(body) > maxFrameBytes {
		return nil, &FrameTooLargeError{Length: len(body), Max: maxFrameBytes}
	}
	out := make([]byte, 4+len(body))
	binary.BigEndian.PutUint32(out[:4], uint32(len(body)))
	copy(out[4:], body)
	return out, nil
}

// EncodeFrame JSON-encodes value and frames it.
func EncodeFrame(value any, maxFrameBytes int) ([]byte, error) {
	body, err := json.Marshal(value)
	if err != nil {
		return nil, fmt.Errorf("arp: encode frame: %w", err)
	}
	return EncodeFrameBody(body, maxFrameBytes)
}

// FrameDecoder is the chunked-stream decoder equivalent of the TS
// FrameDecoder: Push tolerates split/coalesced chunks, rejects zero-length
// and oversize frames (without reading the claimed body), and is dead
// after any error.
type FrameDecoder struct {
	mu            sync.Mutex
	maxFrameBytes int
	buf           []byte
	dead          bool
}

func NewFrameDecoder(maxFrameBytes int) *FrameDecoder {
	if maxFrameBytes <= 0 {
		maxFrameBytes = DefaultMaxFrameBytes
	}
	return &FrameDecoder{maxFrameBytes: maxFrameBytes}
}

func (d *FrameDecoder) MaxFrameBytes() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.maxFrameBytes
}

// SetMaxFrameBytes updates the bound (after handshake limits negotiation).
func (d *FrameDecoder) SetMaxFrameBytes(max int) {
	if max <= 0 {
		return
	}
	d.mu.Lock()
	d.maxFrameBytes = max
	d.mu.Unlock()
}

func (d *FrameDecoder) HasPartial() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return len(d.buf) > 0
}

func (d *FrameDecoder) IsDead() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.dead
}

// PushRaw returns complete frame bodies now available.
func (d *FrameDecoder) PushRaw(chunk []byte) ([][]byte, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.dead {
		return nil, &InvalidFrameError{Message: ErrDecoderDead.Error()}
	}
	fail := func(err error) ([][]byte, error) {
		d.dead = true
		d.buf = nil
		return nil, err
	}
	d.buf = append(d.buf, chunk...)
	var out [][]byte
	for {
		if len(d.buf) < 4 {
			break
		}
		length := binary.BigEndian.Uint32(d.buf[:4])
		if length == 0 {
			return fail(&InvalidFrameError{Message: "zero-length frame rejected"})
		}
		if uint64(length) > uint64(d.maxFrameBytes) {
			return fail(&FrameTooLargeError{Length: int(length), Max: d.maxFrameBytes})
		}
		if uint64(len(d.buf)) < 4+uint64(length) {
			break
		}
		body := make([]byte, length)
		copy(body, d.buf[4:4+length])
		d.buf = d.buf[4+length:]
		out = append(out, body)
	}
	return out, nil
}

// Push returns every complete JSON value now available (TS parity).
func (d *FrameDecoder) Push(chunk []byte) ([]any, error) {
	bodies, err := d.PushRaw(chunk)
	if err != nil {
		return nil, err
	}
	out := make([]any, 0, len(bodies))
	for _, body := range bodies {
		if !utf8.Valid(body) {
			d.mu.Lock()
			d.dead = true
			d.mu.Unlock()
			return nil, &InvalidFrameError{Message: "frame body is not valid UTF-8"}
		}
		var v any
		dec := json.NewDecoder(strings.NewReader(string(body)))
		if err := dec.Decode(&v); err != nil {
			d.mu.Lock()
			d.dead = true
			d.mu.Unlock()
			return nil, &InvalidFrameError{Message: "frame body is not valid JSON"}
		}
		out = append(out, v)
	}
	return out, nil
}

// Finish reports a truncated trailing frame.
func (d *FrameDecoder) Finish() error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.dead {
		return &InvalidFrameError{Message: ErrDecoderDead.Error()}
	}
	if len(d.buf) > 0 {
		pending := len(d.buf)
		d.dead = true
		d.buf = nil
		return &TruncatedFrameError{Pending: pending}
	}
	return nil
}
