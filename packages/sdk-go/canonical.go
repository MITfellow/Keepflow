package agentstore

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

// Canonical JSON per ADR-0016 (RFC 8785 JCS subset): UTF-16 key order,
// minimal string escaping, ECMA Number::toString numbers. Supported
// values: nil, bool, string, float32/64, int/uint kinds, json.Number,
// map[string]any (and reflect string-keyed maps), []any and other slices
// via reflection. Non-JSON values are rejected, never normalized away.

func Canonicalize(value any) (string, error) {
	var sb strings.Builder
	if err := canonicalValue(&sb, value, make(map[uintptr]bool)); err != nil {
		return "", err
	}
	return sb.String(), nil
}

func CanonicalBytes(value any) ([]byte, error) {
	s, err := Canonicalize(value)
	if err != nil {
		return nil, err
	}
	return []byte(s), nil
}

// SHA256Hex is lowercase hex SHA-256 of b.
func SHA256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

// FingerprintCommand is sha256(canonical({type, step_path, target})) hex.
func FingerprintCommand(typ, stepPath string, target any) (string, error) {
	if typ == "" {
		return "", fmt.Errorf("canonical: fingerprint type must be non-empty")
	}
	b, err := CanonicalBytes(map[string]any{"type": typ, "step_path": stepPath, "target": target})
	if err != nil {
		return "", err
	}
	return SHA256Hex(b), nil
}

func canonicalValue(sb *strings.Builder, v any, seen map[uintptr]bool) error {
	switch val := v.(type) {
	case nil:
		sb.WriteString("null")
		return nil
	case bool:
		if val {
			sb.WriteString("true")
		} else {
			sb.WriteString("false")
		}
		return nil
	case string:
		return writeJSONString(sb, val)
	case float64:
		s, err := formatECMANumber(val)
		if err != nil {
			return err
		}
		sb.WriteString(s)
		return nil
	case float32:
		s, err := formatECMANumber(float64(val))
		if err != nil {
			return err
		}
		sb.WriteString(s)
		return nil
	case json.Number:
		f, err := val.Float64()
		if err != nil {
			return fmt.Errorf("canonicalize: invalid number %q", string(val))
		}
		s, err := formatECMANumber(f)
		if err != nil {
			return err
		}
		sb.WriteString(s)
		return nil
	case int:
		sb.WriteString(strconv.FormatInt(int64(val), 10))
		return nil
	case int8:
		sb.WriteString(strconv.FormatInt(int64(val), 10))
		return nil
	case int16:
		sb.WriteString(strconv.FormatInt(int64(val), 10))
		return nil
	case int32:
		sb.WriteString(strconv.FormatInt(int64(val), 10))
		return nil
	case int64:
		sb.WriteString(strconv.FormatInt(val, 10))
		return nil
	case uint:
		sb.WriteString(strconv.FormatUint(uint64(val), 10))
		return nil
	case uint8:
		sb.WriteString(strconv.FormatUint(uint64(val), 10))
		return nil
	case uint16:
		sb.WriteString(strconv.FormatUint(uint64(val), 10))
		return nil
	case uint32:
		sb.WriteString(strconv.FormatUint(uint64(val), 10))
		return nil
	case uint64:
		sb.WriteString(strconv.FormatUint(val, 10))
		return nil
	case map[string]any:
		return writeObject(sb, reflect.ValueOf(val), seen)
	case []any:
		return writeArray(sb, reflect.ValueOf(val), seen)
	}
	// Reflection fallback for other maps/slices with string keys.
	rv := reflect.ValueOf(v)
	switch rv.Kind() {
	case reflect.Map:
		if rv.Type().Key().Kind() != reflect.String {
			return fmt.Errorf("canonicalize: map key type %s is not a JSON value", rv.Type().Key())
		}
		if rv.IsNil() {
			sb.WriteString("null")
			return nil
		}
		return writeObject(sb, rv, seen)
	case reflect.Slice, reflect.Array:
		if rv.Type().Elem().Kind() == reflect.Uint8 {
			return fmt.Errorf("canonicalize: []byte is not a JSON value (encode explicitly)")
		}
		return writeArray(sb, rv, seen)
	case reflect.Interface, reflect.Pointer:
		if rv.IsNil() {
			sb.WriteString("null")
			return nil
		}
		return canonicalValue(sb, rv.Elem().Interface(), seen)
	}
	return fmt.Errorf("canonicalize: %T is not a JSON value", v)
}

