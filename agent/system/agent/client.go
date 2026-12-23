package agent

import (
	"bytes"
	"crypto/rand"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"path"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	traceraagent "github.com/M-cheng-web/tracera-sdk/agent/system"
	"github.com/M-cheng-web/tracera-sdk/agent/system/agent/health"
	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/common"

	"github.com/fxamacker/cbor/v2"
	"github.com/lxzan/gws"
	"golang.org/x/crypto/ssh"
)

const (
	// Keep the connection alive long enough for a slow collection cycle to
	// finish before the hub considers the agent disconnected.
	wsDeadline          = 120 * time.Second
	maxHubFrameBytes    = 1 << 20
	challengeNonceBytes      = 32
	challengeDomain          = "tracera-agent-challenge-v2"
	agentNonceHeader        = "X-Tracera-Agent-Nonce"
	agentMachineIDHeader    = "X-Tracera-Machine-Id"
	allowInsecureHttpHeader = "X-Tracera-Allow-Insecure-Http"
)

var errNoConnectionProfile = errors.New("Agent connection profile is not configured")

// WebSocketClient manages the WebSocket connection between the agent and hub.
// It handles authentication, message routing, and connection lifecycle management.
type WebSocketClient struct {
	gws.BuiltinEventHandler
	options            *gws.ClientOption                   // WebSocket client configuration options
	agent              *Agent                              // Reference to the parent agent
	Conn               *gws.Conn                           // Active WebSocket connection
	hubURL             *url.URL                            // Parsed hub URL for connection
	accessKey          string                              // Fixed system access key used for Hub authentication
	systemID           string                              // Internal system identity resolved during bootstrap
	fingerprint        string                              // System fingerprint for identification
	machineID          string                              // Live host-bound machine identity for clone/takeover detection
	hubRequest         *common.HubRequest[cbor.RawMessage] // Reusable request structure for message parsing
	lastConnectAttempt time.Time                           // Timestamp of last connection attempt
	readDone           chan struct{}                       // Old callbacks finish before the next connection
	hubVerified        atomic.Bool                         // Verification is reset for every connection
	challengeMu        sync.Mutex
	connectionNonce    []byte
	lastChallengeNonce []byte
	tlsConfig          *tls.Config // Shared TLS configuration with optional custom CA certificates
	proxyURL           *url.URL    // Explicit-only proxy URL; nil means direct connection
	allowInsecureHttp  bool        // True when private/loopback HTTP/WS was explicitly approved
}

// newWebSocketClient creates a new WebSocket client for the given agent.
// It uses the strict profile already validated by the command entrypoint.
func newWebSocketClient(agent *Agent) (client *WebSocketClient, err error) {
	if agent.connectionProfile == nil {
		return nil, errNoConnectionProfile
	}
	client = &WebSocketClient{}
	client.hubURL, err = url.Parse(agent.connectionProfile.HubURL)
	if err != nil || !allowedAgentOriginWithPolicy(client.hubURL, agent.connectionProfile.AllowInsecureHttp) {
		return nil, errors.New("invalid Agent connection profile Hub URL")
	}
	client.tlsConfig, err = BuildAgentTLSConfig(agent.connectionProfile.CACertFile)
	if err != nil {
		return nil, fmt.Errorf("configure Agent TLS: %w", err)
	}
	client.proxyURL, err = ResolveExplicitProxyURL(agent.connectionProfile.ProxyURL)
	if err != nil {
		return nil, fmt.Errorf("configure Agent proxy: %w", err)
	}
	client.allowInsecureHttp = agent.connectionProfile.AllowInsecureHttp && client.hubURL.Scheme == "http"
	client.accessKey = agent.connectionProfile.AccessKey
	client.systemID = agent.connectionProfile.SystemID

	client.agent = agent
	client.hubRequest = &common.HubRequest[cbor.RawMessage]{}
	client.fingerprint, err = agent.getFingerprint()
	if err != nil {
		return nil, fmt.Errorf("persistent fingerprint: %w", err)
	}
	client.machineID = ResolveMachineID(client.fingerprint)

	return client, nil
}

