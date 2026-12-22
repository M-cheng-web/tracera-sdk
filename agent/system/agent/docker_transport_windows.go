//go:build windows

package agent

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"

	"github.com/Microsoft/go-winio"
)

func getDockerHost() string {
	return "npipe:////./pipe/docker_engine"
}

func configureDockerTransport(transport *http.Transport, endpoint *url.URL) error {
	switch endpoint.Scheme {
	case "npipe":
		pipe := strings.ReplaceAll(endpoint.Path, "/", `\`)
		if !strings.HasPrefix(pipe, `\\.\pipe\`) || strings.TrimPrefix(pipe, `\\.\pipe\`) == "" {
			return fmt.Errorf("Docker named pipe must be under \\\\.\\pipe")
		}
		transport.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			return winio.DialPipeContext(ctx, pipe)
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
