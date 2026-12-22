//go:build windows

package agent

import (
	"fmt"
	"os"
	"path/filepath"
	"sync"
)

var (
	smartctlOnce sync.Once
	smartctlPath string
	smartctlErr  error
)

func findBundledSmartctl() (string, error) {
	smartctlOnce.Do(func() {
		agentPath, err := os.Executable()
		if err != nil {
			smartctlErr = fmt.Errorf("resolve Agent executable: %w", err)
			return
		}
		candidate := filepath.Join(filepath.Dir(agentPath), "tools", "smartctl.exe")
		info, err := os.Stat(candidate)
		if err != nil || !info.Mode().IsRegular() {
			smartctlErr = fmt.Errorf("operator-provided smartctl is unavailable: %s", candidate)
			return
		}
		smartctlPath = candidate
	})

	return smartctlPath, smartctlErr
}
