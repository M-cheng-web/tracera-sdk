package main

import (
	"archive/zip"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestDefaultUploadHTTPClientHasNoTotalTimeoutFor200MiBUploads(t *testing.T) {
	client := defaultUploadHTTPClient()
	if client.Timeout != 0 {
		t.Fatalf("expected 0 total transfer timeout, got %v", client.Timeout)
	}
	transport, ok := client.Transport.(*http.Transport)
	if !ok || transport.ResponseHeaderTimeout <= 0 || transport.TLSHandshakeTimeout <= 0 {
		t.Fatalf("expected bounded connect/TLS/header timeouts on transport")
	}
}

func TestArchiveValidationRejectsTamperedFileContent(t *testing.T) {
	root := t.TempDir()
	source := filepath.Join(root, "app.sym")
	if err := os.WriteFile(source, []byte("original"), 0o600); err != nil {
		t.Fatal(err)
	}
	metadata, _, err := buildManifest(source, "elf", "io.tracera.test", "1", "1")
	if err != nil {
		t.Fatal(err)
	}
	manifestBytes, err := json.Marshal(metadata)
	if err != nil {
		t.Fatal(err)
	}
	var archive bytes.Buffer
	writer := zip.NewWriter(&archive)
	manifestEntry, err := writer.Create("tracera-manifest.json")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = manifestEntry.Write(manifestBytes); err != nil {
		t.Fatal(err)
	}
	fileEntry, err := writer.Create("files/app.sym")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = fileEntry.Write([]byte("tampered")); err != nil {
		t.Fatal(err)
	}
	if err = writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err = validateArchive(manifestBytes, archive.Bytes(), metadata); err == nil || !strings.Contains(err.Error(), "hash mismatch") {
		t.Fatalf("expected hash mismatch, got %v", err)
	}
}

func TestManifestExtractsMachOUUIDAndArch(t *testing.T) {
	// Synthesize a minimal valid 64-bit little-endian Mach-O header with a single LC_UUID load command.
	buf := bytes.NewBuffer(nil)
	_ = binary.Write(buf, binary.LittleEndian, uint32(0xfeedfacf)) // MH_MAGIC_64
	_ = binary.Write(buf, binary.LittleEndian, uint32(0x0100000c)) // CPU_TYPE_ARM64
	_ = binary.Write(buf, binary.LittleEndian, uint32(0))          // CPU_SUBTYPE_ARM64_ALL
	_ = binary.Write(buf, binary.LittleEndian, uint32(10))         // MH_DSYM
	_ = binary.Write(buf, binary.LittleEndian, uint32(1))          // ncmds = 1
	_ = binary.Write(buf, binary.LittleEndian, uint32(24))         // sizeofcmds = 24
	_ = binary.Write(buf, binary.LittleEndian, uint32(0))          // flags
	_ = binary.Write(buf, binary.LittleEndian, uint32(0))          // reserved (64-bit header)
	_ = binary.Write(buf, binary.LittleEndian, uint32(0x1b))       // LC_UUID
	_ = binary.Write(buf, binary.LittleEndian, uint32(24))         // cmdsize
	uuidBytes := []byte{0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0xde, 0xf0, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88}
	buf.Write(uuidBytes)

	dir := t.TempDir()
	dwarfFile := filepath.Join(dir, "Contents", "Resources", "DWARF", "App")
	if err := os.MkdirAll(filepath.Dir(dwarfFile), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dwarfFile, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	metadata, _, err := buildManifest(dir, "dsym", "io.tracera.ios", "1.0.0", "10")
	if err != nil {
		t.Fatal(err)
	}
	expectedUUID := "12345678-9ABC-DEF0-1122-334455667788"
	if metadata.DebugID != expectedUUID {
		t.Fatalf("expected debugId %s, got %q", expectedUUID, metadata.DebugID)
	}
	if metadata.Arch != "arm64" {
		t.Fatalf("expected arch arm64, got %q", metadata.Arch)
	}
	if len(metadata.BinaryImages) != 1 || metadata.BinaryImages[0].UUID != expectedUUID || metadata.BinaryImages[0].Arch != "arm64" {
		t.Fatalf("unexpected binaryImages: %+v", metadata.BinaryImages)
	}
}

func TestManifestExtractsELFBuildIDAndABI(t *testing.T) {
	// Synthesize a minimal 64-bit little-endian ELF (EM_AARCH64) with a PT_NOTE containing NT_GNU_BUILD_ID.
	note := bytes.NewBuffer(nil)
	_ = binary.Write(note, binary.LittleEndian, uint32(4))    // namesz = len("GNU\0")
	_ = binary.Write(note, binary.LittleEndian, uint32(8))    // descsz = 8 bytes
	_ = binary.Write(note, binary.LittleEndian, uint32(3))    // NT_GNU_BUILD_ID
	note.Write([]byte("GNU\x00"))
	note.Write([]byte{0xde, 0xad, 0xbe, 0xef, 0x01, 0x23, 0x45, 0x67})

	const ehdrSize = 64
	const phdrSize = 56
	noteOffset := uint64(ehdrSize + phdrSize)
	noteSize := uint64(note.Len())

	elfBuf := bytes.NewBuffer(nil)
	// e_ident (16 bytes)
	elfBuf.Write([]byte{0x7f, 'E', 'L', 'F', 2, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0})
	_ = binary.Write(elfBuf, binary.LittleEndian, uint16(3))        // ET_DYN
	_ = binary.Write(elfBuf, binary.LittleEndian, uint16(183))      // EM_AARCH64
	_ = binary.Write(elfBuf, binary.LittleEndian, uint32(1))        // EV_CURRENT
	_ = binary.Write(elfBuf, binary.LittleEndian, uint64(0))        // e_entry
	_ = binary.Write(elfBuf, binary.LittleEndian, uint64(ehdrSize)) // e_phoff
	_ = binary.Write(elfBuf, binary.LittleEndian, uint64(0))        // e_shoff
	_ = binary.Write(elfBuf, binary.LittleEndian, uint32(0))        // e_flags
	_ = binary.Write(elfBuf, binary.LittleEndian, uint16(ehdrSize)) // e_ehsize
	_ = binary.Write(elfBuf, binary.LittleEndian, uint16(phdrSize)) // e_phentsize
	_ = binary.Write(elfBuf, binary.LittleEndian, uint16(1))        // e_phnum
	_ = binary.Write(elfBuf, binary.LittleEndian, uint16(0))        // e_shentsize
	_ = binary.Write(elfBuf, binary.LittleEndian, uint16(0))        // e_shnum
	_ = binary.Write(elfBuf, binary.LittleEndian, uint16(0))        // e_shstrndx
	// Elf64_Phdr (PT_NOTE = 4)
	_ = binary.Write(elfBuf, binary.LittleEndian, uint32(4))        // p_type = PT_NOTE
	_ = binary.Write(elfBuf, binary.LittleEndian, uint32(4))        // p_flags = PF_R
	_ = binary.Write(elfBuf, binary.LittleEndian, noteOffset)       // p_offset
	_ = binary.Write(elfBuf, binary.LittleEndian, noteOffset)       // p_vaddr
	_ = binary.Write(elfBuf, binary.LittleEndian, noteOffset)       // p_paddr
	_ = binary.Write(elfBuf, binary.LittleEndian, noteSize)         // p_filesz
	_ = binary.Write(elfBuf, binary.LittleEndian, noteSize)         // p_memsz
	_ = binary.Write(elfBuf, binary.LittleEndian, uint64(4))        // p_align
	elfBuf.Write(note.Bytes())

	dir := t.TempDir()
	soFile := filepath.Join(dir, "arm64-v8a", "libapp.so")
	if err := os.MkdirAll(filepath.Dir(soFile), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(soFile, elfBuf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}

	metadata, _, err := buildManifest(dir, "elf", "io.tracera.android", "1.0.0", "10")
	if err != nil {
		t.Fatal(err)
	}
	if metadata.DebugID != "deadbeef01234567" {
		t.Fatalf("expected buildId deadbeef01234567, got %q", metadata.DebugID)
	}
	if metadata.Arch != "arm64-v8a" {
		t.Fatalf("expected abi arm64-v8a, got %q", metadata.Arch)
	}
	if len(metadata.BinaryImages) != 1 || metadata.BinaryImages[0].BuildID != "deadbeef01234567" || metadata.BinaryImages[0].ABI != "arm64-v8a" {
		t.Fatalf("unexpected binaryImages: %+v", metadata.BinaryImages)
	}
}

func makeSyntheticElfWithBuildID(buildID []byte) []byte {
	note := bytes.NewBuffer(nil)
	_ = binary.Write(note, binary.LittleEndian, uint32(4))
	_ = binary.Write(note, binary.LittleEndian, uint32(len(buildID)))
	_ = binary.Write(note, binary.LittleEndian, uint32(3))
	note.Write([]byte("GNU\x00"))
	note.Write(buildID)
	const ehdrSize = 64
	const phdrSize = 56
	noteOffset := uint64(ehdrSize + phdrSize)
	noteSize := uint64(note.Len())
	elfBuf := bytes.NewBuffer(nil)
	elfBuf.Write([]byte{0x7f, 'E', 'L', 'F', 2, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0})
	_ = binary.Write(elfBuf, binary.LittleEndian, uint16(3))
	_ = binary.Write(elfBuf, binary.LittleEndian, uint16(183))
	_ = binary.Write(elfBuf, binary.LittleEndian, uint32(1))
	_ = binary.Write(elfBuf, binary.LittleEndian, uint64(0))
	_ = binary.Write(elfBuf, binary.LittleEndian, uint64(ehdrSize))
	_ = binary.Write(elfBuf, binary.LittleEndian, uint64(0))
	_ = binary.Write(elfBuf, binary.LittleEndian, uint32(0))
	_ = binary.Write(elfBuf, binary.LittleEndian, uint16(ehdrSize))
	_ = binary.Write(elfBuf, binary.LittleEndian, uint16(phdrSize))
	_ = binary.Write(elfBuf, binary.LittleEndian, uint16(1))
	_ = binary.Write(elfBuf, binary.LittleEndian, uint16(0))
	_ = binary.Write(elfBuf, binary.LittleEndian, uint16(0))
	_ = binary.Write(elfBuf, binary.LittleEndian, uint16(0))
	_ = binary.Write(elfBuf, binary.LittleEndian, uint32(4))
	_ = binary.Write(elfBuf, binary.LittleEndian, uint32(4))
	_ = binary.Write(elfBuf, binary.LittleEndian, noteOffset)
	_ = binary.Write(elfBuf, binary.LittleEndian, noteOffset)
	_ = binary.Write(elfBuf, binary.LittleEndian, noteOffset)
	_ = binary.Write(elfBuf, binary.LittleEndian, noteSize)
	_ = binary.Write(elfBuf, binary.LittleEndian, noteSize)
	_ = binary.Write(elfBuf, binary.LittleEndian, uint64(4))
	elfBuf.Write(note.Bytes())
	return elfBuf.Bytes()
}

func TestManifestMultiObjectCompositeDebugIDPreventsVersionCollision(t *testing.T) {
	sharedDep := makeSyntheticElfWithBuildID([]byte{0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11})
	appV1 := makeSyntheticElfWithBuildID([]byte{0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa})
	appV2 := makeSyntheticElfWithBuildID([]byte{0xbb, 0xbb, 0xbb, 0xbb, 0xbb, 0xbb, 0xbb, 0xbb})

	buildRelease := func(appBytes []byte, version string) manifest {
		dir := t.TempDir()
		abiDir := filepath.Join(dir, "arm64-v8a")
		if err := os.MkdirAll(abiDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(abiDir, "libc++_shared.so"), sharedDep, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(abiDir, "libmy_app.so"), appBytes, 0o600); err != nil {
			t.Fatal(err)
		}
		m, _, err := buildManifest(dir, "elf", "io.tracera.android", version, "10")
		if err != nil {
			t.Fatal(err)
		}
		return m
	}

	m1 := buildRelease(appV1, "1.0.0")
	m2 := buildRelease(appV2, "1.0.1")
	if m1.DebugID == m2.DebugID {
		t.Fatalf("expected distinct composite debugId across releases with shared dependency, both got %q", m1.DebugID)
	}
	if m1.DebugID == "1111111111111111" {
		t.Fatalf("expected composite debugId instead of alphabetically-first dependency buildId")
	}
	if len(m1.DebugIDs) != 2 || len(m2.DebugIDs) != 2 {
		t.Fatalf("expected both individual buildIds in debugIds: v1=%v v2=%v", m1.DebugIDs, m2.DebugIDs)
	}
}

func TestManifestExtractsR8MappingID(t *testing.T) {
	dir := t.TempDir()
	mapping := filepath.Join(dir, "mapping.txt")
	content := "# compiler: R8\n# pg_map_id: 9f8e7d6c5b4a\nio.tracera.App -> a:\n"
	if err := os.WriteFile(mapping, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	metadata, _, err := buildManifest(mapping, "proguard", "io.tracera.android", "1.0.0", "10")
	if err != nil {
		t.Fatal(err)
	}
	if metadata.MappingID != "9f8e7d6c5b4a" {
		t.Fatalf("expected mappingId 9f8e7d6c5b4a, got %q", metadata.MappingID)
	}
}

func TestManifestIsDeterministicBoundedAndUsesRelativePaths(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "symbols"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "symbols", "app.sym"), []byte("symbol-data"), 0o600); err != nil {
		t.Fatal(err)
	}
	first, sources, err := buildManifest(root, "elf", "io.tracera.test", "1.0.0", "42")
	if err != nil {
		t.Fatal(err)
	}
	second, _, err := buildManifest(root, "elf", "io.tracera.test", "1.0.0", "42")
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(first, second) {
		t.Fatalf("manifest is not deterministic")
	}
	if first.DebugArtifactID != "debug-20ce1e59a5558784d3a19f9306eff82713b3913e" {
		t.Fatalf("debug artifact identity = %s", first.DebugArtifactID)
	}
	if first.Files[0].Path != "symbols/app.sym" || strings.Contains(first.Files[0].Path, root) {
		t.Fatalf("unsafe path: %q", first.Files[0].Path)
	}
	manifestBytes, _ := json.Marshal(first)
	archive := filepath.Join(t.TempDir(), "artifact.zip")
	if err := writeArchive(archive, manifestBytes, sources); err != nil {
		t.Fatal(err)
	}
	reader, err := zip.OpenReader(archive)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	if len(reader.File) != 2 {
		t.Fatalf("archive entries = %d", len(reader.File))
	}
}

func TestUploadUsesSymbolsEndpointsAndSymbolKey(t *testing.T) {
	directory := t.TempDir()
	manifestPath := filepath.Join(directory, "manifest.json")
	archivePath := filepath.Join(directory, "artifact.zip")
	content := []byte("symbol-payload")
	sourcePath := filepath.Join(directory, "app.dSYM")
	if err := os.WriteFile(sourcePath, content, 0o600); err != nil {
		t.Fatal(err)
	}
	metadata, sources, err := buildManifest(sourcePath, "dsym", "io.tracera.test", "1.0.0", "1")
	if err != nil {
		t.Fatal(err)
	}
	encoded, _ := json.Marshal(metadata)
	if err := os.WriteFile(manifestPath, encoded, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := writeArchive(archivePath, encoded, sources); err != nil {
		t.Fatal(err)
	}
	var steps []string
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		steps = append(steps, request.Method+" "+request.URL.Path)
		if request.Header.Get("x-tracera-symbol-key") != "sym_test_secret_key_1234567890" {
			writer.WriteHeader(http.StatusUnauthorized)
			return
		}
		if request.Header.Get("x-tracera-access-key") != "" {
			t.Error("legacy x-tracera-access-key must never be sent")
		}
		writer.Header().Set("content-type", "application/json")
		writer.Header().Set("x-request-id", "request-1")
		writeEnvelope := func(result any) {
			_ = json.NewEncoder(writer).Encode(map[string]any{"success": true, "message": "", "code": "SUCCESS", "result": result, "timestamp": 1, "requestId": "request-1"})
		}
		switch {
		case request.Method == http.MethodPost && request.URL.Path == "/api/symbols/upload-tickets":
			body, _ := io.ReadAll(request.Body)
			var ticket map[string]any
			_ = json.Unmarshal(body, &ticket)
			if ticket["kind"] != "dsym" {
				t.Errorf("expected kind=dsym, got %v", ticket["kind"])
			}
			if ticket["contentType"] != "application/zip" {
				t.Errorf("expected contentType=application/zip, got %v", ticket["contentType"])
			}
			writeEnvelope(map[string]any{
				"status":      "upload_required",
				"ticketId":    "ticket-1",
				"uploadUrl":   fmt.Sprintf("%s/api/symbols/uploads/ticket-1", server.URL),
				"completeUrl": fmt.Sprintf("%s/api/symbols/uploads/ticket-1/complete", server.URL),
				"expiresAt":   time.Now().Add(10 * time.Minute).UTC().Format(time.RFC3339Nano),
				"maxBytes":    maxArtifactBytes,
			})
		case request.Method == http.MethodPut && request.URL.Path == "/api/symbols/uploads/ticket-1":
			body, _ := io.ReadAll(request.Body)
			if len(body) == 0 {
				t.Error("empty streamed upload body")
			}
			writeEnvelope(map[string]any{"status": "uploaded", "ticketId": "ticket-1", "sizeBytes": len(body)})
		case request.Method == http.MethodPost && request.URL.Path == "/api/symbols/uploads/ticket-1/complete":
			writeEnvelope(map[string]any{
				"status":         "committed",
				"artifactId":     "artifact-uuid-1",
				"symbolStatus":   "precompiling",
				"protectedUntil": time.Now().Add(7 * 24 * time.Hour).UTC().Format(time.RFC3339Nano),
			})
		default:
			writer.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()

	t.Setenv("TRACERA_SYMBOL_KEY", "sym_test_secret_key_1234567890")
	arguments := []string{"--manifest", manifestPath, "--archive", archivePath, "--server-url", server.URL + "/api"}
	if err := runUpload(arguments, server.Client()); err != nil {
		t.Fatal(err)
	}
	expected := []string{
		"POST /api/symbols/upload-tickets",
		"PUT /api/symbols/uploads/ticket-1",
		"POST /api/symbols/uploads/ticket-1/complete",
	}
	if !reflect.DeepEqual(steps, expected) {
		t.Fatalf("steps = %v, want %v", steps, expected)
	}
}

func TestUploadRejectsLegacyNonSymPrefixKey(t *testing.T) {
	t.Setenv("TRACERA_SYMBOL_KEY", "ak_legacy_key_must_fail")
	err := runUpload([]string{"--manifest", "a", "--archive", "b", "--server-url", "https://tracera.test/api"}, defaultUploadHTTPClient())
	if err == nil || !strings.Contains(err.Error(), "sym_") {
		t.Fatalf("expected sym_ format rejection, got %v", err)
	}
}

func TestManifestFindsSourcemapDebugIDBehindLargeSources(t *testing.T) {
	const debugID = "11111111-1111-4111-8111-111111111111"
	directory := t.TempDir()
	mapFile := filepath.Join(directory, "app.js.map")
	large := strings.Repeat("a", 3*1024*1024)
	content := `{"version":3,"x_nested":{"debugId":"wrong"},"names":[],"sourcesContent":["` + large + `"],"mappings":"AAAA","debugId":"` + debugID + `"}`
	if err := os.WriteFile(mapFile, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	metadata, _, err := buildManifest(directory, "sourcemap_bundle", "io.tracera.web", "1.0.0", "1")
	if err != nil {
		t.Fatal(err)
	}
	if metadata.DebugID != debugID {
		t.Fatalf("expected debugId %s, got %q", debugID, metadata.DebugID)
	}

	if err := os.WriteFile(mapFile, []byte(`{"version":3,"sources":["debugId"],"mappings":"AAAA"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := buildManifest(directory, "sourcemap_bundle", "io.tracera.web", "1.0.0", "1"); err == nil || !strings.Contains(err.Error(), "debugId") {
		t.Fatalf("expected a missing debugId error, got %v", err)
	}
}
