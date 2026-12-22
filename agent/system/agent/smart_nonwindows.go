//go:build !windows

package agent

import "errors"

func findBundledSmartctl() (string, error) {
	return "", errors.ErrUnsupported
}
