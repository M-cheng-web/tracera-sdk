//go:build testing

package agent

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const testFingerprint = "0123456789abcdef0123456789abcdef0123456789abcdef"

func TestFingerprintPersistsValidatedValueWithPrivatePermissions(t *testing.T) {
	directory := t.TempDir()
	require.NoError(t, SaveFingerprint(directory, testFingerprint))
	fingerprint, err := GetFingerprint(directory, "host", "cpu")
	require.NoError(t, err)
	assert.Equal(t, testFingerprint, fingerprint)
	info, err := os.Stat(filepath.Join(directory, fingerprintFileName))
	require.NoError(t, err)
	assert.Equal(t, os.FileMode(0o600), info.Mode().Perm())
}

func TestFingerprintRejectsInvalidPersistedValue(t *testing.T) {
	directory := t.TempDir()
	require.Error(t, SaveFingerprint(directory, "not-a-fingerprint"))
	require.NoError(t, os.WriteFile(filepath.Join(directory, fingerprintFileName), []byte("invalid"), 0o600))
	_, err := GetFingerprint(directory, "host", "cpu")
	require.Error(t, err)
	stored, err := os.ReadFile(filepath.Join(directory, fingerprintFileName))
	require.NoError(t, err)
	assert.Equal(t, "invalid", string(stored))
}

func TestDeleteFingerprintIsIdempotent(t *testing.T) {
	directory := t.TempDir()
	require.NoError(t, DeleteFingerprint(directory))
	require.NoError(t, SaveFingerprint(directory, testFingerprint))
	require.NoError(t, DeleteFingerprint(directory))
	_, err := os.Stat(filepath.Join(directory, fingerprintFileName))
	assert.ErrorIs(t, err, os.ErrNotExist)
}
