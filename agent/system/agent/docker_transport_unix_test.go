//go:build !windows

package agent

import (
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestDockerManagerAlwaysAttemptsConfiguredEngine(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/version" {
			response.Header().Set("Content-Type", "application/json")
			_, _ = response.Write([]byte(`{"Version":"25.0.0"}`))
			return
		}
		http.NotFound(response, request)
	}))
	t.Cleanup(server.Close)
	t.Setenv("DOCKER_HOST", server.URL)

	manager := newDockerManager(&Agent{})
	require.NotNil(t, manager)
	require.True(t, manager.dockerVersionChecked)
}

func TestDockerHTTPSRemoteEnforcesTLSVerification(t *testing.T) {
	// Self-signed TLS server without trusting its CA must fail verification (never InsecureSkipVerify).
	tlsServer := httptest.NewTLSServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		response.Header().Set("Content-Type", "application/json")
		_, _ = response.Write([]byte(`{"Version":"25.0.0"}`))
	}))
	t.Cleanup(tlsServer.Close)

	endpoint, err := url.Parse(tlsServer.URL)
	require.NoError(t, err)
	transport := &http.Transport{}
	require.NoError(t, configureDockerTransport(transport, endpoint))
	require.NotNil(t, transport.TLSClientConfig)
	require.False(t, transport.TLSClientConfig.InsecureSkipVerify)
	require.Equal(t, uint16(tls.VersionTLS12), transport.TLSClientConfig.MinVersion)
	require.Equal(t, endpoint.Hostname(), transport.TLSClientConfig.ServerName)

	t.Setenv("DOCKER_HOST", tlsServer.URL)
	t.Setenv("DOCKER_CERT_PATH", "")
	manager := newDockerManager(&Agent{})
	require.NotNil(t, manager)
	require.Equal(t, "https", manager.endpointScheme)
	require.False(t, manager.dockerVersionChecked, "untrusted self-signed HTTPS Docker daemon must fail TLS verification")
}