func writeObject(sb *strings.Builder, rv reflect.Value, seen map[uintptr]bool) error {
	ptr := rv.Pointer()
	if seen[ptr] {
		return fmt.Errorf("canonicalize: circular structure is not a JSON value")
	}
	seen[ptr] = true
	defer delete(seen, ptr)
	keys := rv.MapKeys()
	strs := make([]string, 0, len(keys))
	for _, k := range keys {
		strs = append(strs, k.String())
	}
	sort.Slice(strs, func(i, j int) bool { return compareUTF16(strs[i], strs[j]) < 0 })
	sb.WriteString("{")
	for i, ks := range strs {
		if i > 0 {
			sb.WriteByte(',')
		}
		if err := writeJSONString(sb, ks); err != nil {
			return err
		}
		sb.WriteByte(':')
		mv := rv.MapIndex(reflect.ValueOf(ks).Convert(rv.Type().Key()))
		if err := canonicalValue(sb, mv.Interface(), seen); err != nil {
			return err
		}
	}
	sb.WriteString("}")
	return nil
}

func writeArray(sb *strings.Builder, rv reflect.Value, seen map[uintptr]bool) error {
	if rv.Kind() == reflect.Slice {
		ptr := rv.Pointer()
		if seen[ptr] {
			return fmt.Errorf("canonicalize: circular structure is not a JSON value")
		}
		seen[ptr] = true
		defer delete(seen, ptr)
	}
	sb.WriteString("[")
	for i := 0; i < rv.Len(); i++ {
		if i > 0 {
			sb.WriteByte(',')
		}
		if err := canonicalValue(sb, rv.Index(i).Interface(), seen); err != nil {
			return err
		}
	}
	sb.WriteString("]")
	return nil
}

// compareUTF16 compares strings by UTF-16 code units (RFC 8785 key order).
func compareUTF16(a, b string) int {
	au := utf16.Encode([]rune(a))
	bu := utf16.Encode([]rune(b))
	for i := 0; i < len(au) && i < len(bu); i++ {
		if au[i] != bu[i] {
			if au[i] < bu[i] {
				return -1
			}
			return 1
		}
	}
	switch {
	case len(au) < len(bu):
		return -1
	case len(au) > len(bu):
		return 1
	}
	return 0
}

func writeJSONString(sb *strings.Builder, s string) error {
	sb.WriteByte('"')
	for len(s) > 0 {
		r, size := utf8.DecodeRuneInString(s)
		rest := s[size:]
		_ = rest
		switch r {
		case '"':
			sb.WriteString(`\"`)
		case '\\':
			sb.WriteString(`\\`)
		case '\b':
			sb.WriteString(`\b`)
		case '\f':
			sb.WriteString(`\f`)
		case '\n':
			sb.WriteString(`\n`)
		case '\r':
			sb.WriteString(`\r`)
		case '\t':
			sb.WriteString(`\t`)
		default:
			if r == utf8.RuneError && size == 1 {
				// Invalid UTF-8 byte (a valid U+FFFD decodes with size 3).
				return fmt.Errorf("canonicalize: string is not valid UTF-8")
			}
			if r < 0x20 {
				fmt.Fprintf(sb, `\u%04x`, r)
			} else {
				sb.WriteRune(r)
			}
		}
		s = rest
	}
	sb.WriteByte('"')
	return nil
}

// formatECMANumber renders f per ECMA-262 Number::toString (the RFC 8785
// §3.2.3 rendering), including "-0" -> "0". Digits come from Go's shortest
// round-trip 'e' format; notation selection follows the ECMA rules:
// fixed notation for decimal-point position n in (-6, 21], exponent after.
func formatECMANumber(f float64) (string, error) {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return "", fmt.Errorf("canonicalize: non-finite number (%v) is not a JSON value", f)
	}
	if f == 0 {
		return "0", nil
	}
	sign := ""
	abs := f
	if f < 0 {
		sign = "-"
		abs = -f
	}
	// Shortest scientific form, e.g. "1.2345e+20", "1e-07", "19" -> "1.9e+01".
	es := strconv.FormatFloat(abs, 'e', -1, 64)
	mant, expStr, ok := strings.Cut(es, "e")
	if !ok {
		return "", fmt.Errorf("canonicalize: unexpected float format %q", es)
	}
	exp, err := strconv.Atoi(expStr)
	if err != nil {
		return "", fmt.Errorf("canonicalize: unexpected float exponent %q", es)
	}
	digits := strings.Replace(mant, ".", "", 1)
	k := len(digits)
	n := exp + 1 // decimal point position: value = digits * 10^(n-k)
	switch {
	case k <= n && n <= 21:
		return sign + digits + strings.Repeat("0", n-k), nil
	case 0 < n && n <= 21:
		return sign + digits[:n] + "." + digits[n:], nil
	case -6 < n && n <= 0:
		return sign + "0." + strings.Repeat("0", -n) + digits, nil
	default:
		e := n - 1
		expPart := strconv.Itoa(e)
		if e >= 0 {
			expPart = "+" + expPart
		}
		if k == 1 {
			return sign + digits + "e" + expPart, nil
		}
		return sign + digits[:1] + "." + digits[1:] + "e" + expPart, nil
	}
}
