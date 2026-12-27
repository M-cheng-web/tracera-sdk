package main

import (
	"archive/zip"
	"bufio"
	"bytes"
	"crypto/sha256"
	"debug/elf"
	"debug/macho"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const version = "1.0.0"
const maxArtifactBytes int64 = 200 * 1024 * 1024 // 200 MiB (TRACERA_PROTOCOL_LIMITS.debugArtifactBytes)
const maxArtifactFiles = 2000

const (
	machoLoadCmdUUID uint32 = 0x1b
	elfNoteGnuBuild  uint32 = 3
)

type manifestBinaryImage struct {
	Path    string `json:"path"`
	UUID    string `json:"uuid,omitempty"`
	Arch    string `json:"arch,omitempty"`
	BuildID string `json:"buildId,omitempty"`
	ABI     string `json:"abi,omitempty"`
}

type manifestFile struct {
	Path      string `json:"path"`
	SizeBytes int64  `json:"sizeBytes"`
	SHA256    string `json:"sha256"`
}

type manifest struct {
	SchemaVersion      int                   `json:"schemaVersion"`
	ArtifactType       string                `json:"artifactType"`
	DebugArtifactID    string                `json:"debugArtifactId"`
	DebugID            string                `json:"debugId,omitempty"`
	DebugIDs           []string              `json:"debugIds,omitempty"`
	MappingID          string                `json:"mappingId,omitempty"`
	Arch               string                `json:"arch,omitempty"`
	ApplicationID      string                `json:"applicationId"`
	ApplicationVersion string                `json:"applicationVersion"`
	BuildNumber        string                `json:"buildNumber"`
	BinaryImages       []manifestBinaryImage `json:"binaryImages,omitempty"`
	Files              []manifestFile        `json:"files"`
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "tracera-artifacts:", err)
		os.Exit(1)
	}
}

