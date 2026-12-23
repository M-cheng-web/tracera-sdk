//go:build testing

package agent

import (
	"strings"
	"testing"

	"github.com/fxamacker/cbor/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/common"
	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/entities/smart"
)

// MockHandler for testing
type MockHandler struct {
	requiresVerification bool
	description          string
	handleFunc           func(ctx *HandlerContext) error
}

func TestNewAgentResponseSmartData(t *testing.T) {
	response, err := newAgentResponse(smart.SmartDataResponse{
		Data: map[string]smart.SmartData{
			"AAA": {SerialNumber: "AAA"},
		},
		Complete: true,
	}, new(uint32))
	assert.NoError(t, err)

	var decoded smart.SmartDataResponse
	assert.NoError(t, cbor.Unmarshal(response.Data, &decoded))
	assert.Equal(t, "AAA", decoded.Data["AAA"].SerialNumber)
	assert.True(t, decoded.Complete)
}

func (m *MockHandler) Handle(ctx *HandlerContext) error {
	if m.handleFunc != nil {
		return m.handleFunc(ctx)
	}
	return nil
}

func (m *MockHandler) RequiresVerification() bool {
	return m.requiresVerification
}

// TestHandlerRegistry tests the handler registry functionality
func TestHandlerRegistry(t *testing.T) {
	t.Run("default registration", func(t *testing.T) {
		registry := NewHandlerRegistry()

		// Check default handlers are registered
		getDataHandler, exists := registry.GetHandler(common.GetData)
		assert.True(t, exists)
		assert.IsType(t, &GetDataHandler{}, getDataHandler)

		fingerprintHandler, exists := registry.GetHandler(common.CheckFingerprint)
		assert.True(t, exists)
		assert.IsType(t, &CheckFingerprintHandler{}, fingerprintHandler)
	})

	t.Run("custom handler registration", func(t *testing.T) {
		registry := NewHandlerRegistry()
		mockHandler := &MockHandler{
			requiresVerification: true,
			description:          "Test handler",
		}

		// Register a custom handler for a mock action
		const mockAction common.WebSocketAction = 99
		registry.Register(mockAction, mockHandler)

		// Verify registration
		handler, exists := registry.GetHandler(mockAction)
		assert.True(t, exists)
		assert.Equal(t, mockHandler, handler)
	})

	t.Run("unknown action", func(t *testing.T) {
		registry := NewHandlerRegistry()
		ctx := &HandlerContext{
			Request: &common.HubRequest[cbor.RawMessage]{
				Action: common.WebSocketAction(255), // Unknown action
			},
			HubVerified: true,
		}

		err := registry.Handle(ctx)
		assert.ErrorIs(t, err, errActionUnsupported)
		assert.Equal(t, "unsupported_action", err.Error())
	})

	t.Run("verification required", func(t *testing.T) {
		registry := NewHandlerRegistry()
		ctx := &HandlerContext{
			Request: &common.HubRequest[cbor.RawMessage]{
				Action: common.GetData, // Requires verification
			},
			HubVerified: false, // Not verified
		}

		err := registry.Handle(ctx)
		assert.Error(t, err)
		assert.Contains(t, err.Error(), "hub not verified")
	})
}

// TestCheckFingerprintHandler tests the CheckFingerprint handler
func TestCheckFingerprintHandler(t *testing.T) {
	handler := &CheckFingerprintHandler{}

	t.Run("handle with invalid data", func(t *testing.T) {
		client := &WebSocketClient{}
		ctx := &HandlerContext{
			Client:      client,
			HubVerified: false,
			Request: &common.HubRequest[cbor.RawMessage]{
				Action: common.CheckFingerprint,
				Data:   cbor.RawMessage{}, // Empty/invalid data
			},
		}

		// Should fail to decode the fingerprint request
		err := handler.Handle(ctx)
		assert.Error(t, err)
	})
}

// A plain error makes OnMessage close the connection; bad arguments must only fail the request.
func TestInvalidArgumentsFailTheRequestNotTheConnection(t *testing.T) {
	encode := func(value any) cbor.RawMessage {
		data, err := cbor.Marshal(value)
		require.NoError(t, err)
		return data
	}
	registry := NewHandlerRegistry()
	for _, request := range []common.HubRequest[cbor.RawMessage]{
		{Action: common.GetContainerLogs, Data: encode(common.ContainerLogsRequest{ContainerID: "abcdef012345", Keyword: strings.Repeat("错", 43)})},
		{Action: common.GetContainerLogs, Data: encode(common.ContainerLogsRequest{ContainerID: "../etc"})},
		{Action: common.GetContainerLogs, Data: encode(common.ContainerLogsRequest{ContainerID: "abcdef012345", SinceUnixSec: 2, UntilUnixSec: 1})},
		{Action: common.GetContainerInfo, Data: encode(common.ContainerInfoRequest{ContainerID: "../etc"})},
		{Action: common.GetSystemdInfo, Data: encode(common.SystemdInfoRequest{ServiceName: "../etc"})},
		{Action: common.GetData, Data: encode(common.DataRequestOptions{})},
	} {
		err := registry.Handle(&HandlerContext{Agent: &Agent{}, Request: &request, HubVerified: true})
		require.ErrorIs(t, err, errInvalidRequest)
	}
}