// getOptions returns the WebSocket client options, creating them if necessary.
// It configures the connection URL, TLS settings, and authentication headers.
func (client *WebSocketClient) getOptions() *gws.ClientOption {
	if client.options != nil {
		return client.options
	}

	// update the hub url to use websocket scheme and api path
	if client.hubURL.Scheme == "https" {
		client.hubURL.Scheme = "wss"
	} else {
		client.hubURL.Scheme = "ws"
	}
	client.hubURL.Path = path.Join(client.hubURL.Path, "api/server-agent/connect")

	headers := http.Header{
		"User-Agent":              []string{getUserAgent()},
		"Authorization":           []string{"Bearer " + client.accessKey},
		"X-Tracera-System-Id":     []string{client.systemID},
		"X-Tracera-Agent-Version": []string{traceraagent.ProtocolVersion},
	}
	if client.machineID != "" {
		headers.Set(agentMachineIDHeader, client.machineID)
	}
	if client.allowInsecureHttp {
		headers.Set(allowInsecureHttpHeader, "true")
	}

	client.options = &gws.ClientOption{
		ReadMaxPayloadSize:  maxHubFrameBytes,
		WriteMaxPayloadSize: maxHubFrameBytes,
		HandshakeTimeout:    10 * time.Second,
		Addr:                client.hubURL.String(),
		TlsConfig:           client.tlsConfig,
		RequestHeader:       headers,
		NewDialer: func() (gws.Dialer, error) {
			direct := &net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}
			if client.proxyURL != nil {
				return newExplicitProxyDialer(client.proxyURL, direct, client.tlsConfig)
			}
			// Explicit-only proxy policy: never implicitly honor HTTP_PROXY/ALL_PROXY.
			return direct, nil
		},
	}
	return client.options
}

// Connect establishes a WebSocket connection to the hub.
// It closes any existing connection before attempting to reconnect.
func (client *WebSocketClient) Connect() (err error) {
	client.lastConnectAttempt = time.Now()

	// make sure previous connection is closed
	client.Close()
	if client.readDone != nil {
		select {
		case <-client.readDone:
		case <-time.After(10 * time.Second):
			return errors.New("previous connection has not closed")
		}
	}
	// The connection manager invokes Connect synchronously; discard ordinary
	// events from the finished connection before accepting a new challenge. A
	// permanent rejection must survive this cleanup so a retry timer racing the
	// close callback cannot turn an invalid identity into an endless reconnect.
	accessRejected := false
	for len(client.agent.connectionManager.eventChan) > 0 {
		if <-client.agent.connectionManager.eventChan == WebSocketAccessRejected {
			accessRejected = true
		}
	}
	if accessRejected {
		return ErrAccessRejected
	}
	client.hubVerified.Store(false)
	connectionNonce := make([]byte, challengeNonceBytes)
	if _, err := rand.Read(connectionNonce); err != nil {
		return fmt.Errorf("generate Agent connection nonce: %w", err)
	}
	client.challengeMu.Lock()
	client.connectionNonce = append(client.connectionNonce[:0], connectionNonce...)
	client.challengeMu.Unlock()
	client.getOptions().RequestHeader.Set(agentNonceHeader, base64.RawURLEncoding.EncodeToString(connectionNonce))

	var response *http.Response
	client.Conn, response, err = gws.NewClient(client, client.getOptions())
	if err != nil {
		if response != nil {
			if isRecoverableAccessPauseResponse(response) {
				return &AccessPausedError{RetryAfter: parsePausedRetryAfter(response.Header.Get("Retry-After"))}
			}
			if response.StatusCode == http.StatusUnauthorized || response.StatusCode == http.StatusForbidden {
				return fmt.Errorf("%w (HTTP %d)", ErrAccessRejected, response.StatusCode)
			}
		}
		return err
	}

	client.readDone = make(chan struct{})
	go func() { defer close(client.readDone); client.Conn.ReadLoop() }()

	return nil
}

// OnOpen handles WebSocket connection establishment.
// It sets a deadline for the connection to prevent hanging.
func (client *WebSocketClient) OnOpen(conn *gws.Conn) {
	conn.SetDeadline(time.Now().Add(wsDeadline))
}

