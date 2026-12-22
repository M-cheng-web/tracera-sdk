package traceraagent_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAgentForkHasOnlyOutboundRuntime(t *testing.T) {
	if _, err := os.Stat(filepath.Join("cmd", "tracera-agent", "main.go")); err != nil {
		t.Fatalf("tracera-agent command is missing: %v", err)
	}

	forbidden := []string{
		"internal/hub",
		"pocketbase",
		"gliderlabs/ssh",
		"internal/ghupdate",
		"BESZEL_AGENT_",
		"net.Listen(",
		"ListenAndServe(",
		"http.Server{",
		"ssh.NewServerConn(",
	}
	err := filepath.WalkDir(".", func(path string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() || filepath.Ext(path) != ".go" || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		data, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		for _, value := range forbidden {
			if strings.Contains(string(data), value) {
				t.Errorf("%s contains forbidden outbound-agent dependency %q", path, value)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
