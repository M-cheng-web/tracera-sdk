package agent

import (
	"context"
	"errors"
	"log/slog"
	"math/rand/v2"
	"os/signal"
	"syscall"
	"time"

	"github.com/M-cheng-web/tracera-sdk/agent/system/agent/health"
	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/entities/system"
)

type ConnectionManager struct {
	agent          *Agent
	State          ConnectionState
	eventChan      chan ConnectionEvent
	wsClient       *WebSocketClient
	retryTimer     *time.Timer
	retryAttempt   uint
	retrySample    func() float64
	isConnecting   bool
	accessRejected bool
	ConnectionType system.ConnectionType
}

type ConnectionState uint8
type ConnectionEvent uint8

const (
	Disconnected ConnectionState = iota
	WebSocketConnected
)

const (
	WebSocketConnect ConnectionEvent = iota
	WebSocketDisconnect
	WebSocketAccessRejected
	WebSocketAccessPaused
)

const (
	wsRetryBaseDelay      = 2 * time.Second
	wsRetryMaxDelay       = 2 * time.Minute
	connectionEventBuffer = 2
)

func newConnectionManager(agent *Agent) *ConnectionManager {
	return &ConnectionManager{agent: agent, State: Disconnected, retrySample: rand.Float64}
}

func retryDelay(attempt uint, sample float64) time.Duration {
	if sample < 0 {
		sample = 0
	} else if sample > 1 {
		sample = 1
	}
	shift := attempt
	if shift > 6 {
		shift = 6
	}
	base := wsRetryBaseDelay * time.Duration(1<<shift)
	if base > wsRetryMaxDelay {
		base = wsRetryMaxDelay
	}
	delay := time.Duration(float64(base) * (0.8 + 0.4*sample))
	if delay > wsRetryMaxDelay {
		return wsRetryMaxDelay
	}
	return delay
}

func (c *ConnectionManager) scheduleRetry() {
	if c.accessRejected {
		return
	}
	delay := retryDelay(c.retryAttempt, c.retrySample())
	if c.retryAttempt < 64 {
		c.retryAttempt++
	}
	if c.retryTimer == nil {
		c.retryTimer = time.NewTimer(delay)
	} else {
		if !c.retryTimer.Stop() {
			select {
			case <-c.retryTimer.C:
			default:
			}
		}
		c.retryTimer.Reset(delay)
	}
}

func (c *ConnectionManager) scheduleRetryAfter(delay time.Duration) {
	if c.accessRejected {
		return
	}
	if delay < minAccessPausedRetryAfter {
		delay = minAccessPausedRetryAfter
	}
	if c.retryTimer == nil {
		c.retryTimer = time.NewTimer(delay)
	} else {
		if !c.retryTimer.Stop() {
			select {
			case <-c.retryTimer.C:
			default:
			}
		}
		c.retryTimer.Reset(delay)
	}
}

func (c *ConnectionManager) stopRetry() {
	if c.retryTimer != nil {
		c.retryTimer.Stop()
		c.retryTimer = nil
	}
}

func (c *ConnectionManager) retryChannel() <-chan time.Time {
	if c.retryTimer == nil {
		return nil
	}
	return c.retryTimer.C
}

func (c *ConnectionManager) Start() error {
	if c.eventChan != nil {
		return errors.New("already started")
	}
	wsClient, err := newWebSocketClient(c.agent)
	if err != nil {
		return err
	}
	c.wsClient = wsClient
	// One connection can report a successful challenge and an immediate close
	// before the manager resumes its select loop. Preserve both ordered events
	// so a dead socket cannot remain published as connected.
	c.eventChan = make(chan ConnectionEvent, connectionEventBuffer)
	health.Configure(c.agent.dataDir)
	if err := health.CleanUp(); err != nil {
		return err
	}

	sigCtx, stopSignals := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stopSignals()
	c.connect()

	for {
		select {
		case event := <-c.eventChan:
			c.handleEvent(event)
		case <-c.retryChannel():
			c.stopRetry()
			c.connect()
		case <-sigCtx.Done():
			slog.Info("Shutting down", "cause", context.Cause(sigCtx))
			c.closeWebSocket()
			if c.agent != nil && c.agent.systemdManager != nil {
				c.agent.systemdManager.Close()
			}
			return health.CleanUp()
		}
	}
}

func (c *ConnectionManager) handleEvent(event ConnectionEvent) {
	switch event {
	case WebSocketConnect:
		c.handleStateChange(WebSocketConnected)
	case WebSocketDisconnect:
		if c.State == WebSocketConnected {
			c.handleStateChange(Disconnected)
		} else {
			c.closeWebSocket()
			c.scheduleRetry()
		}
	case WebSocketAccessPaused:
		c.State = Disconnected
		c.ConnectionType = system.ConnectionTypeNone
		c.closeWebSocket()
		c.scheduleRetryAfter(minAccessPausedRetryAfter)
		slog.Warn("Tracera temporarily paused monitoring for this host (license or quota); retrying at low frequency", "retryIn", minAccessPausedRetryAfter)
	case WebSocketAccessRejected:
		c.accessRejected = true
		c.ConnectionType = system.ConnectionTypeNone
		c.stopRetry()
		c.closeWebSocket()
		slog.Error("Tracera permanently rejected this Agent identity; create a new host in Admin and reinstall the Agent")
	}
}

func (c *ConnectionManager) handleStateChange(state ConnectionState) {
	if c.State == state {
		return
	}
	c.State = state
	switch state {
	case WebSocketConnected:
		c.ConnectionType = system.ConnectionTypeWebSocket
		c.stopRetry()
		c.retryAttempt = 0
		c.isConnecting = false
		slog.Info("WebSocket connected", "host", c.wsClient.hubURL.Host)
	case Disconnected:
		c.ConnectionType = system.ConnectionTypeNone
		c.closeWebSocket()
		c.scheduleRetry()
		slog.Warn("Disconnected from hub")
	}
}

func (c *ConnectionManager) connect() {
	if c.isConnecting {
		return
	}
	c.isConnecting = true
	defer func() { c.isConnecting = false }()
	if err := c.startWebSocketConnection(); err != nil {
		var pausedErr *AccessPausedError
		if errors.As(err, &pausedErr) {
			delay := pausedErr.RetryAfter
			if delay < minAccessPausedRetryAfter {
				delay = minAccessPausedRetryAfter
			}
			slog.Warn("Tracera temporarily paused monitoring for this host (license or quota); retrying at low frequency", "retryIn", delay, "err", err)
			c.scheduleRetryAfter(delay)
			return
		}
		if errors.Is(err, ErrAccessRejected) {
			c.accessRejected = true
			c.stopRetry()
			slog.Error("Tracera permanently rejected this Agent identity; create a new host in Admin and reinstall the Agent", "err", err)
			return
		}
		slog.Warn("WebSocket connection failed", "err", err)
		c.scheduleRetry()
	}
}

func (c *ConnectionManager) startWebSocketConnection() error {
	if c.State != Disconnected {
		return errors.New("already connected")
	}
	if c.wsClient == nil {
		return errors.New("WebSocket client not initialized")
	}
	if err := c.wsClient.Connect(); err != nil {
		c.closeWebSocket()
		return err
	}
	return nil
}

func (c *ConnectionManager) closeWebSocket() {
	if c.wsClient != nil {
		c.wsClient.Close()
	}
}
