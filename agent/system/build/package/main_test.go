package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestWriteArchiveIsReproducible(t *testing.T) {
	root := t.TempDir()
	directory := filepath.Join(root, "tracera-agent-1.0.0-linux-amd64")
	if err := os.MkdirAll(filepath.Join(directory, "nested"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(directory, "nested", "NOTICE"), []byte("notice\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(directory, "tracera-agent"), []byte("binary\n"), 0755); err != nil {
		t.Fatal(err)
	}
	epoch := time.Unix(1700000000, 0).UTC()
	first := filepath.Join(root, "first.tar.gz")
	second := filepath.Join(root, "second.tar.gz")
	if err := writeArchive(directory, first, epoch); err != nil {
		t.Fatal(err)
	}
	later := epoch.Add(24 * time.Hour)
	if err := filepath.WalkDir(directory, func(path string, _ os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		return os.Chtimes(path, later, later)
	}); err != nil {
		t.Fatal(err)
	}
	if err := writeArchive(directory, second, epoch); err != nil {
		t.Fatal(err)
	}
	firstBytes, err := os.ReadFile(first)
	if err != nil {
		t.Fatal(err)
	}
	secondBytes, err := os.ReadFile(second)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(firstBytes, secondBytes) {
		t.Fatal("archives differ after source mtimes changed")
	}

	compressed, err := gzip.NewReader(bytes.NewReader(firstBytes))
	if err != nil {
		t.Fatal(err)
	}
	reader := tar.NewReader(compressed)
	for {
		header, err := reader.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		if header.Uid != 0 || header.Gid != 0 || !header.ModTime.Equal(epoch) {
			t.Fatalf("non-deterministic metadata for %s", header.Name)
		}
	}
	if err := compressed.Close(); err != nil {
		t.Fatal(err)
	}
}
