//go:build windows

package agent

import (
	"net/http"
	"net/url"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestWindowsDockerTransportUsesDesktopNamedPipe(t *testing.T) {
	require.Equal(t, "npipe:////./pipe/docker_engine", getDockerHost())
	endpoint, err := url.Parse(getDockerHost())
	require.NoError(t, err)
	transport := &http.Transport{}
	require.NoError(t, configureDockerTransport(transport, endpoint))
	require.NotNil(t, transport.DialContext)
}

func TestWindowsDockerTransportRejectsExternalNamedPipeNamespace(t *testing.T) {
	endpoint, err := url.Parse("npipe:////server/pipe/docker_engine")
	require.NoError(t, err)
	require.Error(t, configureDockerTransport(&http.Transport{}, endpoint))
}
