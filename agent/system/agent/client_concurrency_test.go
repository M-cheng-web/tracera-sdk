//go:build testing

package agent

import (
	"crypto/ed25519"
	"crypto/rand"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/M-cheng-web/tracera-sdk/agent/system/agent/health"
	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/common"
	"github.com/fxamacker/cbor/v2"
	"github.com/lxzan/gws"
	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/ssh"
)

type concurrencyTestHub struct {
	gws.BuiltinEventHandler
	responses chan common.AgentResponse
	pongs     chan []byte
}

func (h *concurrencyTestHub) OnMessage(conn *gws.Conn, msg *gws.Message) {
	defer msg.Close()
	var resp common.AgentResponse
	if err := cbor.Unmarshal(msg.Data.Bytes(), &resp); err == nil {
		h.responses <- resp
	}
}

func (h *concurrencyTestHub) OnPong(conn *gws.Conn, payload []byte) {
	h.pongs <- append([]byte(nil), payload...)
}

func startVerifiedLoopbackClient(t *testing.T, instance *Agent) (*WebSocketClient, *gws.Conn, *concurrencyTestHub, func()) {
	t.Helper()
	public, private, err := ed25519.GenerateKey(nil)
	require.NoError(t, err)
	key, err := ssh.NewPublicKey(public)
	require.NoError(t, err)
	signer, err := ssh.NewSignerFromKey(private)
	require.NoError(t, err)

	hub := &concurrencyTestHub{
		responses: make(chan common.AgentResponse, 32),
		pongs:     make(chan []byte, 8),
	}
	connections := make(chan *gws.Conn, 2)
	upgrader := gws.NewUpgrader(hub, nil)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, upgradeErr := upgrader.Upgrade(w, r)
		if upgradeErr != nil {
			return
		}
		connections <- conn
		conn.ReadLoop()
	}))

	instance.connectionProfile = &ConnectionProfile{
		SystemID:  "00000000-0000-4000-8000-000000000001",
		HubURL:    server.URL,
		AccessKey: "hk_" + strings.Repeat("b", 43),
	}
	instance.smartManager = nil
	instance.keys = []ssh.PublicKey{key}
	instance.connectionManager.eventChan = make(chan ConnectionEvent, 8)
	health.Configure(instance.dataDir)

	client, err := newWebSocketClient(instance)
	require.NoError(t, err)
	require.NoError(t, client.Connect())
	serverConn := <-connections

	challengeID := uint32(1)
	nonce := make([]byte, challengeNonceBytes)
	_, err = rand.Read(nonce)
	require.NoError(t, err)
	client.challengeMu.Lock()
	connectionNonce := append([]byte(nil), client.connectionNonce...)
	client.challengeMu.Unlock()
	signature, err := signer.Sign(nil, client.challengeMessage(connectionNonce, nonce))
	require.NoError(t, err)
	payload, err := cbor.Marshal(common.FingerprintRequest{Signature: signature.Blob, Nonce: nonce})
	require.NoError(t, err)
	frame, err := cbor.Marshal(common.HubRequest[cbor.RawMessage]{
		Action: common.CheckFingerprint,
		Data:   payload,
		Id:     &challengeID,
	})
	require.NoError(t, err)
	require.NoError(t, serverConn.WriteMessage(gws.OpcodeBinary, frame))

	select {
	case resp := <-hub.responses:
		require.NotNil(t, resp.Id)
		require.Equal(t, challengeID, *resp.Id)
		require.Empty(t, resp.Error)
	case <-time.After(5 * time.Second):
		t.Fatal("challenge handshake timed out")
	}
	require.True(t, client.hubVerified.Load())

	cleanup := func() {
		client.Close()
		_ = serverConn.WriteClose(1000, nil)
		server.Close()
		_ = health.CleanUp()
	}
	return client, serverConn, hub, cleanup
}

func sendHubFrame(t *testing.T, conn *gws.Conn, action common.WebSocketAction, id uint32, body any) {
	t.Helper()
	raw, err := cbor.Marshal(body)
	require.NoError(t, err)
	frame, err := cbor.Marshal(common.HubRequest[cbor.RawMessage]{
		Action: action,
		Data:   raw,
		Id:     &id,
	})
	require.NoError(t, err)
	require.NoError(t, conn.WriteMessage(gws.OpcodeBinary, frame))
}

