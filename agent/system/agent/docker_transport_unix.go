//go:build !windows

package agent

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

func getDockerHost() string {
	if host := strings.TrimSpace(os.Getenv("DOCKER_HOST")); host != "" {
		return host
	}
	sockets := []string{
		"/var/run/docker.sock",
		fmt.Sprintf("/run/user/%d/podman/podman.sock", os.Getuid()),
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		sockets = append([]string{filepath.Join(home, ".docker/run/docker.sock")}, sockets...)
	}
	for _, socket := range sockets {
		if _, err := os.Stat(socket); err == nil {
			return "unix://" + socket
		}
	}
	return "unix://" + sockets[0]
}

func configureDockerTransport(transport *http.Transport, endpoint *url.URL) error {
	switch endpoint.Scheme {
	case "unix":
		if endpoint.Path == "" {
			return fmt.Errorf("Docker unix endpoint path is required")
		}
		transport.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", endpoint.Path)
		}
	case "tcp", "http":
		if endpoint.Host == "" {
			return fmt.Errorf("Docker TCP endpoint host is required")
		}
		transport.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "tcp", endpoint.Host)
		}
	case "https":
		if endpoint.Host == "" {
			return fmt.Errorf("Docker HTTPS endpoint host is required")
		}
		tlsConfig, err := buildDockerTLSConfig(endpoint.Hostname())
		if err != nil {
			return err
		}
		transport.TLSClientConfig = tlsConfig
		transport.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "tcp", endpoint.Host)
		}
	default:
		return fmt.Errorf("unsupported Docker endpoint scheme %q", endpoint.Scheme)
	}
	return nil
}
