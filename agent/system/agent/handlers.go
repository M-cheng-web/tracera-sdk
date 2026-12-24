package agent

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/fxamacker/cbor/v2"
	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/common"
	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/entities/smart"
)

type requestFailure string

func (e requestFailure) Error() string { return string(e) }

const (
	errDetailUnsupported requestFailure = "UNSUPPORTED"
	errActionUnsupported requestFailure = "unsupported_action"
	errDetailMissing     requestFailure = "TARGET_NOT_FOUND"
	errDetailFailed      requestFailure = "DETAIL_FAILED"
	// The arguments of one request are wrong; the connection itself stays valid.
	errInvalidRequest requestFailure = "INVALID_REQUEST"
)

func detailFailure(err error) error {
	if errors.Is(err, errDetailMissing) {
		return errDetailMissing
	}
	if errors.Is(err, errors.ErrUnsupported) {
		return errDetailUnsupported
	}
	return errDetailFailed
}

// HandlerContext provides context for request handlers
type HandlerContext struct {
	Ctx         context.Context
	Client      *WebSocketClient
	Agent       *Agent
	Request     *common.HubRequest[cbor.RawMessage]
	RequestID   *uint32
	HubVerified bool
	// SendResponse abstracts how a handler sends outbound WebSocket responses.
	SendResponse func(data any, requestID *uint32) error
}

// Context returns the connection-scoped context, falling back to context.Background().
func (hctx *HandlerContext) Context() context.Context {
	if hctx != nil && hctx.Ctx != nil {
		return hctx.Ctx
	}
	return context.Background()
}

// RequestHandler defines the interface for handling specific websocket request types
type RequestHandler interface {
	// Handle processes the request and returns an error if unsuccessful
	Handle(hctx *HandlerContext) error
}

// Responder sends handler responses back to the hub.
type Responder interface {
	SendResponse(data any, requestID *uint32) error
}

// HandlerRegistry manages the mapping between actions and their handlers
type HandlerRegistry struct {
	handlers map[common.WebSocketAction]RequestHandler
}

// NewHandlerRegistry creates a new handler registry with default handlers
func NewHandlerRegistry() *HandlerRegistry {
	registry := &HandlerRegistry{
		handlers: make(map[common.WebSocketAction]RequestHandler),
	}

	registry.Register(common.GetData, &GetDataHandler{})
	registry.Register(common.CheckFingerprint, &CheckFingerprintHandler{})
	registry.Register(common.GetContainerLogs, &GetContainerLogsHandler{})
	registry.Register(common.GetContainerInfo, &GetContainerInfoHandler{})
	registry.Register(common.GetSmartData, &GetSmartDataHandler{})
	registry.Register(common.GetSystemdInfo, &GetSystemdInfoHandler{})
	registry.Register(common.GetCrashEvents, &GetCrashEventsHandler{})

	return registry
}

// Register registers a handler for a specific action type
func (hr *HandlerRegistry) Register(action common.WebSocketAction, handler RequestHandler) {
	hr.handlers[action] = handler
}

// Handle routes the request to the appropriate handler
func (hr *HandlerRegistry) Handle(hctx *HandlerContext) error {
	// Check verification requirement before routing any non-challenge action
	// so unauthenticated connections cannot probe actions or stay open.
	if hctx.Request.Action != common.CheckFingerprint && !hctx.HubVerified {
		return errors.New("hub not verified")
	}

	handler, exists := hr.handlers[hctx.Request.Action]
	if !exists {
		// Return a structured requestFailure so verified connections send a
		// CBOR error frame ("unsupported_action") instead of closing with 1008.
		return errActionUnsupported
	}

	return handler.Handle(hctx)
}

// GetHandler returns the handler for a specific action
func (hr *HandlerRegistry) GetHandler(action common.WebSocketAction) (RequestHandler, bool) {
	handler, exists := hr.handlers[action]
	return handler, exists
}

////////////////////////////////////////////////////////////////////////////
////////////////////////////////////////////////////////////////////////////

// GetDataHandler handles system data requests
type GetDataHandler struct{}

func (h *GetDataHandler) Handle(hctx *HandlerContext) error {
	var options common.DataRequestOptions
	if err := hubDecoder.Unmarshal(hctx.Request.Data, &options); err != nil {
		return fmt.Errorf("decode data request options: %w", err)
	}
	if options.CacheTimeMs == 0 {
		return errInvalidRequest
	}

	sysStats, err := hctx.Agent.gatherStats(options)
	if err != nil {
		slog.Warn("System collection failed", "err", err)
		return requestFailure("COLLECTION_FAILED")
	}
	return hctx.SendResponse(sysStats, hctx.RequestID)
}

////////////////////////////////////////////////////////////////////////////
////////////////////////////////////////////////////////////////////////////

// CheckFingerprintHandler handles authentication challenges
type CheckFingerprintHandler struct{}

func (h *CheckFingerprintHandler) Handle(hctx *HandlerContext) error {
	return hctx.Client.handleAuthChallenge(hctx.Request, hctx.RequestID)
}

////////////////////////////////////////////////////////////////////////////
////////////////////////////////////////////////////////////////////////////

// GetContainerLogsHandler handles container log requests
type GetContainerLogsHandler struct{}

