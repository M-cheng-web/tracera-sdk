//go:build testing

package agent

import (
	"crypto/ed25519"
	"crypto/rand"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/M-cheng-web/tracera-sdk/agent/system/agent/health"
	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/common"
	"github.com/fxamacker/cbor/v2"
	"github.com/lxzan/gws"
	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/ssh"
)

type reconnectHub struct {
	gws.BuiltinEventHandler
	responses chan []byte
}

func (h *reconnectHub) OnMessage(conn *gws.Conn, msg *gws.Message) {
	defer msg.Close()
	h.responses <- append([]byte(nil), msg.Data.Bytes()...)
}

func TestReconnectRequiresFreshHubChallenge(t *testing.T) {
	public, private, err := ed25519.GenerateKey(nil)
	require.NoError(t, err)
	key, err := ssh.NewPublicKey(public)
	require.NoError(t, err)
	signer, err := ssh.NewSignerFromKey(private)
	require.NoError(t, err)
	accessKey := `hk_` + strings.Repeat("a", 43)
	handler := &reconnectHub{responses: make(chan []byte, 8)}
	connections := make(chan *gws.Conn, 2)
	upgrader := gws.NewUpgrader(handler, nil)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r)
		if err != nil {
			return
		}
		connections <- conn
		conn.ReadLoop()
	}))
	defer server.Close()
	instance := createTestAgent(t)
	instance.connectionProfile = &ConnectionProfile{
		SystemID:  "00000000-0000-4000-8000-000000000001",
		HubURL:    server.URL,
		AccessKey: accessKey,
	}
	instance.smartManager = nil
	instance.keys = []ssh.PublicKey{key}
	instance.connectionManager.eventChan = make(chan ConnectionEvent, 8)
	health.Configure(instance.dataDir)
	defer health.CleanUp()
	client, err := newWebSocketClient(instance)
	require.NoError(t, err)
	defer client.Close()
	require.NoError(t, client.Connect())
	conn := <-connections
	id := uint32(1)
	nonce := make([]byte, challengeNonceBytes)
	_, err = rand.Read(nonce)
	require.NoError(t, err)
	client.challengeMu.Lock()
	connectionNonce := append([]byte(nil), client.connectionNonce...)
	client.challengeMu.Unlock()
	signature, err := signer.Sign(nil, client.challengeMessage(connectionNonce, nonce))
	require.NoError(t, err)
	data, err := cbor.Marshal(common.FingerprintRequest{Signature: signature.Blob, Nonce: nonce})
	require.NoError(t, err)
	frame, err := cbor.Marshal(common.HubRequest[cbor.RawMessage]{Action: common.CheckFingerprint, Data: data, Id: &id})
	require.NoError(t, err)
	require.NoError(t, conn.WriteMessage(gws.OpcodeBinary, frame))
	select {
	case <-handler.responses:
	case <-time.After(5 * time.Second):
		t.Fatal("challenge response timed out")
	}
	require.True(t, client.hubVerified.Load())
	require.Eventually(t, func() bool { return health.Check() == nil }, time.Second, time.Millisecond)
	// A legitimate unavailable detail action must not interrupt ordinary polling.
	unsupportedID := uint32(2)
	emptyRequest, err := cbor.Marshal(map[uint64]any{})
	require.NoError(t, err)
	unsupportedFrame, err := cbor.Marshal(common.HubRequest[cbor.RawMessage]{Action: common.GetSmartData, Data: emptyRequest, Id: &unsupportedID})
	require.NoError(t, err)
	require.NoError(t, conn.WriteMessage(gws.OpcodeBinary, unsupportedFrame))
	select {
	case response := <-handler.responses:
		var decoded common.AgentResponse
		require.NoError(t, cbor.Unmarshal(response, &decoded))
		require.Equal(t, "UNSUPPORTED", decoded.Error)
	case <-time.After(5 * time.Second):
		t.Fatal("unsupported response timed out")
	}
	// Unknown actions from a newer 1.x server must return structured "unsupported_action"
	// WITHOUT closing the WebSocket connection with 1008.
	unknownActionID := uint32(3)
	unknownActionFrame, err := cbor.Marshal(common.HubRequest[cbor.RawMessage]{Action: common.WebSocketAction(250), Data: emptyRequest, Id: &unknownActionID})
	require.NoError(t, err)
	require.NoError(t, conn.WriteMessage(gws.OpcodeBinary, unknownActionFrame))
	select {
	case response := <-handler.responses:
		var decoded common.AgentResponse
		require.NoError(t, cbor.Unmarshal(response, &decoded))
		require.Equal(t, "unsupported_action", decoded.Error)
		require.NotNil(t, decoded.Id)
		require.Equal(t, unknownActionID, *decoded.Id)
	case <-time.After(5 * time.Second):
		t.Fatal("unknown action response timed out")
	}
	require.True(t, client.hubVerified.Load(), "unknown action must not close WS or drop verification")

	require.NoError(t, client.Connect())
	conn = <-connections
	require.False(t, client.hubVerified.Load())
	require.Error(t, health.Check())
	freshNonce := make([]byte, challengeNonceBytes)
	_, err = rand.Read(freshNonce)
	require.NoError(t, err)
	client.challengeMu.Lock()
	freshConnectionNonce := append([]byte(nil), client.connectionNonce...)
	client.challengeMu.Unlock()
	require.NotEqual(t, connectionNonce, freshConnectionNonce)
	freshSignature, err := signer.Sign(nil, client.challengeMessage(freshConnectionNonce, freshNonce))
	require.NoError(t, err)
	data, err = cbor.Marshal(common.FingerprintRequest{Signature: freshSignature.Blob, Nonce: freshNonce})
	require.NoError(t, err)
	frame, err = cbor.Marshal(common.HubRequest[cbor.RawMessage]{Action: common.CheckFingerprint, Data: data, Id: &id})
	require.NoError(t, err)
	require.NoError(t, conn.WriteMessage(gws.OpcodeBinary, frame))
	select {
	case response := <-handler.responses:
		var decoded common.AgentResponse
		require.NoError(t, cbor.Unmarshal(response, &decoded))
		require.Empty(t, decoded.Error)
		require.NotEmpty(t, decoded.Data)
	case <-time.After(5 * time.Second):
		t.Fatal("fresh challenge response timed out")
	}
	require.True(t, client.hubVerified.Load())
	require.Eventually(t, func() bool { return health.Check() == nil }, time.Second, time.Millisecond)
}

func TestReconnectPreservesQueuedPermanentRejection(t *testing.T) {
	instance := createTestAgent(t)
	instance.connectionProfile = &ConnectionProfile{
		SystemID:  "00000000-0000-4000-8000-000000000001",
		HubURL:    "http://127.0.0.1:1",
		AccessKey: "hk_" + strings.Repeat("a", 43),
	}
	instance.connectionManager.eventChan = make(chan ConnectionEvent, connectionEventBuffer)
	instance.connectionManager.eventChan <- WebSocketDisconnect
	instance.connectionManager.eventChan <- WebSocketAccessRejected
	client, err := newWebSocketClient(instance)
	require.NoError(t, err)

	err = client.Connect()
	require.ErrorIs(t, err, ErrAccessRejected)
	require.Empty(t, instance.connectionManager.eventChan)
}
