package main

import (
	"os"
	"strings"
	"testing"
)

func TestCommandExposesOnlyProfileAsConnectionInput(t *testing.T) {
	source, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	for _, obsolete := range []string{"HUB_KEY_FILE", "TOKEN_FILE", "HUB_URL"} {
		if strings.Contains(string(source), obsolete) {
			t.Fatalf("obsolete connection input remains: %s", obsolete)
		}
	}
	if !strings.Contains(string(source), `"profile"`) {
		t.Fatal("canonical --profile input is missing")
	}
	if strings.Contains(string(source), `"access-key"`) {
		t.Fatal("CLI argv --access-key flag must not exist (use --access-key-stdin or --access-key-file)")
	}
	for _, required := range []string{`"access-key-stdin"`, `"access-key-file"`, `"allow-insecure-http"`, `"ca-cert"`} {
		if !strings.Contains(string(source), required) {
			t.Fatalf("required secure profile flag missing: %s", required)
		}
	}
}
