package agent

import (
	"fmt"

	"github.com/fxamacker/cbor/v2"
	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/common"
)

func newAgentResponse(data any, requestID *uint32) (common.AgentResponse, error) {
	payload, err := cbor.Marshal(data)
	if err != nil {
		return common.AgentResponse{}, fmt.Errorf("encode response payload: %w", err)
	}
	return common.AgentResponse{Id: requestID, Data: payload}, nil
}

func newAgentErrorResponse(err error, requestID *uint32) common.AgentResponse {
	return common.AgentResponse{Id: requestID, Error: err.Error()}
}
