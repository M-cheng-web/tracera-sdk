//go:build testing

package agent

import (
	"crypto/ed25519"
	"crypto/rand"
	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/common"
	"github.com/fxamacker/cbor/v2"
	"github.com/lxzan/gws"
	"net"
	"testing"

	traceraagent "github.com/M-cheng-web/tracera-sdk/agent/system"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/ssh"
)

func TestCloseEventReadsCloseCodesNotErrorText(t *testing.T) {
	for _, port := range []int{41008, 51013} {
		networkError := &net.OpError{Op: "read", Net: "tcp", Source: &net.TCPAddr{IP: net.IPv4(10, 0, 0, 8), Port: port}, Err: net.ErrClosed}
		require.Equal(t, WebSocketDisconnect, closeEvent(networkError))
	}
	require.Equal(t, WebSocketDisconnect, closeEvent(nil))
	require.Equal(t, WebSocketDisconnect, closeEvent(&gws.CloseError{Code: 1011, Reason: []byte("1008")}))
	require.Equal(t, WebSocketAccessRejected, closeEvent(&gws.CloseError{Code: 1008}))
	require.Equal(t, WebSocketAccessPaused, closeEvent(&gws.CloseError{Code: 1013}))
	require.Equal(t, WebSocketAccessPaused, closeEvent(&gws.CloseError{Code: 1008, Reason: []byte("ACCESS_PAUSED")}))
}

func TestWebSocketClientRequiresConnectionProfile(t *testing.T) {
	instance := createTestAgent(t)
	_, err := newWebSocketClient(instance)
	require.ErrorIs(t, err, errNoConnectionProfile)
}

func TestWebSocketClientBuildsTraceraEndpointAndHeaders(t *testing.T) {
	instance := createTestAgent(t)
	instance.connectionProfile = &ConnectionProfile{
		SystemID:  "00000000-0000-4000-8000-000000000001",
		HubURL:    "https://hub.example",
		AccessKey: "hk_abcdefghijklmnopqrstuvwxyzABCDEFGH123456789",
	}
	client, err := newWebSocketClient(instance)
	require.NoError(t, err)
	options := client.getOptions()
	assert.Equal(t, "wss://hub.example/api/server-agent/connect", options.Addr)
	assert.Equal(t, "Bearer hk_abcdefghijklmnopqrstuvwxyzABCDEFGH123456789", options.RequestHeader.Get("Authorization"))
	assert.Equal(t, instance.connectionProfile.SystemID, options.RequestHeader.Get("X-Tracera-System-Id"))
	assert.Equal(t, traceraagent.ProtocolVersion, options.RequestHeader.Get("X-Tracera-Agent-Version"))
	assert.Equal(t, "tracera-agent/"+traceraagent.Version, options.RequestHeader.Get("User-Agent"))
	assert.Empty(t, options.RequestHeader.Get("X-Tracera-Allow-Insecure-Http"))
}

func TestWebSocketClientSendsAllowInsecureHttpHeaderForPrivateHttp(t *testing.T) {
	instance := createTestAgent(t)
	instance.connectionProfile = &ConnectionProfile{
		SystemID:          "00000000-0000-4000-8000-000000000001",
		HubURL:            "http://10.0.0.15:7100",
		AccessKey:         "hk_abcdefghijklmnopqrstuvwxyzABCDEFGH123456789",
		AllowInsecureHttp: true,
	}
	client, err := newWebSocketClient(instance)
	require.NoError(t, err)
	options := client.getOptions()
	assert.Equal(t, "ws://10.0.0.15:7100/api/server-agent/connect", options.Addr)
	assert.Equal(t, "true", options.RequestHeader.Get("X-Tracera-Allow-Insecure-Http"))
}

func TestHubFrameRejectsMissingAndDuplicateFieldsButToleratesUnknownOptionalFields(t *testing.T) {
	// Missing action, missing request id, duplicate key 0 must still fail.
	for _, frame := range [][]byte{{0xa0}, {0xa1, 0x00, 0x00}, {0xa3, 0x00, 0x00, 0x00, 0x01, 0x02, 0x01}} {
		var request common.HubRequest[cbor.RawMessage]
		require.Error(t, decodeHubFrame(frame, &request))
	}
	// Unknown optional field key 3 from a newer 1.x server must be ignored.
	tolerantFrame := []byte{0xa3, 0x00, 0x00, 0x02, 0x01, 0x03, 0x01}
	var request common.HubRequest[cbor.RawMessage]
	require.NoError(t, decodeHubFrame(tolerantFrame, &request))
	require.Equal(t, common.GetData, request.Action)
	require.NotNil(t, request.Id)
	require.Equal(t, uint32(1), *request.Id)
}

func TestHubChallengeUsesConfiguredPublicKey(t *testing.T) {
	publicKey, privateKey, err := ed25519.GenerateKey(nil)
	require.NoError(t, err)
	sshPublicKey, err := ssh.NewPublicKey(publicKey)
	require.NoError(t, err)
	parsedPrivateKey, err := ssh.NewSignerFromKey(privateKey)
	require.NoError(t, err)
	nonce := make([]byte, challengeNonceBytes)
	_, err = rand.Read(nonce)
	require.NoError(t, err)

	client := &WebSocketClient{
		accessKey:       "hk_access-key-value",
		systemID:        "00000000-0000-4000-8000-000000000001",
		connectionNonce: make([]byte, challengeNonceBytes),
		agent:           &Agent{keys: []ssh.PublicKey{sshPublicKey}},
	}
	_, err = rand.Read(client.connectionNonce)
	require.NoError(t, err)
	signature, err := parsedPrivateKey.Sign(nil, client.challengeMessage(client.connectionNonce, nonce))
	require.NoError(t, err)
	require.NoError(t, client.verifyChallenge(signature.Blob, nonce))
	require.ErrorContains(t, client.verifyChallenge(signature.Blob, nonce), "replayed")

	otherNonce := append([]byte(nil), nonce...)
	otherNonce[0] ^= 0xff
	require.Error(t, client.verifyChallenge(signature.Blob, otherNonce))
	require.Error(t, client.verifyChallenge(signature.Blob, nonce[:16]))
}
