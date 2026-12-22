// Command package generates customer attribution, provenance and SHA-256 files.
package main

import (
	"archive/tar"
	"compress/gzip"
	"crypto/sha256"
	"debug/buildinfo"
	"encoding/hex"
	"encoding/json"
	"fmt"
	app "github.com/M-cheng-web/tracera-sdk/agent/system"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
)

type module struct {
	Path, Version, Sum, Dir string
	Main                    bool
}

func must(err error) {
	if err != nil {
		panic(err)
	}
}
func copyFile(source, target string) {
	data, err := os.ReadFile(source)
	must(err)
	must(os.MkdirAll(filepath.Dir(target), 0755))
	must(os.WriteFile(target, data, 0644))
}
func writeJSON(path string, value any) {
	data, err := json.MarshalIndent(value, "", "  ")
	must(err)
	must(os.WriteFile(path, append(data, '\n'), 0644))
}

func writeArchive(directory, archivePath string, epoch time.Time) (resultErr error) {
	temporaryPath := archivePath + ".tmp"
	defer func() {
		if resultErr != nil {
			_ = os.Remove(temporaryPath)
		}
	}()
	output, err := os.OpenFile(temporaryPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0644)
	if err != nil {
		return err
	}
	gzipWriter, err := gzip.NewWriterLevel(output, gzip.BestCompression)
	if err != nil {
		_ = output.Close()
		return err
	}
	gzipWriter.Header.ModTime = epoch
	gzipWriter.Header.OS = 255
	tarWriter := tar.NewWriter(gzipWriter)
	parent := filepath.Dir(directory)
	err = filepath.WalkDir(directory, func(path string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if !info.IsDir() && !info.Mode().IsRegular() {
			return fmt.Errorf("release archive entry is not a regular file or directory: %s", path)
		}
		relative, err := filepath.Rel(parent, path)
		if err != nil {
			return err
		}
		header, err := tar.FileInfoHeader(info, "")
		if err != nil {
			return err
		}
		header.Name = filepath.ToSlash(relative)
		if info.IsDir() && !strings.HasSuffix(header.Name, "/") {
			header.Name += "/"
		}
		header.ModTime = epoch
		header.AccessTime = time.Time{}
		header.ChangeTime = time.Time{}
		header.Uid = 0
		header.Gid = 0
		header.Uname = ""
		header.Gname = ""
		if err := tarWriter.WriteHeader(header); err != nil {
			return err
		}
		if info.IsDir() {
			return nil
		}
		input, err := os.Open(path)
		if err != nil {
			return err
		}
		_, copyErr := io.Copy(tarWriter, input)
		closeErr := input.Close()
		if copyErr != nil {
			return copyErr
		}
		return closeErr
	})
	if err == nil {
		err = tarWriter.Close()
	} else {
		_ = tarWriter.Close()
	}
	if err == nil {
		err = gzipWriter.Close()
	} else {
		_ = gzipWriter.Close()
	}
	if err == nil {
		err = output.Close()
	} else {
		_ = output.Close()
	}
	if err != nil {
		return err
	}
	if err := os.Rename(temporaryPath, archivePath); err != nil {
		return err
	}
	return nil
}

