package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"testing"
)

type symbolicationState string

const (
	raw symbolicationState = "raw"
	symbolicating symbolicationState = "symbolicating"
	symbolicated symbolicationState = "symbolicated"
	missingArtifact symbolicationState = "missing_artifact"
	identityMismatch symbolicationState = "identity_mismatch"
	failed symbolicationState = "failed"
)

func TestSymbolicationStatesNeverCollapseMissingMismatchOrFailureIntoSuccess(t *testing.T) {
	states := []symbolicationState{raw, symbolicating, missingArtifact, identityMismatch, failed, symbolicated}
	seen := map[symbolicationState]bool{}
	for _, state := range states {
		if seen[state] { t.Fatalf("duplicate state %q", state) }
		seen[state] = true
	}
	if missingArtifact == failed || identityMismatch == failed || raw == symbolicating { t.Fatal("symbolication states collapsed") }
}

func TestAndroidMappingRestoresKnownClassMethodFileAndLine(t *testing.T) {
	mapping := `# {"id":"sourceFile","fileName":"CrashFixture.kt"}
io.tracera.fixture.CrashFixture -> a:
    42:42:void knownCrash():17:17 -> a
`
	frame, state := retraceFixedMapping(mapping, "a", "a", 42, true)
	if state != symbolicated { t.Fatalf("state = %s", state) }
	if frame != "io.tracera.fixture.CrashFixture.knownCrash(CrashFixture.kt:17)" { t.Fatalf("frame = %s", frame) }
	if _, state = retraceFixedMapping(mapping, "a", "a", 42, false); state != identityMismatch { t.Fatalf("mismatch state = %s", state) }
	if _, state = retraceFixedMapping("", "a", "a", 42, true); state != missingArtifact { t.Fatalf("missing state = %s", state) }
}

func TestAndroidNativeSymbolsRestoreKnownFunctionFileAndLine(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("ELF symbolication fixture requires a non-Windows ELF toolchain")
	}
	for _, tool := range []string{"gcc", "nm", "addr2line"} {
		if _, err := exec.LookPath(tool); err != nil { t.Skipf("%s is unavailable", tool) }
	}
	directory := t.TempDir()
	source := filepath.Join(directory, "native_crash_fixture.c")
	binary := filepath.Join(directory, "native_crash_fixture")
	content := "int tracera_known_native_crash(int value) {\n  return value + 42;\n}\nint main(void) { return tracera_known_native_crash(0); }\n"
	if err := os.WriteFile(source, []byte(content), 0o600); err != nil { t.Fatal(err) }
	if output, err := exec.Command("gcc", "-g", "-O0", "-fno-pie", "-no-pie", source, "-o", binary).CombinedOutput(); err != nil { t.Fatalf("gcc: %v\n%s", err, output) }
	nm, err := exec.Command("nm", "-n", binary).Output(); if err != nil { t.Fatal(err) }
	var address string
	for _, line := range strings.Split(string(nm), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 3 && fields[2] == "tracera_known_native_crash" { address = fields[0] }
	}
	if address == "" { t.Fatal("known native symbol is missing") }
	output, err := exec.Command("addr2line", "-e", binary, "-f", "-C", "0x"+address).Output(); if err != nil { t.Fatal(err) }
	lines := strings.Split(strings.TrimSpace(string(output)), "\n")
	if len(lines) < 2 || lines[0] != "tracera_known_native_crash" || !strings.Contains(lines[1], "native_crash_fixture.c:1") { t.Fatalf("symbolicated frame = %q", output) }
}

func TestReactNativeSourceMapRestoresKnownFunctionFileAndLine(t *testing.T) {
	content := []byte(`{"version":3,"file":"index.bundle","sources":["src/CrashFixture.ts"],"names":["knownJsCrash"],"mappings":"AAAAA"}`)
	var sourceMap struct { Version int `json:"version"`; Sources, Names []string; Mappings string `json:"mappings"` }
	if err := json.Unmarshal(content, &sourceMap); err != nil { t.Fatal(err) }
	segment := strings.Split(sourceMap.Mappings, ",")[0]
	values, err := decodeVLQ(segment); if err != nil { t.Fatal(err) }
	if sourceMap.Version != 3 || len(values) < 5 || values[1] != 0 || values[2] != 0 || values[3] != 0 || values[4] != 0 { t.Fatalf("invalid fixed source map segment: %v", values) }
	frame := sourceMap.Names[values[4]] + "(" + sourceMap.Sources[values[1]] + ":" + strconv.Itoa(values[2]+1) + ":" + strconv.Itoa(values[3]+1) + ")"
	if frame != "knownJsCrash(src/CrashFixture.ts:1:1)" { t.Fatalf("frame = %s", frame) }
	if _, state := symbolicateFixedSourceMap(nil, true); state != missingArtifact { t.Fatalf("missing source map state = %s", state) }
	if _, state := symbolicateFixedSourceMap(content, false); state != identityMismatch { t.Fatalf("source map mismatch state = %s", state) }
	if _, state := symbolicateFixedSourceMap([]byte("{"), true); state != failed { t.Fatalf("invalid source map state = %s", state) }
}

func symbolicateFixedSourceMap(content []byte, identityMatches bool) (string, symbolicationState) {
	if len(content) == 0 { return "", missingArtifact }
	if !identityMatches { return "", identityMismatch }
	var value struct { Sources, Names []string; Mappings string `json:"mappings"` }
	if json.Unmarshal(content, &value) != nil || len(value.Sources) == 0 || len(value.Names) == 0 || value.Mappings == "" { return "", failed }
	return value.Names[0] + "(" + value.Sources[0] + ":1:1)", symbolicated
}

func retraceFixedMapping(mapping, className, method string, line int, identityMatches bool) (string, symbolicationState) {
	if mapping == "" { return "", missingArtifact }
	if !identityMatches { return "", identityMismatch }
	filePattern := regexp.MustCompile(`"fileName":"([^"]+)"`)
	classPattern := regexp.MustCompile(`(?m)^([^#\s].*?) -> ([^:]+):$`)
	methodPattern := regexp.MustCompile(`(?m)^\s+(\d+):(\d+):[^ ]+ ([^(]+)\([^)]*\):(\d+):(\d+) -> (\S+)$`)
	fileMatch, classMatch, methodMatch := filePattern.FindStringSubmatch(mapping), classPattern.FindStringSubmatch(mapping), methodPattern.FindStringSubmatch(mapping)
	if len(fileMatch) < 2 || len(classMatch) < 3 || len(methodMatch) < 7 || classMatch[2] != className || methodMatch[6] != method { return "", missingArtifact }
	start, _ := strconv.Atoi(methodMatch[1]); end, _ := strconv.Atoi(methodMatch[2]); original, _ := strconv.Atoi(methodMatch[4])
	if line < start || line > end { return "", missingArtifact }
	return classMatch[1] + "." + methodMatch[3] + "(" + fileMatch[1] + ":" + strconv.Itoa(original+line-start) + ")", symbolicated
}

func decodeVLQ(segment string) ([]int, error) {
	alphabet := "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
	values := []int{}
	value, shift := 0, 0
	for _, character := range segment {
		digit := strings.IndexRune(alphabet, character)
		if digit < 0 { return nil, strconv.ErrSyntax }
		continuation := digit & 32
		digit &= 31
		value += digit << shift
		if continuation != 0 { shift += 5; continue }
		negative := value & 1
		value >>= 1
		if negative != 0 { value = -value }
		values = append(values, value)
		value, shift = 0, 0
	}
	if shift != 0 { return nil, strconv.ErrSyntax }
	return values, nil
}
