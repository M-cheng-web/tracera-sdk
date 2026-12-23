//go:build linux && testing

package agent

import (
	"os"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/entities/systemd"
)

func TestSystemdSnapshotRetainsLastSuccessfulInventory(t *testing.T) {
	collectedAt := time.UnixMilli(2_000)
	manager := &systemdManager{
		serviceStatsMap: map[string]*systemd.Service{
			"z.service": {Name: "z.service", State: systemd.StatusActive},
			"a.service": {Name: "a.service", State: systemd.StatusFailed},
		},
		lastSuccessfulRefresh: collectedAt,
	}

	services, total, failed, updatedAt, ok := manager.snapshot()
	require.True(t, ok)
	assert.Equal(t, uint16(2), total)
	assert.Equal(t, uint16(1), failed)
	assert.Equal(t, collectedAt, updatedAt)
	require.Len(t, services, 2)
	assert.Equal(t, "a.service", services[0].Name)
	assert.Equal(t, "z.service", services[1].Name)

	services[0].Name = "changed"
	assert.Contains(t, manager.serviceStatsMap, "a.service", "published services must not mutate retained authority")
}

func TestIncompleteSystemdScanKeepsPreviousInventory(t *testing.T) {
	collectedAt := time.UnixMilli(2_000)
	manager := &systemdManager{
		serviceStatsMap: map[string]*systemd.Service{
			"a.service": {Name: "a.service"},
			"z.service": {Name: "z.service"},
		},
		lastSuccessfulRefresh: collectedAt,
	}
	visited := map[string]struct{}{"a.service": {}}

	manager.finishRefresh(visited, false)
	assert.Len(t, manager.serviceStatsMap, 2)
	assert.Equal(t, collectedAt, manager.lastSuccessfulRefresh)

	manager.finishRefresh(visited, true)
	assert.Len(t, manager.serviceStatsMap, 1)
	assert.True(t, manager.lastSuccessfulRefresh.After(collectedAt))
}

func TestUnescapeServiceName(t *testing.T) {
	tests := []struct {
		input    string
		expected string
	}{
		{"nginx.service", "nginx.service"},                                     // No escaping needed
		{"test\\x2dwith\\x2ddashes.service", "test-with-dashes.service"},       // \x2d is dash
		{"service\\x20with\\x20spaces.service", "service with spaces.service"}, // \x20 is space
		{"mixed\\x2dand\\x2dnormal", "mixed-and-normal"},                       // Mixed escaped and normal
		{"no-escape-here", "no-escape-here"},                                   // No escape sequences
		{"", ""},                                                               // Empty string
		{"\\x2d\\x2d", "--"},                                                   // Multiple escapes
	}

	for _, test := range tests {
		t.Run(test.input, func(t *testing.T) {
			result := unescapeServiceName(test.input)
			assert.Equal(t, test.expected, result)
		})
	}
}

func TestUnescapeServiceNameInvalid(t *testing.T) {
	// Test invalid escape sequences - should return original string
	invalidInputs := []string{
		"invalid\\x",   // Incomplete escape
		"invalid\\xZZ", // Invalid hex
		"invalid\\x2",  // Incomplete hex
		"invalid\\xyz", // Not a valid escape
	}

	for _, input := range invalidInputs {
		t.Run(input, func(t *testing.T) {
			result := unescapeServiceName(input)
			assert.Equal(t, input, result, "Invalid escape sequences should return original string")
		})
	}
}

func TestIsSystemdAvailable(t *testing.T) {
	// Note: This test's result will vary based on the actual system running the tests
	// On systems with systemd, it should return true
	// On systems without systemd, it should return false
	result := isSystemdAvailable()

	// Check if either the /run/systemd/system directory exists or PID 1 is systemd
	runSystemdExists := false
	if _, err := os.Stat("/run/systemd/system"); err == nil {
		runSystemdExists = true
	}

	pid1IsSystemd := false
	if data, err := os.ReadFile("/proc/1/comm"); err == nil {
		pid1IsSystemd = strings.TrimSpace(string(data)) == "systemd"
	}

	expected := runSystemdExists || pid1IsSystemd

	assert.Equal(t, expected, result, "isSystemdAvailable should correctly detect systemd presence")

	// Log the result for informational purposes
	if result {
		t.Log("Systemd is available on this system")
	} else {
		t.Log("Systemd is not available on this system")
	}
}

func TestGetServicePatterns(t *testing.T) {
	// Service patterns are fixed to *.service (hidden Beszel env overrides removed).
	t.Setenv("TRACERA_AGENT_SERVICE_PATTERNS", "nginx,apache")
	t.Setenv("SERVICE_PATTERNS", "nginx")
	assert.Equal(t, []string{"*.service"}, getServicePatterns())
}