func defaultUploadHTTPClient() *http.Client {
	// No total request Timeout so 200 MiB uploads over slow links succeed;
	// keep bounded dial, TLS handshake, and response-header timeouts instead.
	return &http.Client{
		Timeout: 0,
		Transport: &http.Transport{
			Proxy: http.ProxyFromEnvironment,
			DialContext: (&net.Dialer{
				Timeout:   30 * time.Second,
				KeepAlive: 30 * time.Second,
			}).DialContext,
			TLSHandshakeTimeout:   30 * time.Second,
			ResponseHeaderTimeout: 120 * time.Second,
			ExpectContinueTimeout: 5 * time.Second,
		},
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func run(arguments []string) error {
	if len(arguments) == 0 {
		return errors.New("expected manifest, upload or version")
	}
	switch arguments[0] {
	case "version", "--version", "-v":
		fmt.Println(version)
		return nil
	case "manifest":
		return runManifest(arguments[1:])
	case "upload":
		return runUpload(arguments[1:], defaultUploadHTTPClient())
	default:
		return fmt.Errorf("unknown command %q", arguments[0])
	}
}

func runManifest(arguments []string) error {
	flags := flag.NewFlagSet("manifest", flag.ContinueOnError)
	input := flags.String("input", "", "artifact file or directory")
	artifactType := flags.String("type", "", "debug artifact type (dsym|proguard|elf|sourcemap_bundle)")
	applicationID := flags.String("application-id", "", "application identifier")
	applicationVersion := flags.String("application-version", "", "application version")
	buildNumber := flags.String("build-number", "", "build number")
	mappingIDFlag := flags.String("mapping-id", "", "optional explicit R8/ProGuard mappingId override")
	debugIDFlag := flags.String("debug-id", "", "optional explicit debugId override")
	archFlag := flags.String("arch", "", "optional explicit architecture/ABI override")
	output := flags.String("output", "tracera-artifact-manifest.json", "manifest output")
	archive := flags.String("archive", "tracera-debug-artifact.zip", "archive output")
	if err := flags.Parse(arguments); err != nil {
		return err
	}
	for name, value := range map[string]string{"input": *input, "type": *artifactType, "application-id": *applicationID, "application-version": *applicationVersion, "build-number": *buildNumber} {
		if strings.TrimSpace(value) == "" {
			return fmt.Errorf("--%s is required", name)
		}
	}
	if !validArtifactType(*artifactType) {
		return errors.New("unsupported artifact type")
	}
	result, sources, err := buildManifestWithOptions(
		*input,
		*artifactType,
		*applicationID,
		*applicationVersion,
		*buildNumber,
		manifestOptions{
			MappingID: strings.TrimSpace(*mappingIDFlag),
			DebugID:   strings.TrimSpace(*debugIDFlag),
			Arch:      strings.TrimSpace(*archFlag),
		},
		*output,
		*archive,
	)
	if err != nil {
		return err
	}
	encoded, err := json.MarshalIndent(result, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	if err := atomicWrite(*output, encoded, 0o600); err != nil {
		return err
	}
	if err := writeArchive(*archive, encoded, sources); err != nil {
		return err
	}
	fmt.Printf("created manifest %s and archive %s for debug artifact %s\n", filepath.Base(*output), filepath.Base(*archive), result.DebugArtifactID)
	return nil
}

type sourceFile struct{ path, absolute string }

type manifestOptions struct {
	MappingID string
	DebugID   string
	Arch      string
}

func buildManifest(input, artifactType, applicationID, applicationVersion, buildNumber string, excluded ...string) (manifest, []sourceFile, error) {
	return buildManifestWithOptions(input, artifactType, applicationID, applicationVersion, buildNumber, manifestOptions{}, excluded...)
}

func buildManifestWithOptions(input, artifactType, applicationID, applicationVersion, buildNumber string, opts manifestOptions, excluded ...string) (manifest, []sourceFile, error) {
	root, err := filepath.Abs(input)
	if err != nil {
		return manifest{}, nil, err
	}
	excludedPaths := map[string]struct{}{}
	for _, candidate := range excluded {
		if strings.TrimSpace(candidate) == "" {
			continue
		}
		absolute, pathErr := filepath.Abs(candidate)
		if pathErr != nil {
			return manifest{}, nil, pathErr
		}
		excludedPaths[absolute] = struct{}{}
	}
	info, err := os.Stat(root)
	if err != nil {
		return manifest{}, nil, err
	}
	base := filepath.Dir(root)
	if info.IsDir() {
		base = root
	}
	var files []sourceFile
	err = filepath.Walk(root, func(path string, entry os.FileInfo, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() {
			return nil
		}
		if _, skip := excludedPaths[path]; skip {
			return nil
		}
		if !entry.Mode().IsRegular() {
			return fmt.Errorf("non-regular artifact entry %s", filepath.Base(path))
		}
		relative, err := filepath.Rel(base, path)
		if err != nil {
			return err
		}
		relative = filepath.ToSlash(relative)
		if !safeRelativePath(relative) {
			return errors.New("unsafe artifact path")
		}
		files = append(files, sourceFile{path: relative, absolute: path})
		return nil
	})
	if err != nil {
		return manifest{}, nil, err
	}
	sort.Slice(files, func(i, j int) bool { return files[i].path < files[j].path })
	if len(files) == 0 || len(files) > maxArtifactFiles {
		return manifest{}, nil, errors.New("artifact file count is outside limits")
	}
	result := manifest{
		SchemaVersion:      2,
		ArtifactType:       artifactType,
		ApplicationID:      applicationID,
		ApplicationVersion: applicationVersion,
		BuildNumber:        buildNumber,
	}
	var total int64
	var binaryImages []manifestBinaryImage
	var extractedDebugID string
	var extractedDebugIDs []string
	seenDebugIDs := map[string]struct{}{}
	recordDebugID := func(value string) {
		trimmed := strings.TrimSpace(value)
		if trimmed == "" {
			return
		}
		if extractedDebugID == "" {
			extractedDebugID = trimmed
		}
		if _, exists := seenDebugIDs[trimmed]; exists {
			return
		}
		seenDebugIDs[trimmed] = struct{}{}
		extractedDebugIDs = append(extractedDebugIDs, trimmed)
	}
	var extractedMappingID string
	var extractedArchs []string
	seenArchs := map[string]struct{}{}
	recordArch := func(value string) {
		if value == "" {
			return
		}
		if _, exists := seenArchs[value]; exists {
			return
		}
		seenArchs[value] = struct{}{}
		extractedArchs = append(extractedArchs, value)
	}

	for _, file := range files {
		sizeBytes, digest, err := hashFileStream(file.absolute, maxArtifactBytes-total)
		if err != nil {
			return manifest{}, nil, err
		}
		if sizeBytes == 0 {
			return manifest{}, nil, fmt.Errorf("empty artifact file %s", file.path)
		}
		total += sizeBytes
		if total > maxArtifactBytes {
			return manifest{}, nil, errors.New("artifact exceeds 200 MiB")
		}
		result.Files = append(result.Files, manifestFile{Path: file.path, SizeBytes: sizeBytes, SHA256: digest})

		switch artifactType {
		case "dsym":
			if images := extractMachOBinaryImages(file.absolute, file.path); len(images) > 0 {
				binaryImages = append(binaryImages, images...)
				for _, img := range images {
					recordDebugID(img.UUID)
					recordArch(img.Arch)
				}
			}
		case "elf":
			if img, ok := extractELFBinaryImage(file.absolute, file.path); ok {
				binaryImages = append(binaryImages, img)
				recordDebugID(img.BuildID)
				recordArch(img.ABI)
			}
		case "proguard":
			if extractedMappingID == "" {
				if parsedID := extractR8MappingID(file.absolute); parsedID != "" {
					extractedMappingID = parsedID
				} else {
					extractedMappingID = "r8-" + digest[:32]
				}
			}
		case "sourcemap_bundle":
			if strings.HasSuffix(strings.ToLower(file.path), ".map") {
				if parsedID := extractSourcemapDebugID(file.absolute); parsedID != "" {
					recordDebugID(parsedID)
				}
			}
		}
	}

	identity := sha256.Sum256([]byte(fmt.Sprintf("tracera-debug-v1\x00%s\x00%s\x00%s", applicationID, applicationVersion, buildNumber)))
	result.DebugArtifactID = "debug-" + hex.EncodeToString(identity[:])[:40]

	if opts.DebugID != "" {
		result.DebugID = opts.DebugID
		recordDebugID(opts.DebugID)
	}
	if len(extractedDebugIDs) > 0 {
		sort.Strings(extractedDebugIDs)
		result.DebugIDs = extractedDebugIDs
	}
	if opts.DebugID == "" {
		if len(extractedDebugIDs) > 1 {
			// Derive a deterministic composite top-level debugId from ALL sorted object IDs so
			// multi-.so / multi-framework uploads never collide with HTTP 409 when an unchanged
			// dependency (e.g. libc++_shared.so) sorts alphabetically before an updated app .so.
			sum := sha256.Sum256([]byte("tracera-multi-debug-v1\x00" + strings.Join(extractedDebugIDs, "\x00")))
			b := sum[:16]
			b[6] = (b[6] & 0x0f) | 0x40
			b[8] = (b[8] & 0x3f) | 0x80
			result.DebugID = fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
		} else if extractedDebugID != "" {
			result.DebugID = extractedDebugID
		} else if artifactType == "sourcemap_bundle" {
			return manifest{}, nil, errors.New("no debugId found in any .map file; run `node tools/tracera-sourcemaps.mjs inject --dir <dir>` before packaging")
		} else if artifactType != "proguard" {
			result.DebugID = result.DebugArtifactID
		}
	}

	if opts.MappingID != "" {
		result.MappingID = opts.MappingID
	} else if extractedMappingID != "" {
		result.MappingID = extractedMappingID
	}

	if opts.Arch != "" {
		result.Arch = opts.Arch
	} else if len(extractedArchs) > 0 {
		sort.Strings(extractedArchs)
		result.Arch = strings.Join(extractedArchs, ",")
		if len(result.Arch) > 64 {
			result.Arch = extractedArchs[0]
		}
	}

	if len(binaryImages) > 0 {
		result.BinaryImages = binaryImages
	}

	return result, files, nil
}

func hashFileStream(filePath string, remainingLimit int64) (int64, string, error) {
	file, err := os.Open(filePath)
	if err != nil {
		return 0, "", err
	}
	defer file.Close()
	hasher := sha256.New()
	limited := io.LimitReader(file, remainingLimit+1)
	written, err := io.Copy(hasher, limited)
	if err != nil {
		return 0, "", err
	}
	if written > remainingLimit {
		return 0, "", errors.New("artifact exceeds 200 MiB")
	}
	return written, hex.EncodeToString(hasher.Sum(nil)), nil
}

func formatUUID(raw []byte) string {
	if len(raw) != 16 {
		return ""
	}
	hexStr := strings.ToUpper(hex.EncodeToString(raw))
	return hexStr[0:8] + "-" + hexStr[8:12] + "-" + hexStr[12:16] + "-" + hexStr[16:20] + "-" + hexStr[20:32]
}

func machoArchName(cpu macho.Cpu, subCPU uint32) string {
	switch cpu {
	case macho.CpuArm64:
		if (subCPU & 0xff) == 2 {
			return "arm64e"
		}
		return "arm64"
	case macho.CpuAmd64:
		return "x86_64"
	case macho.CpuArm:
		return "arm"
	case macho.Cpu386:
		return "i386"
	default:
		return ""
	}
}

func extractMachOFromFile(f *macho.File, relPath string) (manifestBinaryImage, bool) {
	arch := machoArchName(f.Cpu, f.SubCpu)
	for _, load := range f.Loads {
		raw := load.Raw()
		if len(raw) < 24 {
			continue
		}
		cmd := f.ByteOrder.Uint32(raw[0:4])
		if cmd == machoLoadCmdUUID {
			uuid := formatUUID(raw[8:24])
			if uuid != "" {
				return manifestBinaryImage{Path: relPath, UUID: uuid, Arch: arch}, true
			}
		}
	}
	return manifestBinaryImage{}, false
}

func extractMachOBinaryImages(filePath, relPath string) []manifestBinaryImage {
	if fat, err := macho.OpenFat(filePath); err == nil {
		defer fat.Close()
		var images []manifestBinaryImage
		for _, arch := range fat.Arches {
			if img, ok := extractMachOFromFile(arch.File, relPath); ok {
				images = append(images, img)
			}
		}
		return images
	}
	if f, err := macho.Open(filePath); err == nil {
		defer f.Close()
		if img, ok := extractMachOFromFile(f, relPath); ok {
			return []manifestBinaryImage{img}
		}
	}
	return nil
}

func elfABIName(machine elf.Machine) string {
	switch machine {
	case elf.EM_AARCH64:
		return "arm64-v8a"
	case elf.EM_ARM:
		return "armeabi-v7a"
	case elf.EM_X86_64:
		return "x86_64"
	case elf.EM_386:
		return "x86"
	case elf.EM_RISCV:
		return "riscv64"
	default:
		return ""
	}
}

func parseELFBuildIDFromNotes(data []byte, order interface{ Uint32([]byte) uint32 }) string {
	align4 := func(n uint32) int {
		return int((n + 3) &^ 3)
	}
	offset := 0
	for offset+12 <= len(data) {
		namesz := order.Uint32(data[offset : offset+4])
		descsz := order.Uint32(data[offset+4 : offset+8])
		noteType := order.Uint32(data[offset+8 : offset+12])
		offset += 12
		nameAligned := align4(namesz)
		descAligned := align4(descsz)
		if namesz > 1024 || descsz > 1024 || offset+nameAligned+descAligned > len(data) {
			break
		}
		nameBytes := bytes.TrimRight(data[offset:offset+int(namesz)], "\x00")
		descBytes := data[offset+nameAligned : offset+nameAligned+int(descsz)]
		offset += nameAligned + descAligned
		if noteType == elfNoteGnuBuild && string(nameBytes) == "GNU" && len(descBytes) > 0 {
			return hex.EncodeToString(descBytes)
		}
	}
	return ""
}

func extractELFBinaryImage(filePath, relPath string) (manifestBinaryImage, bool) {
	f, err := elf.Open(filePath)
	if err != nil {
		return manifestBinaryImage{}, false
	}
	defer f.Close()
	abi := elfABIName(f.Machine)
	var buildID string
	if sec := f.Section(".note.gnu.build-id"); sec != nil && sec.Size <= 4096 {
		if data, err := sec.Data(); err == nil {
			buildID = parseELFBuildIDFromNotes(data, f.ByteOrder)
		}
	}
	if buildID == "" {
		for _, sec := range f.Sections {
			if sec.Type == elf.SHT_NOTE && sec.Size > 0 && sec.Size <= 16384 {
				if data, err := sec.Data(); err == nil {
					if id := parseELFBuildIDFromNotes(data, f.ByteOrder); id != "" {
						buildID = id
						break
					}
				}
			}
		}
	}
	if buildID == "" {
		for _, prog := range f.Progs {
			if prog.Type == elf.PT_NOTE && prog.Filesz > 0 && prog.Filesz <= 16384 {
				if data, err := io.ReadAll(io.LimitReader(prog.Open(), 16384)); err == nil {
					if id := parseELFBuildIDFromNotes(data, f.ByteOrder); id != "" {
						buildID = id
						break
					}
				}
			}
		}
	}
	if buildID == "" && abi == "" {
		return manifestBinaryImage{}, false
	}
	return manifestBinaryImage{Path: relPath, BuildID: buildID, ABI: abi}, true
}

func extractR8MappingID(filePath string) string {
	file, err := os.Open(filePath)
	if err != nil {
		return ""
	}
	defer file.Close()
	scanner := bufio.NewScanner(io.LimitReader(file, 64*1024))
	for lineCount := 0; lineCount < 64 && scanner.Scan(); lineCount++ {
		line := strings.TrimSpace(scanner.Text())
		if !strings.HasPrefix(line, "#") {
			if line != "" {
				break
			}
			continue
		}
		comment := strings.TrimSpace(strings.TrimPrefix(line, "#"))
		if strings.HasPrefix(comment, "pg_map_id:") {
			id := strings.TrimSpace(strings.TrimPrefix(comment, "pg_map_id:"))
			if len(id) > 0 && len(id) <= 120 {
				return id
			}
		}
		if strings.HasPrefix(comment, "{") && strings.HasSuffix(comment, "}") {
			var meta map[string]any
			if json.Unmarshal([]byte(comment), &meta) == nil {
				for _, key := range []string{"pg_map_id", "map_id", "mappingId"} {
					if raw, ok := meta[key].(string); ok && strings.TrimSpace(raw) != "" && len(strings.TrimSpace(raw)) <= 120 {
						return strings.TrimSpace(raw)
					}
				}
			}
		}
	}
	return ""
}

func extractSourcemapDebugID(filePath string) string {
	file, err := os.Open(filePath)
	if err != nil {
		return ""
	}
	defer file.Close()
	// Build tools append debugId after sourcesContent and mappings, so the whole document is
	// walked token by token; nested values (sections, extensions) are not this map's identity.
	decoder := json.NewDecoder(file)
	if start, err := decoder.Token(); err != nil || start != json.Delim('{') {
		return ""
	}
	depth, key, awaitingValue := 0, "", false
	for {
		token, err := decoder.Token()
		if err != nil {
			return ""
		}
		switch delim, isDelim := token.(json.Delim); {
		case isDelim && (delim == '{' || delim == '['):
			depth++
		case isDelim && depth == 0:
			return ""
		case isDelim:
			depth--
			awaitingValue = awaitingValue && depth > 0
		case depth > 0:
		case !awaitingValue:
			key, _ = token.(string)
			awaitingValue = true
		default:
			awaitingValue = false
			value, _ := token.(string)
			value = strings.TrimSpace(value)
			if (key == "debugId" || key == "debug_id") && len(value) > 0 && len(value) <= 120 {
				return value
			}
		}
	}
}

// writeArchive streams the deterministic ZIP directly to a temporary file on disk
// (zero large in-memory buffer) before enforcing the 200 MiB ceiling and atomically renaming.
func writeArchive(destination string, encodedManifest []byte, sources []sourceFile) error {
	directory := filepath.Dir(destination)
	if err := os.MkdirAll(directory, 0o700); err != nil {
		return err
	}
	tempFile, err := os.CreateTemp(directory, ".tracera-artifact-*.zip")
	if err != nil {
		return err
	}
	tempPath := tempFile.Name()
	defer os.Remove(tempPath)

	if err := tempFile.Chmod(0o600); err != nil {
		tempFile.Close()
		return err
	}

	writer := zip.NewWriter(tempFile)
	createHeader := func(entryPath string) (io.Writer, error) {
		header := &zip.FileHeader{Name: entryPath, Method: zip.Deflate}
		header.SetModTime(time.Date(1980, 1, 1, 0, 0, 0, 0, time.UTC))
		header.SetMode(0o600)
		return writer.CreateHeader(header)
	}

	manifestEntry, err := createHeader("tracera-manifest.json")
	if err != nil {
		writer.Close()
		tempFile.Close()
		return err
	}
	if _, err := manifestEntry.Write(encodedManifest); err != nil {
		writer.Close()
		tempFile.Close()
		return err
	}

	for _, source := range sources {
		entry, err := createHeader("files/" + source.path)
		if err != nil {
			writer.Close()
			tempFile.Close()
			return err
		}
		input, err := os.Open(source.absolute)
		if err != nil {
			writer.Close()
			tempFile.Close()
			return err
		}
		_, copyErr := io.Copy(entry, input)
		closeErr := input.Close()
		if copyErr != nil {
			writer.Close()
			tempFile.Close()
			return copyErr
		}
		if closeErr != nil {
			writer.Close()
			tempFile.Close()
			return closeErr
		}
	}

	if err := writer.Close(); err != nil {
		tempFile.Close()
		return err
	}
	info, err := tempFile.Stat()
	if err != nil {
		tempFile.Close()
		return err
	}
	if info.Size() <= 0 || info.Size() > maxArtifactBytes {
		tempFile.Close()
		return errors.New("archive exceeds 200 MiB")
	}
	if err := tempFile.Sync(); err != nil {
		tempFile.Close()
		return err
	}
	if err := tempFile.Close(); err != nil {
		return err
	}
	return os.Rename(tempPath, destination)
}

func symbolKindForArtifactType(artifactType string) (string, error) {
	if !validArtifactType(artifactType) {
		return "", fmt.Errorf("unsupported artifact type %q", artifactType)
	}
	return artifactType, nil
}

func runUpload(arguments []string, client *http.Client) error {
	flags := flag.NewFlagSet("upload", flag.ContinueOnError)
	manifestPath := flags.String("manifest", "", "manifest path")
	archivePath := flags.String("archive", "", "archive path")
	serverURL := flags.String("server-url", "", "Tracera server URL (ending with /api)")
	symbolKey := flags.String("symbol-key", "", "project symbol upload key (sym_...); prefer TRACERA_SYMBOL_KEY env")
	symbolKeyFile := flags.String("symbol-key-file", "", "path to file containing project symbol upload key (sym_...)")
	if err := flags.Parse(arguments); err != nil {
		return err
	}
	resolvedSymbolKey := strings.TrimSpace(*symbolKey)
	if resolvedSymbolKey == "" && strings.TrimSpace(*symbolKeyFile) != "" {
		raw, err := os.ReadFile(strings.TrimSpace(*symbolKeyFile))
		if err != nil {
			return fmt.Errorf("read --symbol-key-file: %w", err)
		}
		resolvedSymbolKey = strings.TrimSpace(string(raw))
	}
	if resolvedSymbolKey == "" {
		resolvedSymbolKey = strings.TrimSpace(os.Getenv("TRACERA_SYMBOL_KEY"))
	}
	if *manifestPath == "" || *archivePath == "" || *serverURL == "" || resolvedSymbolKey == "" {
		return errors.New("--manifest, --archive, --server-url and TRACERA_SYMBOL_KEY (or --symbol-key / --symbol-key-file) are required")
	}
	if !strings.HasPrefix(resolvedSymbolKey, "sym_") {
		return errors.New("TRACERA_SYMBOL_KEY must use the project symbol key format (sym_...)")
	}
	manifestBytes, err := os.ReadFile(*manifestPath)
	if err != nil {
		return err
	}
	var metadata manifest
	if err := decodeStrict(manifestBytes, &metadata); err != nil {
		return err
	}
	if err := validateManifest(metadata); err != nil {
		return err
	}
	archiveInfo, err := os.Stat(*archivePath)
	if err != nil {
		return err
	}
	if !archiveInfo.Mode().IsRegular() || archiveInfo.Size() <= 0 || archiveInfo.Size() > maxArtifactBytes {
		return errors.New("archive is outside limits")
	}
	if err := validateArchiveFile(manifestBytes, *archivePath, metadata); err != nil {
		return err
	}
	archiveSize, archiveSHA, err := hashFileStream(*archivePath, maxArtifactBytes)
	if err != nil {
		return err
	}
	kind, err := symbolKindForArtifactType(metadata.ArtifactType)
	if err != nil {
		return err
	}

	base, err := url.Parse(strings.TrimRight(*serverURL, "/"))
	if err != nil || (base.Scheme != "http" && base.Scheme != "https") || base.Host == "" || base.User != nil || base.RawQuery != "" || base.Fragment != "" || (base.Path != "/api" && !strings.HasSuffix(base.Path, "/api")) {
		return errors.New("server URL is invalid")
	}

	debugID := metadata.DebugID
	if debugID == "" && kind != "proguard" {
		debugID = metadata.DebugArtifactID
	}
	mappingID := metadata.MappingID
	if kind == "proguard" && mappingID == "" {
		mappingID = metadata.DebugArtifactID
	}
	releaseVersion := metadata.ApplicationVersion
	if metadata.BuildNumber != "" && len(releaseVersion)+len(metadata.BuildNumber)+3 <= 120 {
		releaseVersion = fmt.Sprintf("%s (%s)", metadata.ApplicationVersion, metadata.BuildNumber)
	}

	ticketEndpoint := *base
	ticketEndpoint.Path = strings.TrimRight(base.Path, "/") + "/symbols/upload-tickets"
	ticketBody := map[string]any{
		"kind":              kind,
		"debugId":           debugID,
		"mappingId":         mappingID,
		"releaseVersion":    releaseVersion,
		"arch":              metadata.Arch,
		"contentType":       "application/zip",
		"expectedSizeBytes": archiveSize,
		"sha256":            archiveSHA,
	}
	var ticket struct {
		Status       string `json:"status"`
		ArtifactID   string `json:"artifactId"`
		SymbolStatus string `json:"symbolStatus"`
		TicketID     string `json:"ticketId"`
		UploadURL    string `json:"uploadUrl"`
		CompleteURL  string `json:"completeUrl"`
		ExpiresAt    string `json:"expiresAt"`
		MaxBytes     int64  `json:"maxBytes"`
	}
	authHeaders := map[string]string{
		"content-type":         "application/json",
		"x-tracera-symbol-key": resolvedSymbolKey,
	}
	if err := jsonRequest(client, http.MethodPost, ticketEndpoint.String(), authHeaders, ticketBody, &ticket); err != nil {
		return err
	}
	if ticket.Status == "committed" {
		if ticket.ArtifactID == "" {
			return errors.New("committed ticket response missing artifactId")
		}
		fmt.Printf("symbol artifact %s already committed\n", ticket.ArtifactID)
		return nil
	}
	if ticket.Status != "upload_required" || ticket.TicketID == "" || len(ticket.TicketID) > 300 || ticket.ExpiresAt == "" {
		return errors.New("ticket response is invalid")
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, ticket.ExpiresAt)
	now := time.Now()
	if err != nil || !expiresAt.After(now) || expiresAt.After(now.Add(2*time.Hour)) {
		return errors.New("ticket expiry is invalid")
	}

	uploadEndpoint := *base
	uploadEndpoint.Path = strings.TrimRight(base.Path, "/") + "/symbols/uploads/" + url.PathEscape(ticket.TicketID)
	if ticket.UploadURL != "" && canonicalURL(ticket.UploadURL) != canonicalURL(uploadEndpoint.String()) {
		// Allow relative path matching when behind reverse proxies while verifying exact path suffix.
		parsedReturned, parseErr := url.Parse(ticket.UploadURL)
		if parseErr != nil || parsedReturned.Path != uploadEndpoint.Path || (parsedReturned.Host != "" && !strings.EqualFold(parsedReturned.Host, uploadEndpoint.Host)) {
			return errors.New("ticket upload URL mismatch")
		}
	}

	if err := streamBinaryUpload(client, http.MethodPut, uploadEndpoint.String(), map[string]string{
		"content-type":         "application/zip",
		"x-tracera-symbol-key": resolvedSymbolKey,
	}, *archivePath, archiveSize, archiveSHA); err != nil {
		return err
	}

	completeEndpoint := uploadEndpoint
	completeEndpoint.Path += "/complete"
	var complete struct {
		Status         string `json:"status"`
		ArtifactID     string `json:"artifactId"`
		SymbolStatus   string `json:"symbolStatus"`
		ProtectedUntil string `json:"protectedUntil"`
	}
	completeBody := map[string]any{"manifest": metadata}
	if err := jsonRequest(client, http.MethodPost, completeEndpoint.String(), authHeaders, completeBody, &complete); err != nil {
		return err
	}
	if complete.Status != "committed" || complete.ArtifactID == "" {
		return errors.New("complete response is invalid")
	}
	fmt.Printf("committed symbol artifact %s from %s\n", complete.ArtifactID, filepath.Base(*archivePath))
	return nil
}

type envelope struct {
	Success   bool            `json:"success"`
	Message   string          `json:"message"`
	Code      string          `json:"code"`
	Result    json.RawMessage `json:"result"`
	Timestamp int64           `json:"timestamp"`
	RequestID string          `json:"requestId"`
}

func jsonRequest(client *http.Client, method, endpoint string, headers map[string]string, body any, result any) error {
	var content io.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			return err
		}
		content = bytes.NewReader(encoded)
	}
	request, err := http.NewRequest(method, endpoint, content)
	if err != nil {
		return err
	}
	for name, value := range headers {
		request.Header.Set(name, value)
	}
	response, err := client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode > 299 {
		return fmt.Errorf("HTTP status %d", response.StatusCode)
	}
	limited, err := io.ReadAll(io.LimitReader(response.Body, 64*1024+1))
	if err != nil {
		return err
	}
	if len(limited) > 64*1024 {
		return errors.New("response exceeds limit")
	}
	var value envelope
	if err := decodeTolerant(limited, &value); err != nil {
		return err
	}
	if !value.Success || value.Code != "SUCCESS" || value.Message != "" || value.RequestID == "" || value.Timestamp <= 0 {
		return errors.New("response envelope is invalid")
	}
	if header := response.Header.Get("x-request-id"); header != "" && header != value.RequestID {
		return errors.New("request ID mismatch")
	}
	if err := decodeTolerant(value.Result, result); err != nil {
		return err
	}
	return nil
}

func streamBinaryUpload(client *http.Client, method, endpoint string, headers map[string]string, filePath string, fileSize int64, expectedSHA string) error {
	file, err := os.Open(filePath)
	if err != nil {
		return err
	}
	defer file.Close()

	request, err := http.NewRequest(method, endpoint, file)
	if err != nil {
		return err
	}
	request.ContentLength = fileSize
	for name, value := range headers {
		request.Header.Set(name, value)
	}
	response, err := client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode > 299 {
		return fmt.Errorf("HTTP status %d", response.StatusCode)
	}
	var uploaded struct {
		Status    string `json:"status"`
		TicketID  string `json:"ticketId"`
		SHA256    string `json:"sha256"`
		SizeBytes int64  `json:"sizeBytes"`
	}
	limited, err := io.ReadAll(io.LimitReader(response.Body, 64*1024+1))
	if err != nil {
		return err
	}
	if len(limited) > 64*1024 {
		return errors.New("response exceeds limit")
	}
	var value envelope
	if err := decodeTolerant(limited, &value); err != nil {
		return err
	}
	if !value.Success || value.Code != "SUCCESS" || value.Message != "" || value.RequestID == "" || value.Timestamp <= 0 {
		return errors.New("upload response is invalid")
	}
	if header := response.Header.Get("x-request-id"); header != "" && header != value.RequestID {
		return errors.New("request ID mismatch")
	}
	if err := decodeTolerant(value.Result, &uploaded); err != nil || uploaded.Status != "uploaded" {
		return errors.New("upload status is invalid")
	}
	if uploaded.SHA256 != "" && uploaded.SHA256 != expectedSHA {
		return errors.New("upload sha256 mismatch")
	}
	return nil
}

func validArtifactType(value string) bool {
	switch value {
	case "dsym", "proguard", "elf", "sourcemap_bundle":
		return true
	}
	return false
}

func safeRelativePath(value string) bool {
	if value == "" || strings.HasPrefix(value, "/") || strings.HasPrefix(value, "~") || strings.Contains(value, "\\") {
		return false
	}
	for _, segment := range strings.Split(value, "/") {
		if segment == "" || segment == ".." {
			return false
		}
	}
	return true
}

func canonicalURL(value string) string {
	parsed, err := url.Parse(value)
	if err != nil {
		return ""
	}
	parsed.RawQuery = ""
	parsed.Fragment = ""
	parsed.User = nil
	return parsed.String()
}

func decodeStrict(content []byte, target any) error {
	decoder := json.NewDecoder(bytes.NewReader(content))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return err
	}
	if decoder.More() {
		return errors.New("JSON contains trailing values")
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		return errors.New("JSON contains trailing content")
	}
	return nil
}