func (h *GetContainerLogsHandler) Handle(hctx *HandlerContext) error {
	var req common.ContainerLogsRequest
	if err := hubDecoder.Unmarshal(hctx.Request.Data, &req); err != nil {
		return err
	}
	if err := validateContainerID(req.ContainerID); err != nil {
		return errInvalidRequest
	}
	if req.SinceUnixSec < 0 || req.UntilUnixSec < 0 {
		return errInvalidRequest
	}
	if req.SinceUnixSec > 0 && req.UntilUnixSec > 0 && req.UntilUnixSec < req.SinceUnixSec {
		return errInvalidRequest
	}
	if len(strings.TrimSpace(req.Keyword)) > maxLogKeywordBytes {
		return errInvalidRequest
	}
	if hctx.Agent.dockerManager == nil {
		return errDetailUnsupported
	}

	ctx, cancel := context.WithTimeout(hctx.Context(), dockerLogsTimeout)
	defer cancel()
	result, err := hctx.Agent.dockerManager.getLogsWithOptions(ctx, ContainerLogQueryOptions{
		ContainerID:  req.ContainerID,
		SinceUnixSec: req.SinceUnixSec,
		UntilUnixSec: req.UntilUnixSec,
		Keyword:      req.Keyword,
		MaxLines:     int(req.MaxLines),
		MaxBytes:     defaultLogMaxBytes,
	})
	if err != nil {
		return detailFailure(err)
	}
	text := truncateUTF8Bytes(result.Text, defaultLogMaxBytes)
	truncated := result.Truncated || len(text) < len(result.Text)
	return hctx.SendResponse(common.ContainerLogsResponse{
		Text:         text,
		Truncated:    truncated,
		ScannedBytes: result.ScannedBytes,
	}, hctx.RequestID)
}

////////////////////////////////////////////////////////////////////////////
////////////////////////////////////////////////////////////////////////////

// GetCrashEventsHandler returns bounded in-memory container crash events after a cursor.
type GetCrashEventsHandler struct{}

func (h *GetCrashEventsHandler) Handle(hctx *HandlerContext) error {
	var req common.CrashEventsRequest
	if len(hctx.Request.Data) > 0 {
		if err := hubDecoder.Unmarshal(hctx.Request.Data, &req); err != nil {
			return err
		}
	}
	if hctx.Agent.dockerManager == nil {
		return errDetailUnsupported
	}
	response := hctx.Agent.dockerManager.getCrashEvents(req.AfterCursor, req.BootID)
	return hctx.SendResponse(response, hctx.RequestID)
}

////////////////////////////////////////////////////////////////////////////
////////////////////////////////////////////////////////////////////////////

// GetContainerInfoHandler handles container info requests
type GetContainerInfoHandler struct{}

func (h *GetContainerInfoHandler) Handle(hctx *HandlerContext) error {
	var req common.ContainerInfoRequest
	if err := hubDecoder.Unmarshal(hctx.Request.Data, &req); err != nil {
		return err
	}
	if err := validateContainerID(req.ContainerID); err != nil {
		return errInvalidRequest
	}
	if hctx.Agent.dockerManager == nil {
		return errDetailUnsupported
	}

	ctx, cancel := context.WithTimeout(hctx.Context(), 5*time.Second)
	defer cancel()
	info, err := hctx.Agent.dockerManager.getContainerInfo(ctx, req.ContainerID)
	if err != nil {
		return detailFailure(err)
	}

	return hctx.SendResponse(string(info), hctx.RequestID)
}

////////////////////////////////////////////////////////////////////////////
////////////////////////////////////////////////////////////////////////////

// GetSmartDataHandler handles SMART data requests
type GetSmartDataHandler struct{ running sync.Mutex }

func (h *GetSmartDataHandler) Handle(hctx *HandlerContext) error {
	var request map[uint64]cbor.RawMessage
	// Tolerant Reader: accept a valid CBOR map and ignore optional additive fields from newer 1.x servers.
	if err := hubDecoder.Unmarshal(hctx.Request.Data, &request); err != nil || request == nil {
		return errors.New("SMART request must be a CBOR map")
	}
	if hctx.Agent.smartManager == nil {
		return errDetailUnsupported
	}
	if !h.running.TryLock() {
		return errDetailFailed
	}
	type refreshResult struct {
		complete bool
		err      error
	}
	result := make(chan refreshResult, 1)
	go func() {
		defer h.running.Unlock()
		complete, err := hctx.Agent.smartManager.Refresh(false)
		result <- refreshResult{complete, err}
	}()
	timer := time.NewTimer(8 * time.Second)
	defer timer.Stop()
	select {
	case value := <-result:
		if value.err != nil {
			return detailFailure(value.err)
		}
		return hctx.SendResponse(smart.SmartDataResponse{Data: hctx.Agent.smartManager.GetCurrentData(), Complete: value.complete}, hctx.RequestID)
	case <-hctx.Context().Done():
		return errDetailFailed
	case <-timer.C:
		return errDetailFailed
	}
}

////////////////////////////////////////////////////////////////////////////
////////////////////////////////////////////////////////////////////////////

// GetSystemdInfoHandler handles detailed systemd service info requests
type GetSystemdInfoHandler struct{}

func (h *GetSystemdInfoHandler) Handle(hctx *HandlerContext) error {
	var req common.SystemdInfoRequest
	if err := hubDecoder.Unmarshal(hctx.Request.Data, &req); err != nil {
		return err
	}
	if req.ServiceName == "" || len(req.ServiceName) > 128 || strings.ContainsAny(req.ServiceName, "/\\\x00\n\r") {
		return errInvalidRequest
	}
	if hctx.Agent.systemdManager == nil {
		return errDetailUnsupported
	}

	details, err := hctx.Agent.systemdManager.getServiceDetails(hctx.Context(), req.ServiceName)
	if err != nil {
		return detailFailure(err)
	}

	return hctx.SendResponse(details, hctx.RequestID)
}
