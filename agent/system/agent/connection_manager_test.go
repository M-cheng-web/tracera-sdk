//go:build testing

package agent

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func createTestAgent(t *testing.T) *Agent {
	instance, err := NewAgent(t.TempDir())
	require.NoError(t, err)
	return instance
}

func TestConnectionManagerUsesOnlyWebSocketStates(t *testing.T) {
	instance := createTestAgent(t)
	manager := instance.connectionManager
	manager.wsClient = &WebSocketClient{hubURL: &url.URL{Host: "hub.example"}}

	assert.Equal(t, Disconnected, manager.State)
	manager.handleEvent(WebSocketConnect)
	assert.Equal(t, WebSocketConnected, manager.State)
	manager.handleEvent(WebSocketDisconnect)
	assert.Equal(t, Disconnected, manager.State)
}

func TestConnectionManagerRejectsMissingOutboundConfiguration(t *testing.T) {
	instance := createTestAgent(t)
	require.ErrorIs(t, instance.connectionManager.Start(), errNoConnectionProfile)
}

func TestConnectionManagerStopsRetryingAfterPermanentHandshakeRejection(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusUnauthorized)
	}))
	t.Cleanup(server.Close)

	instance := createTestAgent(t)
	instance.connectionProfile = &ConnectionProfile{
		SystemID:  "00000000-0000-4000-8000-000000000001",
		HubURL:    server.URL,
		AccessKey: "hk_" + strings.Repeat("a", 43),
	}
	client, err := newWebSocketClient(instance)
	require.NoError(t, err)

	manager := instance.connectionManager
	manager.wsClient = client
	manager.eventChan = make(chan ConnectionEvent, connectionEventBuffer)
	manager.connect()

	require.True(t, manager.accessRejected)
	manager.scheduleRetry()
	require.Nil(t, manager.retryTimer)
}

func TestConnectionManagerRetriesWhenEndpointIsTemporarilyMissing(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(server.Close)

	instance := createTestAgent(t)
	instance.connectionProfile = &ConnectionProfile{
		SystemID:  "00000000-0000-4000-8000-000000000001",
		HubURL:    server.URL,
		AccessKey: "hk_" + strings.Repeat("a", 43),
	}
	client, err := newWebSocketClient(instance)
	require.NoError(t, err)

	manager := instance.connectionManager
	manager.wsClient = client
	manager.eventChan = make(chan ConnectionEvent, connectionEventBuffer)
	manager.retrySample = func() float64 { return 0.5 }
	manager.connect()

	require.False(t, manager.accessRejected)
	require.NotNil(t, manager.retryTimer)
}

func TestRetryDelayUsesBoundedExponentialBackoffWithJitter(t *testing.T) {
	require.Equal(t, 1600*time.Millisecond, retryDelay(0, 0))
	require.Equal(t, 2*time.Second, retryDelay(0, 0.5))
	require.Equal(t, 2400*time.Millisecond, retryDelay(0, 1))
	require.Equal(t, 64*time.Second, retryDelay(5, 0.5))
	require.Equal(t, 120*time.Second, retryDelay(20, 1))
}

func TestPreAuthenticationDisconnectSchedulesRetryAndVerifiedConnectResetsBackoff(t *testing.T) {
	manager := createTestAgent(t).connectionManager
	manager.wsClient = &WebSocketClient{hubURL: &url.URL{Host: "hub.example"}}
	manager.retrySample = func() float64 { return 0.5 }
	manager.retryAttempt = 4
	manager.handleEvent(WebSocketDisconnect)
	require.NotNil(t, manager.retryTimer)
	require.Equal(t, uint(5), manager.retryAttempt)
	manager.handleEvent(WebSocketConnect)
	require.Nil(t, manager.retryTimer)
	require.Zero(t, manager.retryAttempt)
}

func TestConnectionEventQueuePreservesImmediateConnectThenDisconnect(t *testing.T) {
	manager := createTestAgent(t).connectionManager
	manager.wsClient = &WebSocketClient{hubURL: &url.URL{Host: "hub.example"}}
	manager.retrySample = func() float64 { return 0.5 }
	manager.eventChan = make(chan ConnectionEvent, connectionEventBuffer)

	manager.eventChan <- WebSocketConnect
	select {
	case manager.eventChan <- WebSocketDisconnect:
	default:
		t.Fatal("immediate disconnect event was dropped")
	}

	manager.handleEvent(<-manager.eventChan)
	manager.handleEvent(<-manager.eventChan)
	require.Equal(t, Disconnected, manager.State)
	require.NotNil(t, manager.retryTimer)
}

func TestConnectionManagerTreatsRecoverableAccessPauseAsLowFrequencyRetry(t *testing.T) {
	var seenMachineID string
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, req *http.Request) {
		seenMachineID = req.Header.Get(agentMachineIDHeader)
		writer.Header().Set("Retry-After", "3600")
		writer.Header().Set("X-Tracera-Access-Paused", "true")
		writer.WriteHeader(http.StatusServiceUnavailable)
	}))
	t.Cleanup(server.Close)

	instance := createTestAgent(t)
	instance.connectionProfile = &ConnectionProfile{
		SystemID:  "00000000-0000-4000-8000-000000000001",
		HubURL:    server.URL,
		AccessKey: "hk_" + strings.Repeat("a", 43),
	}
	client, err := newWebSocketClient(instance)
	require.NoError(t, err)

	manager := instance.connectionManager
	manager.wsClient = client
	manager.eventChan = make(chan ConnectionEvent, connectionEventBuffer)
	manager.connect()

	require.NotEmpty(t, seenMachineID)
	require.False(t, manager.accessRejected, "recoverable pause must NOT permanently kill agent retries")
	require.NotNil(t, manager.retryTimer)
	manager.stopRetry()

	// WebSocket 1013 ACCESS_PAUSED event also stays recoverable
	manager.handleEvent(WebSocketAccessPaused)
	require.False(t, manager.accessRejected)
	require.NotNil(t, manager.retryTimer)
	manager.stopRetry()
}
