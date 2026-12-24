// Package health records traffic from an authenticated Hub connection.
// Reading health never creates evidence or proves historical persistence.
package health

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/M-cheng-web/tracera-sdk/agent/system/agent/utils"
)

// healthMu serializes access to healthFile path and .connection-health disk I/O
// across concurrent goroutines (including Windows where concurrent O_TRUNC/Remove fails).
var healthMu sync.Mutex

// healthFile is the path to the health file
var healthFile = getHealthFilePath()

func getHealthFilePath() string {
	return filepath.Join(utils.DefaultDataDir(), ".connection-health")
}

func Configure(dataDir string) {
	healthMu.Lock()
	defer healthMu.Unlock()
	healthFile = filepath.Join(dataDir, ".connection-health")
}

func updateHealthFile(path string) error {
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	return file.Close()
}

// Check checks if the agent is connected by checking the modification time of the health file
func Check() error {
	healthMu.Lock()
	path := healthFile
	healthMu.Unlock()
	if !filepath.IsAbs(path) {
		return errors.New("TRACERA_AGENT_DATA_DIR must be an absolute directory")
	}
	fileInfo, err := os.Lstat(path)
	if err != nil {
		return err
	}
	age := time.Since(fileInfo.ModTime())
	if !fileInfo.Mode().IsRegular() || age < 0 || age > 91*time.Second {
		return errors.New("unhealthy")
	}
	return nil
}

// Update updates the modification time of the health file
func Update() error {
	healthMu.Lock()
	defer healthMu.Unlock()
	return updateHealthFile(healthFile)
}

// CleanUp removes the health file
func CleanUp() error {
	healthMu.Lock()
	defer healthMu.Unlock()
	err := os.Remove(healthFile)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}
