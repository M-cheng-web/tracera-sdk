//go:build !linux && testing

package agent

import (
	"errors"
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestNewSystemdManager(t *testing.T) {
	manager, err := newSystemdManager()
	assert.NoError(t, err)
	assert.Nil(t, manager, "non-Linux hosts must not advertise systemd collection")
}

func TestSystemdManagerGetServiceDetails(t *testing.T) {
	manager := &systemdManager{}

	result, err := manager.getServiceDetails("any-service")
	assert.Error(t, err)
	assert.ErrorIs(t, err, errors.ErrUnsupported)
	assert.Nil(t, result)

	// Test with empty service name
	result, err = manager.getServiceDetails("")
	assert.Error(t, err)
	assert.ErrorIs(t, err, errors.ErrUnsupported)
	assert.Nil(t, result)
}