func main() {
	if len(os.Args) != 5 {
		panic("usage: package <release-directory> <version> <os> <arch>")
	}
	directory, version, targetOS, arch := os.Args[1], os.Args[2], os.Args[3], os.Args[4]
	root, err := os.Getwd()
	must(err)
	binaryName := "tracera-agent"
	if targetOS == "windows" {
		binaryName = "tracera-agent.exe"
	}
	binaryPath := filepath.Join(directory, binaryName)
	binaryInfo, err := buildinfo.ReadFile(binaryPath)
	must(err)
	linkedModules := make(map[string]bool, len(binaryInfo.Deps))
	for _, dependency := range binaryInfo.Deps {
		module := dependency
		if dependency.Replace != nil {
			module = dependency.Replace
		}
		linkedModules[module.Path+"@"+module.Version] = true
	}
	for _, name := range []string{"README.md", "LICENSE", "NOTICE"} {
		copyFile(name, filepath.Join(directory, name))
	}
	if targetOS == "windows" {
		copyFile(filepath.Join("build", "windows-run.ps1"), filepath.Join(directory, "windows-run.ps1"))
		for _, name := range []string{"install.ps1", "uninstall.ps1", "verify.ps1", "start.ps1", "stop.ps1", "status.ps1", "logs.ps1", "lifecycle.ps1"} {
			copyFile(filepath.Join("build", "windows-lifecycle.ps1"), filepath.Join(directory, name))
		}
	} else if targetOS == "darwin" {
		copyFile(filepath.Join("build", "darwin-run.sh"), filepath.Join(directory, "darwin-run.sh"))
		must(os.Chmod(filepath.Join(directory, "darwin-run.sh"), 0755))
		for _, name := range []string{"install.sh", "uninstall.sh", "verify.sh", "start.sh", "stop.sh", "status.sh", "logs.sh", "lifecycle.sh"} {
			copyFile(filepath.Join("build", "darwin-lifecycle.sh"), filepath.Join(directory, name))
			must(os.Chmod(filepath.Join(directory, name), 0755))
		}
	} else {
		for _, name := range []string{"tracera-agent.service", "install.sh", "uninstall.sh", "verify.sh", "package-common.sh"} {
			copyFile(filepath.Join("build", name), filepath.Join(directory, name))
			if strings.HasSuffix(name, ".sh") {
				must(os.Chmod(filepath.Join(directory, name), 0755))
			}
		}
	}
	output, err := exec.Command("go", "list", "-m", "-json", "all").Output()
	must(err)
	decoder := json.NewDecoder(strings.NewReader(string(output)))
	modules := []map[string]string{}
	for {
		var item module
		if err := decoder.Decode(&item); err == io.EOF {
			break
		} else {
			must(err)
		}
		if item.Main {
			continue
		}
		if !linkedModules[item.Path+"@"+item.Version] {
			continue
		}
		if item.Dir == "" {
			panic("module source unavailable: " + item.Path)
		}
		modules = append(modules, map[string]string{"path": item.Path, "version": item.Version, "sum": item.Sum})
		count := 0
		must(filepath.WalkDir(item.Dir, func(path string, entry os.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if entry.IsDir() {
				return nil
			}
			name := strings.ToUpper(entry.Name())
			if !(name == "LICENSE" || strings.HasPrefix(name, "LICENSE.") || strings.HasPrefix(name, "LICENSE-") || name == "COPYING" || name == "NOTICE" || name == "PATENTS") {
				return nil
			}
			relative, err := filepath.Rel(item.Dir, path)
			if err != nil {
				return err
			}
			copyFile(path, filepath.Join(directory, "licenses", item.Path+"@"+item.Version, relative))
			count++
			return nil
		}))
		if count == 0 {
			panic("license not found for " + item.Path)
		}
	}
	copyFile(filepath.Join(runtime.GOROOT(), "LICENSE"), filepath.Join(directory, "licenses", "go-LICENSE"))
	sort.Slice(modules, func(i, j int) bool { return modules[i]["path"] < modules[j]["path"] })
	if len(modules) != len(linkedModules) {
		panic(fmt.Sprintf("linked module inventory mismatch: binary=%d source=%d", len(linkedModules), len(modules)))
	}
	writeJSON(filepath.Join(directory, "DEPENDENCIES.json"), map[string]any{"goVersion": binaryInfo.GoVersion, "modules": modules})
	hash := sha256.New()
	must(filepath.WalkDir(root, func(path string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		relative, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		if entry.IsDir() {
			if relative == "dist" || relative == ".git" {
				return filepath.SkipDir
			}
			return nil
		}
		if entry.Type()&os.ModeSymlink != 0 {
			return fmt.Errorf("source symlink is not allowed: %s", relative)
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		sum := sha256.Sum256(data)
		fmt.Fprintf(hash, "%x  %s\n", sum, filepath.ToSlash(relative))
		return nil
	}))
	binary, err := os.ReadFile(binaryPath)
	must(err)
	binaryHash := sha256.Sum256(binary)
	writeJSON(filepath.Join(directory, "BUILD-MANIFEST.json"), map[string]any{"version": version, "protocolVersion": app.ProtocolVersion, "os": targetOS, "arch": arch, "goVersion": binaryInfo.GoVersion, "sourceSHA256": hex.EncodeToString(hash.Sum(nil)), "binarySHA256": hex.EncodeToString(binaryHash[:]), "gitRevision": os.Getenv("TRACERA_BUILD_REVISION"), "dirtyWorktree": os.Getenv("TRACERA_BUILD_DIRTY") != "false", "evidenceKind": "local-build"})
	var lines []string
	must(filepath.WalkDir(directory, func(path string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() {
			return nil
		}
		relative, err := filepath.Rel(directory, path)
		if err != nil {
			return err
		}
		if relative == "SHA256SUMS" {
			return nil
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		sum := sha256.Sum256(data)
		lines = append(lines, fmt.Sprintf("%x  %s", sum, filepath.ToSlash(relative)))
		return nil
	}))
	sort.Strings(lines)
	must(os.WriteFile(filepath.Join(directory, "SHA256SUMS"), []byte(strings.Join(lines, "\n")+"\n"), 0644))
	epochSeconds, err := strconv.ParseInt(os.Getenv("SOURCE_DATE_EPOCH"), 10, 64)
	must(err)
	must(writeArchive(directory, directory+".tar.gz", time.Unix(epochSeconds, 0).UTC()))
}
