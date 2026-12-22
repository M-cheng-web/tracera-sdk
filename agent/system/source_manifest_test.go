package traceraagent_test

import (
	"encoding/json"
	"os"
	"testing"
)

type sourceManifest struct {
	SchemaVersion        int      `json:"schemaVersion"`
	Upstream             string   `json:"upstream"`
	Version              string   `json:"version"`
	Commit               string   `json:"commit"`
	SHA256               string   `json:"sha256"`
	License              string   `json:"license"`
	SourceFileCount      int      `json:"sourceFileCount"`
	TraceraModifications []string `json:"traceraModifications"`
	Unported             []struct {
		Capability string `json:"capability"`
		Reason     string `json:"reason"`
	} `json:"unported"`
	Verification struct {
		SourceHashVerified    bool   `json:"sourceHashVerified"`
		LicenseNoticeVerified bool   `json:"licenseNoticeVerified"`
		ImplementationState   string `json:"implementationState"`
	} `json:"verification"`
}

func TestSourceManifestLocksUpstreamProvenance(t *testing.T) {
	data, err := os.ReadFile("SOURCE-MANIFEST.json")
	if err != nil {
		t.Fatalf("read source manifest: %v", err)
	}
	var manifest sourceManifest
	if err := json.Unmarshal(data, &manifest); err != nil {
		t.Fatalf("decode source manifest: %v", err)
	}
	if manifest.Upstream != "https://github.com/henrygd/beszel" {
		t.Fatalf("unexpected upstream: %q", manifest.Upstream)
	}
	if manifest.Version != "0.19.0" {
		t.Fatalf("unexpected version: %q", manifest.Version)
	}
	if len(manifest.Commit) != 40 || len(manifest.SHA256) != 64 {
		t.Fatalf("source is not immutably locked: commit=%q sha256=%q", manifest.Commit, manifest.SHA256)
	}
	if manifest.License != "MIT" {
		t.Fatalf("unexpected license: %q", manifest.License)
	}
	if manifest.SchemaVersion != 3 || manifest.SourceFileCount != 471 {
		t.Fatalf("unexpected source inventory: schema=%d files=%d", manifest.SchemaVersion, manifest.SourceFileCount)
	}
	if !manifest.Verification.SourceHashVerified || !manifest.Verification.LicenseNoticeVerified || manifest.Verification.ImplementationState == "" {
		t.Fatalf("source verification declaration is incomplete: %+v", manifest.Verification)
	}
	if len(manifest.TraceraModifications) < 5 {
		t.Fatalf("Tracera modification inventory is incomplete: %v", manifest.TraceraModifications)
	}
	requiredExclusions := map[string]bool{
		"PocketBase Hub/auth/user management":               false,
		"Beszel OAuth/OIDC and password-reset flows":        false,
		"Beszel backup/S3 and multi-user sharing":           false,
		"Shoutrrr provider URL matrix":                      false,
		"Beszel Hub HTTP server and update self-management": false,
		"Command palette and Cmd/Ctrl+K":                    false,
	}
	for _, item := range manifest.Unported {
		if _, required := requiredExclusions[item.Capability]; required && item.Reason != "" {
			requiredExclusions[item.Capability] = true
		}
	}
	for capability, present := range requiredExclusions {
		if !present {
			t.Fatalf("missing explicit unported rationale for %q", capability)
		}
	}
}