func decodeTolerant(content []byte, target any) error {
	decoder := json.NewDecoder(bytes.NewReader(content))
	if err := decoder.Decode(target); err != nil {
		return err
	}
	if decoder.More() {
		return errors.New("JSON contains trailing values")
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		return errors.New("JSON contains trailing content")
	}
	return nil
}

func validateManifest(value manifest) error {
	if value.SchemaVersion != 2 || !validArtifactType(value.ArtifactType) || !strings.HasPrefix(value.DebugArtifactID, "debug-") || len(value.DebugArtifactID) != 46 || strings.TrimSpace(value.ApplicationID) == "" || strings.TrimSpace(value.ApplicationVersion) == "" || strings.TrimSpace(value.BuildNumber) == "" || len(value.Files) == 0 || len(value.Files) > maxArtifactFiles {
		return errors.New("manifest is invalid")
	}
	identity := sha256.Sum256([]byte(fmt.Sprintf("tracera-debug-v1\x00%s\x00%s\x00%s", value.ApplicationID, value.ApplicationVersion, value.BuildNumber)))
	if value.DebugArtifactID != "debug-"+hex.EncodeToString(identity[:])[:40] {
		return errors.New("manifest debug artifact identity mismatch")
	}
	seen := map[string]struct{}{}
	var total int64
	for _, file := range value.Files {
		if !safeRelativePath(file.Path) || file.SizeBytes <= 0 || len(file.SHA256) != 64 {
			return errors.New("manifest file is invalid")
		}
		if _, exists := seen[file.Path]; exists {
			return errors.New("manifest contains duplicate file")
		}
		seen[file.Path] = struct{}{}
		if _, err := hex.DecodeString(file.SHA256); err != nil {
			return errors.New("manifest file hash is invalid")
		}
		total += file.SizeBytes
		if total > maxArtifactBytes {
			return errors.New("manifest exceeds 200 MiB")
		}
	}
	return nil
}