// OnClose handles WebSocket connection closure.
// It logs the closure reason and notifies the connection manager.
func (client *WebSocketClient) OnClose(conn *gws.Conn, err error) {
	if conn != client.Conn {
		return
	}
	client.hubVerified.Store(false)
	if cleanupErr := health.CleanUp(); cleanupErr != nil {
		slog.Warn("clear connection health", "err", cleanupErr)
	}
	if err != nil {
		slog.Warn("Connection closed", "err", strings.TrimPrefix(err.Error(), "gws: "))
	}
	select {
	case client.agent.connectionManager.eventChan <- closeEvent(err):
	default:
	}
}

// closeEvent classifies only real close frames. Network errors carry addresses whose
// port digits must never be read as a close code.
func closeEvent(err error) ConnectionEvent {
	var closed *gws.CloseError
	if !errors.As(err, &closed) {
		return WebSocketDisconnect
	}
	switch {
	case closed.Code == 1013 || strings.Contains(string(closed.Reason), "ACCESS_PAUSED"):
		return WebSocketAccessPaused
	case closed.Code == 1008:
		return WebSocketAccessRejected
	default:
		return WebSocketDisconnect
	}
}

// OnMessage handles incoming WebSocket messages from the hub.
// It decodes CBOR messages and routes them to appropriate handlers.
func (client *WebSocketClient) OnMessage(conn *gws.Conn, message *gws.Message) {
	defer message.Close()
	if conn != client.Conn {
		return
	}
	conn.SetDeadline(time.Now().Add(wsDeadline))

	if message.Opcode != gws.OpcodeBinary {
		_ = conn.WriteClose(1003, []byte("binary CBOR required"))
		return
	}
	payload := message.Data.Bytes()
	if len(payload) == 0 || len(payload) > maxHubFrameBytes {
		_ = conn.WriteClose(1009, []byte("invalid frame size"))
		return
	}

	var HubRequest common.HubRequest[cbor.RawMessage]

	err := decodeHubFrame(payload, &HubRequest)
	if err != nil {
		_ = conn.WriteClose(1007, []byte("invalid CBOR"))
		return
	}

	if err := client.handleHubRequest(&HubRequest, HubRequest.Id); err != nil {
		if HubRequest.Id != nil {
			_ = client.sendMessage(newAgentErrorResponse(err, HubRequest.Id))
		}
		var remoteFailure requestFailure
		if !client.hubVerified.Load() || !errors.As(err, &remoteFailure) {
			_ = conn.WriteClose(1008, []byte("request rejected"))
		}
	} else if client.hubVerified.Load() {
		if err := health.Update(); err != nil {
			_ = conn.WriteClose(1011, []byte("health persistence failed"))
		}
	}
}

// OnPing handles WebSocket ping frames.
// It responds with a pong and updates the connection deadline.
func (client *WebSocketClient) OnPing(conn *gws.Conn, message []byte) {
	if conn != client.Conn {
		return
	}
	conn.SetDeadline(time.Now().Add(wsDeadline))
	conn.WritePong(message)
	if client.hubVerified.Load() {
		if err := health.Update(); err != nil {
			_ = conn.WriteClose(1011, []byte("health persistence failed"))
		}
	}
}

// handleAuthChallenge verifies the authenticity of the hub and returns the system's fingerprint.
func (client *WebSocketClient) handleAuthChallenge(msg *common.HubRequest[cbor.RawMessage], requestID *uint32) (err error) {
	if client.hubVerified.Load() {
		return errors.New("hub challenge already accepted for this connection")
	}
	var authRequest common.FingerprintRequest
	if err := hubDecoder.Unmarshal(msg.Data, &authRequest); err != nil {
		return err
	}

	if err := client.verifyChallenge(authRequest.Signature, authRequest.Nonce); err != nil {
		return err
	}

	client.hubVerified.Store(true)
	select {
	case client.agent.connectionManager.eventChan <- WebSocketConnect:
	default:
	}

	response := &common.FingerprintResponse{
		Fingerprint:  client.fingerprint,
		Capabilities: []string{"container_logs_filter", "container_crash_events"},
	}

	if authRequest.NeedSysInfo {
		response.Hostname = client.agent.systemDetails.Hostname
	}

	return client.sendResponse(response, requestID)
}

func (client *WebSocketClient) challengeMessage(connectionNonce []byte, hubNonce []byte) []byte {
	return []byte(challengeDomain + "\n" + client.systemID + "\n" + client.accessKey + "\n" + base64.RawURLEncoding.EncodeToString(connectionNonce) + "\n" + base64.RawURLEncoding.EncodeToString(hubNonce))
}