func TestSlowQueryDoesNotBlockGetDataOrPing(t *testing.T) {
	instance := createTestAgent(t)
	slowEntered := make(chan struct{}, 1)
	releaseSlow := make(chan struct{})

	instance.handlerRegistry.Register(common.GetContainerLogs, &MockHandler{
		handleFunc: func(hctx *HandlerContext) error {
			slowEntered <- struct{}{}
			select {
			case <-releaseSlow:
				return hctx.SendResponse("slow-ok", hctx.RequestID)
			case <-hctx.Context().Done():
				return errDetailFailed
			}
		},
	})
	instance.handlerRegistry.Register(common.GetData, &MockHandler{
		handleFunc: func(hctx *HandlerContext) error {
			return hctx.SendResponse("fast-metrics", hctx.RequestID)
		},
	})

	_, serverConn, hub, cleanup := startVerifiedLoopbackClient(t, instance)
	defer cleanup()

	sendHubFrame(t, serverConn, common.GetContainerLogs, 10, common.ContainerLogsRequest{ContainerID: "abcdef012345"})
	select {
	case <-slowEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("slow handler did not start")
	}

	// While GetContainerLogs is blocked, GetData and Ping must still complete immediately.
	sendHubFrame(t, serverConn, common.GetData, 11, common.DataRequestOptions{CacheTimeMs: 1000})
	require.NoError(t, serverConn.WritePing([]byte("hb")))

	select {
	case resp := <-hub.responses:
		require.NotNil(t, resp.Id)
		require.Equal(t, uint32(11), *resp.Id)
		require.Empty(t, resp.Error)
	case <-time.After(2 * time.Second):
		t.Fatal("GetData was head-of-line blocked by slow GetContainerLogs")
	}

	select {
	case pong := <-hub.pongs:
		require.Equal(t, []byte("hb"), pong)
	case <-time.After(2 * time.Second):
		t.Fatal("Ping/Pong was head-of-line blocked by slow GetContainerLogs")
	}

	close(releaseSlow)
	select {
	case resp := <-hub.responses:
		require.NotNil(t, resp.Id)
		require.Equal(t, uint32(10), *resp.Id)
		require.Empty(t, resp.Error)
	case <-time.After(2 * time.Second):
		t.Fatal("slow handler did not return after release")
	}
}

func TestSlowQueryBoundedConcurrencyFastFailsAndCancelsOnClose(t *testing.T) {
	instance := createTestAgent(t)
	started := make(chan uint32, maxConcurrentSlowHandlers+2)
	canceled := make(chan uint32, maxConcurrentSlowHandlers+2)
	var wg sync.WaitGroup

	blockingHandler := &MockHandler{
		handleFunc: func(hctx *HandlerContext) error {
			id := *hctx.RequestID
			started <- id
			<-hctx.Context().Done()
			canceled <- id
			wg.Done()
			return errDetailFailed
		},
	}
	instance.handlerRegistry.Register(common.GetContainerLogs, blockingHandler)
	instance.handlerRegistry.Register(common.GetContainerInfo, blockingHandler)
	instance.handlerRegistry.Register(common.GetData, &MockHandler{
		handleFunc: func(hctx *HandlerContext) error {
			return hctx.SendResponse("still-healthy", hctx.RequestID)
		},
	})

	client, serverConn, hub, cleanup := startVerifiedLoopbackClient(t, instance)
	defer cleanup()

	// Fill all 4 slow concurrency slots.
	for i := uint32(0); i < maxConcurrentSlowHandlers; i++ {
		wg.Add(1)
		sendHubFrame(t, serverConn, common.GetContainerLogs, 20+i, common.ContainerLogsRequest{ContainerID: "abcdef012345"})
	}
	for i := 0; i < maxConcurrentSlowHandlers; i++ {
		select {
		case <-started:
		case <-time.After(2 * time.Second):
			t.Fatalf("expected %d concurrent slow handlers to start, got %d", maxConcurrentSlowHandlers, i)
		}
	}

	// 5th concurrent slow request must fast-fail with DETAIL_FAILED without closing the connection.
	sendHubFrame(t, serverConn, common.GetContainerInfo, 99, common.ContainerInfoRequest{ContainerID: "abcdef012345"})
	select {
	case resp := <-hub.responses:
		require.NotNil(t, resp.Id)
		require.Equal(t, uint32(99), *resp.Id)
		require.Equal(t, string(errDetailFailed), resp.Error)
	case <-time.After(2 * time.Second):
		t.Fatal("5th concurrent slow request did not fast-fail")
	}

	// Connection remains healthy and serves GetData.
	sendHubFrame(t, serverConn, common.GetData, 100, common.DataRequestOptions{CacheTimeMs: 1000})
	select {
	case resp := <-hub.responses:
		require.NotNil(t, resp.Id)
		require.Equal(t, uint32(100), *resp.Id)
		require.Empty(t, resp.Error)
	case <-time.After(2 * time.Second):
		t.Fatal("connection became unusable after slow-pool saturation")
	}

	// Closing the connection cancels all 4 in-flight slow handlers promptly and clears health without resurrection.
	client.Close()
	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("in-flight slow handlers were not canceled on connection close")
	}
	require.Len(t, canceled, maxConcurrentSlowHandlers)
	select {
	case <-client.readDone:
	case <-time.After(3 * time.Second):
		t.Fatal("ReadLoop did not exit after client.Close()")
	}
	require.Error(t, health.Check(), "health file must stay removed after connection closes during slow queries")
}

func TestSystemdServiceUnitIncludesResourceGuardrails(t *testing.T) {
	unitPath := filepath.Join("..", "build", "tracera-agent.service")
	content, err := os.ReadFile(unitPath)
	require.NoError(t, err)
	text := string(content)
	for _, directive := range []string{
		"NoNewPrivileges=true",
		"MemoryAccounting=true",
		"MemoryHigh=192M",
		"MemoryMax=256M",
		"CPUAccounting=true",
		"CPUQuota=50%",
		"TasksMax=64",
	} {
		require.Contains(t, text, directive)
	}
}
