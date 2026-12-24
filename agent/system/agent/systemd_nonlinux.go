//go:build !linux

package agent

import (
	"context"
	"errors"
	"time"

	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/entities/systemd"
)

// systemdManager manages the collection of systemd service statistics.
type systemdManager struct{}

// newSystemdManager creates a new systemdManager.
func newSystemdManager() (*systemdManager, error) {
	return nil, nil
}

// getServiceStats returns nil for non-linux systems.
func (sm *systemdManager) getServiceStats(conn any, refresh bool) []*systemd.Service {
	return nil
}

// getServiceStatsCount returns 0 for non-linux systems.
func (sm *systemdManager) getServiceStatsCount() int {
	return 0
}

// getFailedServiceCount returns 0 for non-linux systems.
func (sm *systemdManager) getFailedServiceCount() uint16 {
	return 0
}

func (sm *systemdManager) snapshot() ([]*systemd.Service, uint16, uint16, time.Time, bool) {
	return nil, 0, 0, time.Time{}, false
}

func (sm *systemdManager) getServiceDetails(context.Context, string) (systemd.ServiceDetails, error) {
	return nil, errors.ErrUnsupported
}

func (sm *systemdManager) Close() {}