func validateArchiveFile(manifestBytes []byte, archivePath string, metadata manifest) error {
	reader, err := zip.OpenReader(archivePath)
	if err != nil {
		return err
	}
	defer reader.Close()
	return validateZipReader(&reader.Reader, manifestBytes, metadata)
}

func validateArchive(manifestBytes, archive []byte, metadata manifest) error {
	reader, err := zip.NewReader(bytes.NewReader(archive), int64(len(archive)))
	if err != nil {
		return err
	}
	return validateZipReader(reader, manifestBytes, metadata)
}

func validateZipReader(reader *zip.Reader, manifestBytes []byte, metadata manifest) error {
	expected := make(map[string]manifestFile, len(metadata.Files))
	for _, file := range metadata.Files {
		expected["files/"+file.Path] = file
	}
	seen := map[string]struct{}{}
	manifestSeen := false
	for _, entry := range reader.File {
		if !safeRelativePath(entry.Name) || entry.FileInfo().IsDir() || entry.Mode()&os.ModeType != 0 {
			return errors.New("archive contains unsafe entry")
		}
		if _, duplicate := seen[entry.Name]; duplicate {
			return errors.New("archive contains duplicate entry")
		}
		seen[entry.Name] = struct{}{}
		stream, openErr := entry.Open()
		if openErr != nil {
			return openErr
		}
		if entry.Name == "tracera-manifest.json" {
			content, readErr := io.ReadAll(io.LimitReader(stream, 2*1024*1024+1))
			closeErr := stream.Close()
			if readErr != nil {
				return readErr
			}
			if closeErr != nil {
				return closeErr
			}
			if !bytes.Equal(content, manifestBytes) {
				return errors.New("archive manifest mismatch")
			}
			manifestSeen = true
			continue
		}
		file, exists := expected[entry.Name]
		if !exists {
			stream.Close()
			return errors.New("archive inventory mismatch")
		}
		hasher := sha256.New()
		written, readErr := io.Copy(hasher, io.LimitReader(stream, maxArtifactBytes+1))
		closeErr := stream.Close()
		if readErr != nil {
			return readErr
		}
		if closeErr != nil {
			return closeErr
		}
		if written > maxArtifactBytes {
			return errors.New("archive entry exceeds limit")
		}
		if written != file.SizeBytes {
			return errors.New("archive inventory mismatch")
		}
		if hex.EncodeToString(hasher.Sum(nil)) != file.SHA256 {
			return errors.New("archive file hash mismatch")
		}
	}
	if !manifestSeen || len(seen) != len(expected)+1 {
		return errors.New("archive inventory is incomplete")
	}
	return nil
}

func atomicWrite(path string, content []byte, mode os.FileMode) error {
	directory := filepath.Dir(path)
	if err := os.MkdirAll(directory, 0o700); err != nil {
		return err
	}
	file, err := os.CreateTemp(directory, ".tracera-artifact-*")
	if err != nil {
		return err
	}
	temporary := file.Name()
	defer os.Remove(temporary)
	if err := file.Chmod(mode); err != nil {
		file.Close()
		return err
	}
	if _, err := file.Write(content); err != nil {
		file.Close()
		return err
	}
	if err := file.Sync(); err != nil {
		file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	return os.Rename(temporary, path)
}
