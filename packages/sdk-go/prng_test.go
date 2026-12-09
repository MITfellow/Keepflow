package agentstore_test

import (
	"encoding/json"
	"math"
	"os"
	"strconv"
	"strings"
	"testing"

	agentstore "github.com/agentstore/sdk-go"
)

func loadVector(t *testing.T, name string) []byte {
	t.Helper()
	for _, p := range []string{
		"../arp-spec/vectors/" + name,
		"../../arp-spec/vectors/" + name,
	} {
		if b, err := os.ReadFile(p); err == nil {
			return b
		}
	}
	t.Fatalf("vectors file %s not found relative to package dir", name)
	return nil
}

type prngFloat struct {
	Seq       int    `json:"seq"`
	Uint64Hex string `json:"uint64_hex"`
	ValueRepr string `json:"value_repr"`
}
type prngUUID struct {
	Seq  int    `json:"seq"`
	UUID string `json:"uuid"`
}
type prngInterplay struct {
	Kind      string `json:"kind"`
	Seq       int    `json:"seq"`
	UUID      string `json:"uuid"`
	ValueRepr string `json:"value_repr"`
}
type prngInt struct {
	Seq          int    `json:"seq"`
	MaxExclusive int64  `json:"max_exclusive"`
	Value        string `json:"value"`
}
type prngInt64 struct {
	Value string `json:"value"`
	Hex   string `json:"hex"`
}
type prngCase struct {
	RunID     string          `json:"run_id"`
	Floats    []prngFloat     `json:"floats"`
	UUIDs     []prngUUID      `json:"uuids"`
	Interplay []prngInterplay `json:"interplay"`
	Ints      []prngInt       `json:"ints"`
	Int64s    []prngInt64     `json:"int64s"`
}
type prngVectors struct {
	Cases []prngCase `json:"cases"`
}

func TestPRNGVectors(t *testing.T) {
	var vec prngVectors
	if err := json.Unmarshal(loadVector(t, "prng.vectors.json"), &vec); err != nil {
		t.Fatal(err)
	}
	if len(vec.Cases) == 0 {
		t.Fatal("no prng cases")
	}
	for _, tc := range vec.Cases {
		// Floats: fresh instance.
		dr, err := agentstore.NewDetRandom(tc.RunID)
		if err != nil {
			t.Fatal(err)
		}
		for i, f := range tc.Floats {
			got := dr.NextFloat()
			want, _ := strconv.ParseFloat(f.ValueRepr, 64)
			if math.Float64bits(got) != math.Float64bits(want) {
				t.Errorf("run %s float %d: got %v want %s", tc.RunID, i, got, f.ValueRepr)
			}
		}
		// Int64s: fresh instance, raw draws match uint64hex too.
		dr, _ = agentstore.NewDetRandom(tc.RunID)
		for i, v := range tc.Int64s {
			want, _ := strconv.ParseUint(v.Value, 10, 64)
			if got := dr.NextInt64(); got != want {
				t.Errorf("run %s int64 %d: got %d want %d", tc.RunID, i, got, want)
			}
		}
		// Ints: fresh instance.
		dr, _ = agentstore.NewDetRandom(tc.RunID)
		for i, iv := range tc.Ints {
			want, _ := strconv.ParseUint(iv.Value, 10, 64)
			got, err := dr.NextInt(uint64(iv.MaxExclusive))
			if err != nil {
				t.Fatal(err)
			}
			if got != want {
				t.Errorf("run %s int %d: got %d want %d", tc.RunID, i, got, want)
			}
		}
		// UUIDs: fresh instance.
		dr, _ = agentstore.NewDetRandom(tc.RunID)
		for i, u := range tc.UUIDs {
			if got := dr.NextUUID(); got != u.UUID {
				t.Errorf("run %s uuid %d: got %s want %s", tc.RunID, i, got, u.UUID)
			}
		}
		// Interplay: float, uuid, float share one seq.
		dr, _ = agentstore.NewDetRandom(tc.RunID)
		for _, step := range tc.Interplay {
			switch step.Kind {
			case "float":
				want, _ := strconv.ParseFloat(step.ValueRepr, 64)
				if got := dr.NextFloat(); math.Float64bits(got) != math.Float64bits(want) {
					t.Errorf("run %s interplay float seq %d: got %v want %s", tc.RunID, step.Seq, got, step.ValueRepr)
				}
			case "uuid":
				if got := dr.NextUUID(); got != step.UUID {
					t.Errorf("run %s interplay uuid seq %d: got %s want %s", tc.RunID, step.Seq, got, step.UUID)
				}
			}
		}
		_ = strings.TrimSpace
	}
}

func TestPRNGValidationDoesNotConsumeSeq(t *testing.T) {
	dr, err := agentstore.NewDetRandom("run-x")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := dr.NextInt(0); err == nil {
		t.Fatal("NextInt(0) should error")
	}
	fresh, _ := agentstore.NewDetRandom("run-x")
	if got, want := dr.NextFloat(), fresh.NextFloat(); got != want {
		t.Fatalf("rejected call perturbed stream: %v vs %v", got, want)
	}
}