// verifyChallenge verifies a domain-separated, connection-specific Hub proof.
func (client *WebSocketClient) verifyChallenge(signature []byte, nonce []byte) (err error) {
	if len(nonce) != challengeNonceBytes {
		return errors.New("invalid Hub challenge nonce")
	}
	client.challengeMu.Lock()
	defer client.challengeMu.Unlock()
	if len(client.connectionNonce) != challengeNonceBytes {
		return errors.New("missing Agent connection nonce")
	}
	if bytes.Equal(client.lastChallengeNonce, nonce) {
		return errors.New("replayed Hub challenge nonce")
	}
	message := client.challengeMessage(client.connectionNonce, nonce)
	for _, pubKey := range client.agent.keys {
		sig := ssh.Signature{
			Format: pubKey.Type(),
			Blob:   signature,
		}
		if err = pubKey.Verify(message, &sig); err == nil {
			client.lastChallengeNonce = append(client.lastChallengeNonce[:0], nonce...)
			return nil
		}
	}
	return errors.New("invalid signature - check KEY value")
}

// Close closes the WebSocket connection gracefully.
// This method is safe to call multiple times.
func (client *WebSocketClient) Close() {
	if client.Conn != nil {
		_ = client.Conn.WriteClose(1000, nil)
	}
}

// handleHubRequest routes the request to the appropriate handler using the handler registry.
func (client *WebSocketClient) handleHubRequest(msg *common.HubRequest[cbor.RawMessage], requestID *uint32) error {
	if requestID == nil {
		return errors.New("request id is required")
	}
	ctx := &HandlerContext{
		Client:       client,
		Agent:        client.agent,
		Request:      msg,
		RequestID:    requestID,
		HubVerified:  client.hubVerified.Load(),
		SendResponse: client.sendResponse,
	}
	return client.agent.handlerRegistry.Handle(ctx)
}

// sendMessage encodes the given data to CBOR and sends it as a binary message over the WebSocket connection to the hub.
func (client *WebSocketClient) sendMessage(data any) error {
	bytes, err := cbor.Marshal(data)
	if err != nil {
		return err
	}
	if len(bytes) > maxHubFrameBytes {
		return errors.New("Agent response exceeds protocol frame limit")
	}
	err = client.Conn.WriteMessage(gws.OpcodeBinary, bytes)
	if err != nil {
		// If writing fails (e.g., broken pipe due to network issues),
		// close the connection to trigger reconnection logic (#1263)
		client.Close()
	}
	return err
}

// hubDecoder enforces structural limits (duplicate keys, nesting depth, array/map
// bounds, definite lengths, no CBOR tags) while ignoring unknown optional fields
// for 1.x bidirectional Tolerant Reader compatibility.
var hubDecoder = func() cbor.DecMode {
	decoder, err := (cbor.DecOptions{DupMapKey: cbor.DupMapKeyEnforcedAPF, MaxNestedLevels: 8, MaxArrayElements: 128, MaxMapPairs: 32, IndefLength: cbor.IndefLengthForbidden, TagsMd: cbor.TagsForbidden}).DecMode()
	if err != nil {
		panic(err)
	}
	return decoder
}()

func decodeHubFrame(payload []byte, request *common.HubRequest[cbor.RawMessage]) error {
	var fields map[uint64]cbor.RawMessage
	if err := hubDecoder.Unmarshal(payload, &fields); err != nil {
		return err
	}
	if _, ok := fields[0]; !ok {
		return errors.New("action is required")
	}
	if _, ok := fields[2]; !ok {
		return errors.New("request id is required")
	}
	if err := hubDecoder.Unmarshal(payload, request); err != nil {
		return err
	}
	if request.Id == nil {
		return errors.New("request id is required")
	}
	return nil
}

// sendResponse sends an ID-correlated generic response.
func (client *WebSocketClient) sendResponse(data any, requestID *uint32) error {
	if requestID == nil {
		return errors.New("request id is required")
	}
	response, err := newAgentResponse(data, requestID)
	if err != nil {
		return err
	}
	return client.sendMessage(response)
}

func getUserAgent() string {
	return "tracera-agent/" + traceraagent.Version
}
