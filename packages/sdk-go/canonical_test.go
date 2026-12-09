package agentstore_test

import (
	"encoding/json"
	"testing"

	agentstore "github.com/agentstore/sdk-go"
)

type canonicalCase struct {
	Name     string          `json:"name"`
	Input    json.RawMessage `json:"input"`
	Expected string          `json:"expected"`
}
type fingerprintCase struct {
	Name              string          `json:"name"`
	Input             json.RawMessage `json:"input"`
	ExpectedCanonical string          `json:"expected_canonical"`
	ExpectedSHA256    string          `json:"expected_sha256"`
}
type canonicalVectors struct {
	Cases        []canonicalCase   `json:"cases"`
	Fingerprints []fingerprintCase `json:"fingerprints"`
}

func decodeAny(t *testing.T, raw json.RawMessage) any {
	t.Helper()
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestCanonicalVectors(t *testing.T) {
	var vec canonicalVectors
	if err := json.Unmarshal(loadVector(t, "canonical.vectors.json"), &vec); err != nil {
		t.Fatal(err)
	}
	for _, tc := range vec.Cases {
		got, err := agentstore.Canonicalize(decodeAny(t, tc.Input))
		if err != nil {
			t.Errorf("case %s: %v", tc.Name, err)
			continue
		}
		if got != tc.Expected {
			t.Errorf("case %s:\n got %s\nwant %s", tc.Name, got, tc.Expected)
		}
	}
	for _, tc := range vec.Fingerprints {
		input := decodeAny(t, tc.Input)
		got, err := agentstore.Canonicalize(input)
		if err != nil {
			t.Errorf("fingerprint %s: %v", tc.Name, err)
			continue
		}
		if got != tc.ExpectedCanonical {
			t.Errorf("fingerprint %s canonical:\n got %s\nwant %s", tc.Name, got, tc.ExpectedCanonical)
		}
		if sha := agentstore.SHA256Hex([]byte(got)); sha != tc.ExpectedSHA256 {
			t.Errorf("fingerprint %s sha256: got %s want %s", tc.Name, sha, tc.ExpectedSHA256)
		}
		m, ok := input.(map[string]any)
		if !ok {
			continue
		}
		typ, _ := m["type"].(string)
		sp, _ := m["step_path"].(string)
		fp, err := agentstore.FingerprintCommand(typ, sp, m["target"])
		if err != nil {
			t.Errorf("fingerprint %s FingerprintCommand: %v", tc.Name, err)
		} else if fp != tc.ExpectedSHA256 {
			t.Errorf("fingerprint %s FingerprintCommand: got %s want %s", tc.Name, fp, tc.ExpectedSHA256)
		}
	}
}
