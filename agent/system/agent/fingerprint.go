package agent

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/shirou/gopsutil/v4/cpu"
	"github.com/shirou/gopsutil/v4/host"
)

const fingerprintFileName = "fingerprint"

// ReadFingerprint reports persisted identity without creating or replacing it.
func ReadFingerprint(dataDir string) (string, error) { return readFingerprint(dataDir) }

// knownBadUUID is a commonly known "product_uuid" that is not unique across systems.
const knownBadUUID = "03000200-0400-0500-0006-000700080009"

// GetFingerprint returns the agent fingerprint. It first tries to read a saved
// fingerprint from the data directory. If not found (or dataDir is empty), it
// generates one from system properties. The hostname and cpuModel parameters are
// used as fallback material if host.HostID() fails. If either is empty, they
// are fetched from the system automatically.
//
// If a new fingerprint is generated and a dataDir is provided, it is saved.
func GetFingerprint(dataDir, hostname, cpuModel string) (string, error) {
	if dataDir == "" {
		return "", errors.New("persistent data directory is required")
	}
	if fp, err := readFingerprint(dataDir); err == nil {
		return fp, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	fp := generateFingerprint(hostname, cpuModel)
	if err := SaveFingerprint(dataDir, fp); err != nil {
		return "", err
	}
	return fp, nil
}

// generateFingerprint creates a fingerprint from system properties.
// It tries host.HostID() first, falling back to hostname + cpuModel.
// If hostname or cpuModel are empty, they are fetched from the system.
func generateFingerprint(hostname, cpuModel string) string {
	fingerprint, err := host.HostID()
	if err != nil || fingerprint == "" || fingerprint == knownBadUUID {
		if hostname == "" {
			hostname, _ = os.Hostname()
		}
		if cpuModel == "" {
			if info, err := cpu.Info(); err == nil && len(info) > 0 {
				cpuModel = info[0].ModelName
			}
			if cpuModel == "" {
				cpuModel = getCpuModelFromCpuinfo()
			}
		}
		fingerprint = hostname + cpuModel
	}

	sum := sha256.Sum256([]byte(fingerprint))
	return hex.EncodeToString(sum[:24])
}

// ResolveMachineID returns a deterministic live host machine identifier separate from
// the persisted dataDir fingerprint so cloning a dataDir onto another host is detected.
func ResolveMachineID(fallback string) string {
	hostID, err := host.HostID()
	if err == nil {
		hostID = strings.TrimSpace(hostID)
	}
	if err != nil || hostID == "" || hostID == knownBadUUID {
		hostname, _ := os.Hostname()
		cpuModel := ""
		if info, cpuErr := cpu.Info(); cpuErr == nil && len(info) > 0 {
			cpuModel = info[0].ModelName
		}
		if cpuModel == "" {
			cpuModel = getCpuModelFromCpuinfo()
		}
		hostID = strings.TrimSpace(hostname + "|" + cpuModel)
	}
	if hostID == "" {
		return strings.TrimSpace(fallback)
	}
	sum := sha256.Sum256([]byte("tracera-machine-id-v1:" + hostID))
	return hex.EncodeToString(sum[:24])
}

// readFingerprint reads the saved fingerprint from the data directory.
func readFingerprint(dataDir string) (string, error) {
	path := filepath.Join(dataDir, fingerprintFileName)
	info, err := os.Lstat(path)
	if err != nil {
		return "", err
	}
	// Windows permissions are enforced via directory ACLs rather than POSIX mode
	// bits (os.Lstat reports 0666 on Windows), so only enforce exact 0600 on Unix.
	if !info.Mode().IsRegular() || (runtime.GOOS != "windows" && info.Mode().Perm() != 0o600) {
		return "", errors.New("fingerprint must be a regular file with mode 0600")
	}
	fp, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	s := strings.TrimSpace(string(fp))
	if err := validateFingerprint(s); err != nil {
		return "", err
	}
	return s, nil
}

// SaveFingerprint writes the fingerprint to the data directory.
func SaveFingerprint(dataDir, fingerprint string) error {
	if err := validateFingerprint(fingerprint); err != nil {
		return err
	}
	file, err := os.OpenFile(filepath.Join(dataDir, fingerprintFileName), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	defer file.Close()
	if _, err = file.WriteString(fingerprint); err != nil {
		return err
	}
	return file.Sync()
}

func validateFingerprint(fingerprint string) error {
	if len(fingerprint) != 48 {
		return errors.New("fingerprint must contain 48 lowercase hexadecimal characters")
	}
	decoded, err := hex.DecodeString(fingerprint)
	if err != nil || len(decoded) != 24 || strings.ToLower(fingerprint) != fingerprint {
		return errors.New("fingerprint must contain 48 lowercase hexadecimal characters")
	}
	return nil
}

// DeleteFingerprint removes the saved fingerprint file from the data directory.
// Returns nil if the file does not exist (idempotent).
func DeleteFingerprint(dataDir string) error {
	err := os.Remove(filepath.Join(dataDir, fingerprintFileName))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}
