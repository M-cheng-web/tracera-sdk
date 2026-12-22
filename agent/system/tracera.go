// Package traceraagent provides core application constants and version information
// which are used throughout the application.
package traceraagent

const (
	// ProtocolVersion is the current wire protocol version (1.x major compatible).
	ProtocolVersion = "1.0.0"
	// AppName is the name of the application.
	AppName = "tracera"
)

// Version is the customer release version, injected by the package builder.
var Version = "1.0.0"
