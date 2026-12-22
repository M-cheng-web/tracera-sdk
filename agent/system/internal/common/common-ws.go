package common

import "github.com/fxamacker/cbor/v2"

type WebSocketAction = uint8

const (
	// Request system data from agent
	GetData WebSocketAction = iota
	// Check the fingerprint of the agent
	CheckFingerprint
	// Request container logs from agent
	GetContainerLogs
	// Request container info from agent
	GetContainerInfo
	// Request SMART data from agent
	GetSmartData
	// Request detailed systemd service info from agent
	GetSystemdInfo
	// Request captured container crash events (OOM / non-zero exit) from agent
	GetCrashEvents
	// Add new actions here...
)

// HubRequest defines the structure for requests sent from hub to agent.
type HubRequest[T any] struct {
	Action WebSocketAction `cbor:"0,keyasint"`
	Data   T               `cbor:"1,keyasint,omitempty,omitzero"`
	Id     *uint32         `cbor:"2,keyasint,omitempty"`
}

// AgentResponse defines the structure for responses sent from agent to hub.
type AgentResponse struct {
	Id    *uint32         `cbor:"0,keyasint,omitempty"`
	Error string          `cbor:"3,keyasint,omitempty,omitzero"`
	Data  cbor.RawMessage `cbor:"7,keyasint,omitempty,omitzero"`
}

type FingerprintRequest struct {
	Signature   []byte `cbor:"0,keyasint"`
	NeedSysInfo bool   `cbor:"1,keyasint"` // Hub requests the current host identity snapshot.
	Nonce       []byte `cbor:"2,keyasint"`
}

type FingerprintResponse struct {
	Fingerprint  string   `cbor:"0,keyasint"`
	Hostname     string   `cbor:"1,keyasint,omitzero"`
	Capabilities []string `cbor:"2,keyasint,omitempty,omitzero"`
}

type DataRequestOptions struct {
	CacheTimeMs    uint16 `cbor:"0,keyasint"`
	IncludeDetails bool   `cbor:"1,keyasint"`
}

type ContainerLogsRequest struct {
	ContainerID  string `cbor:"0,keyasint"`
	SinceUnixSec int64  `cbor:"1,keyasint,omitempty,omitzero"`
	UntilUnixSec int64  `cbor:"2,keyasint,omitempty,omitzero"`
	Keyword      string `cbor:"3,keyasint,omitempty,omitzero"`
	MaxLines     uint16 `cbor:"4,keyasint,omitempty,omitzero"`
}

type ContainerLogsResponse struct {
	Text         string `cbor:"0,keyasint"`
	Truncated    bool   `cbor:"1,keyasint"`
	ScannedBytes uint32 `cbor:"2,keyasint,omitempty,omitzero"`
}

type CrashEventsRequest struct {
	AfterCursor uint64 `cbor:"0,keyasint,omitempty,omitzero"`
	BootID      string `cbor:"1,keyasint,omitempty,omitzero"`
}

type ContainerCrashEvent struct {
	Cursor           uint64 `cbor:"0,keyasint"`
	ContainerID      string `cbor:"1,keyasint"`
	ContainerName    string `cbor:"2,keyasint"`
	Image            string `cbor:"3,keyasint"`
	ExitCode         int64  `cbor:"4,keyasint"`
	OOMKilled        bool   `cbor:"5,keyasint"`
	RestartCount     uint64 `cbor:"6,keyasint"`
	FinishedAtUnixMs int64  `cbor:"7,keyasint"`
	LogTailSanitized string `cbor:"8,keyasint"`
	Truncated        bool   `cbor:"9,keyasint"`
}

type CrashEventsResponse struct {
	Events     []ContainerCrashEvent `cbor:"0,keyasint"`
	NextCursor uint64                `cbor:"1,keyasint"`
	BootID     string                `cbor:"2,keyasint,omitempty,omitzero"`
}

type ContainerInfoRequest struct {
	ContainerID string `cbor:"0,keyasint"`
}

type SystemdInfoRequest struct {
	ServiceName string `cbor:"0,keyasint"`
}
