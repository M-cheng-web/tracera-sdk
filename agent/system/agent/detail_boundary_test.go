//go:build testing

package agent

import (
	"bytes"
	"context"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/fxamacker/cbor/v2"
	"github.com/stretchr/testify/require"
	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/common"
	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/entities/smart"
)

func TestContainerInfoIsAllowlistedNotSecretRedaction(t *testing.T) {
	dm := &dockerManager{client: &http.Client{Transport: &recordingRoundTripper{statusCode: 200, body: `{"Id":"abcdef012345","Name":"api","Config":{"Image":"tracera","Env":["secret"],"Cmd":["password"]},"Mounts":[{"Source":"private"}],"Labels":{"api-key":"secret"},"State":{"Pid":0,"Status":"running"},"NetworkSettings":{"Ports":{"8080/tcp":[{"HostIp":"127.0.0.1","HostPort":"18080"}]},"Networks":{"tracera":{"IPAddress":"172.18.0.4","GlobalIPv6Address":"fd00::4"}}}}`}}}
	data, err := dm.getContainerInfo(context.Background(), "abcdef012345")
	require.NoError(t, err)
	for _, secret := range []string{"secret", "private", "password", "Env", "Mounts", "Labels", "Cmd"} {
		require.NotContains(t, string(data), secret)
	}
	require.Contains(t, string(data), `"pid":0`)
	require.Contains(t, string(data), `"containerPort":"8080/tcp"`)
	require.Contains(t, string(data), `"ipv4Address":"172.18.0.4"`)
}

func TestMalformedDockerLogStreamIsNotSuccessfulEmpty(t *testing.T) {
	for _, data := range [][]byte{{1, 0}, {1, 0, 0, 0, 0, 0, 0, 2, 'a'}, {1, 1, 0, 0, 0, 0, 0, 0}} {
		var result strings.Builder
		require.Error(t, decodeDockerLogStream(bytes.NewReader(data), &result, true))
	}
}

func TestFailedSmartScanIsNeverCachedAsComplete(t *testing.T) {
	path := filepath.Join(t.TempDir(), "smartctl")
	require.NoError(t, os.WriteFile(path, []byte("#!/bin/sh\nexit 1\n"), 0700))
	manager := &SmartManager{smartctlPath: path, SmartDevices: []*DeviceInfo{{Name: "/dev/example"}}}
	require.Error(t, manager.ScanDevices(false))
	require.True(t, manager.lastScanTime.IsZero())
	require.Len(t, manager.devicesSnapshot(), 1)
	devices, valid := manager.parseScan([]byte(`{"devices":[]}`))
	require.True(t, valid)
	require.Empty(t, devices)
}

func TestLogsHandlerUsesBoundedPlainTextAndMissingIsExplicit(t *testing.T) {
	request, err := cbor.Marshal(common.ContainerLogsRequest{ContainerID: "abcdef012345"})
	require.NoError(t, err)
	dm := &dockerManager{client: &http.Client{Transport: &recordingRoundTripper{statusCode: 200, body: "\x1b[2J" + strings.Repeat("界", 30000)}}}
	var encoded []byte
	ctx := &HandlerContext{Agent: &Agent{dockerManager: dm}, Request: &common.HubRequest[cbor.RawMessage]{Action: common.GetContainerLogs, Data: request}, SendResponse: func(value any, _ *uint32) error { encoded, err = cbor.Marshal(value); return err }}
	require.NoError(t, (&GetContainerLogsHandler{}).Handle(ctx))
	var output map[uint64]any
	require.NoError(t, cbor.Unmarshal(encoded, &output))
	require.True(t, output[1].(bool))
	logs := output[0].(string)
	require.LessOrEqual(t, len(logs), 65536)
	require.True(t, utf8.ValidString(logs))
	require.NotContains(t, logs, "\x1b")
	dm.client.Transport = &recordingRoundTripper{statusCode: 404, body: "customer secret"}
	require.ErrorIs(t, (&GetContainerLogsHandler{}).Handle(ctx), errDetailMissing)
}

func TestDetailCBORExplicitCompletenessAndFieldNames(t *testing.T) {
	data, err := cbor.Marshal(smart.SmartDataResponse{Data: map[string]smart.SmartData{}})
	require.NoError(t, err)
	var response map[uint64]any
	require.NoError(t, cbor.Unmarshal(data, &response))
	require.Equal(t, false, response[1])
}
