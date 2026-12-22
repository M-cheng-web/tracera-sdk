package agent

import (
	"bufio"
	"fmt"
	"strings"

	"golang.org/x/crypto/ssh"
)

func ParsePublicKeys(value string) ([]ssh.PublicKey, error) {
	var keys []ssh.PublicKey
	scanner := bufio.NewScanner(strings.NewReader(value))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		key, _, options, rest, err := ssh.ParseAuthorizedKey([]byte(line))
		if err != nil {
			return nil, fmt.Errorf("parse Hub public key: %w", err)
		}
		if key.Type() != ssh.KeyAlgoED25519 || len(options) > 0 || len(strings.TrimSpace(string(rest))) > 0 {
			return nil, fmt.Errorf("Hub key must be a single ssh-ed25519 public key per line without options")
		}
		keys = append(keys, key)
		if len(keys) > 8 {
			return nil, fmt.Errorf("at most eight Hub public keys are allowed")
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	if len(keys) == 0 {
		return nil, fmt.Errorf("no Hub public key provided")
	}
	return keys, nil
}
