package agentstore

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"sync"
)

// Deterministic PRNG per ADR-0016 (counter-mode HMAC-SHA256 lite).
// One shared seq counter per instance, starting at 1, incremented once per
// draw across ALL draw kinds (float/int/uint64/uuid) in call order.
// Validation failures occur before consuming a seq.

const maxIntExclusive = uint64(1) << 53

type DetRandom struct {
	mu    sync.Mutex
	runID string
	seq   uint64
}

// NewDetRandom creates the deterministic random source for runID
// (used as UTF-8 bytes verbatim, per ADR-0016).
func NewDetRandom(runID string) (*DetRandom, error) {
	if runID == "" {
		return nil, fmt.Errorf("createDetRandom: runId must be a non-empty string")
	}
	return &DetRandom{runID: runID}, nil
}

// CreateDetRandom is the TS-spelling alias.
func CreateDetRandom(runID string) (*DetRandom, error) { return NewDetRandom(runID) }

func (d *DetRandom) takeSeq() (uint64, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.seq == ^uint64(0) {
		return 0, fmt.Errorf("createDetRandom: seq counter exhausted (2^64 draws)")
	}
	d.seq++
	return d.seq, nil
}

func (d *DetRandom) drawUint64(forSeq uint64) uint64 {
	seed := make([]byte, 0, len("arp-prng-v1")+len(d.runID)+8)
	seed = append(seed, "arp-prng-v1"...)
	seed = append(seed, d.runID...)
	var sb [8]byte
	binary.BigEndian.PutUint64(sb[:], forSeq)
	seed = append(seed, sb[:]...)
	msg := make([]byte, 0, len("block")+4)
	msg = append(msg, "block"...)
	var ib [4]byte
	binary.BigEndian.PutUint32(ib[:], 0)
	msg = append(msg, ib[:]...)
	mac := hmac.New(sha256.New, seed)
	mac.Write(msg)
	block := mac.Sum(nil)
	return binary.BigEndian.Uint64(block[:8])
}

// NextFloat returns a double in [0,1): uint64be(block0[0..8]) / 2^64.
func (d *DetRandom) NextFloat() float64 {
	seq, err := d.takeSeq()
	if err != nil {
		panic(err.Error())
	}
	return float64(d.drawUint64(seq)) / 18446744073709551616.0
}

// Float is an alias for NextFloat.
func (d *DetRandom) Float() float64 { return d.NextFloat() }

// NextInt64 returns the raw uint64 draw for the next seq.
func (d *DetRandom) NextInt64() uint64 {
	seq, err := d.takeSeq()
	if err != nil {
		panic(err.Error())
	}
	return d.drawUint64(seq)
}

// NextInt returns uint64 mod maxExclusive (modulo bias accepted per
// ADR-0016). maxExclusive must satisfy 1 <= n <= 2^53; validation happens
// before consuming a seq.
func (d *DetRandom) NextInt(maxExclusive uint64) (uint64, error) {
	if maxExclusive < 1 || maxExclusive > maxIntExclusive {
		return 0, fmt.Errorf("nextInt: maxExclusive must satisfy 1 <= n <= 2^53, got %d", maxExclusive)
	}
	seq, err := d.takeSeq()
	if err != nil {
		return 0, err
	}
	return d.drawUint64(seq) % maxExclusive, nil
}

// NextUUID returns a deterministic UUIDv5-shaped string for the next seq.
func (d *DetRandom) NextUUID() string {
	seq, err := d.takeSeq()
	if err != nil {
		panic(err.Error())
	}
	h := sha256.New()
	h.Write([]byte("arp-uuid-v1"))
	h.Write([]byte(d.runID))
	var sb [8]byte
	binary.BigEndian.PutUint64(sb[:], seq)
	h.Write(sb[:])
	sum := h.Sum(nil)
	b := make([]byte, 16)
	copy(b, sum[:16])
	b[6] = (b[6] & 0x0f) | 0x50
	b[8] = (b[8] & 0x3f) | 0x80
	hx := hex.EncodeToString(b)
	return hx[:8] + "-" + hx[8:12] + "-" + hx[12:16] + "-" + hx[16:20] + "-" + hx[20:32]
}

// UUID is an alias for NextUUID.
func (d *DetRandom) UUID() string { return d.NextUUID() }
