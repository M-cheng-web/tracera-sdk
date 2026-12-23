//go:build testing

package agent

import (
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/common"
	"github.com/fxamacker/cbor/v2"
	"github.com/stretchr/testify/require"
)

func encodeMultiplexedFrame(stream byte, payload string) []byte {
	header := make([]byte, 8)
	header[0] = stream
	binary.BigEndian.PutUint32(header[4:], uint32(len(payload)))
	return append(header, []byte(payload)...)
}

func TestContainerLogsFilterTailBufferRedactionAndLongLineIsolation(t *testing.T) {
	var capturedQuery map[string]string
	rawStream := strings.Join([]string{
		"2026-12-14T10:00:00Z INFO startup ok",
		"2026-12-14T10:00:01Z ERROR x-request-id=req-42 Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret.sig " + strings.Repeat("x", 4000),
		"2026-12-14T10:00:02Z ERROR x-request-id=req-42 postgres://admin:supersecret@db.internal:5432/app api_key=abc123456789",
		"2026-12-14T10:00:03Z WARN unrelated warning",
		"2026-12-14T10:00:04Z ERROR X-Request-Id=REQ-42 checkout failed Cookie: sid=secret-cookie-123",
	}, "\n") + "\n"

	dm := &dockerManager{
		logClient: &http.Client{
			Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				capturedQuery = map[string]string{}
				for k, v := range req.URL.Query() {
					if len(v) > 0 {
						capturedQuery[k] = v[0]
					}
				}
				return &http.Response{
					StatusCode: http.StatusOK,
					Status:     "200 OK",
					Header:     http.Header{"Content-Type": []string{"application/vnd.docker.multiplexed-stream"}},
					Body:       io.NopCloser(strings.NewReader(string(encodeMultiplexedFrame(1, rawStream)))),
					Request:    req,
				}, nil
			}),
		},
	}

	reqBytes, err := cbor.Marshal(common.ContainerLogsRequest{
		ContainerID:  "abcdef012345",
		SinceUnixSec: 1700000000,
		UntilUnixSec: 1700000600,
		Keyword:      "req-42",
		MaxLines:     2,
	})
	require.NoError(t, err)

	var encoded []byte
	ctx := &HandlerContext{
		Agent:   &Agent{dockerManager: dm},
		Request: &common.HubRequest[cbor.RawMessage]{Action: common.GetContainerLogs, Data: reqBytes},
		SendResponse: func(value any, _ *uint32) error {
			encoded, err = cbor.Marshal(value)
			return err
		},
	}
	require.NoError(t, (&GetContainerLogsHandler{}).Handle(ctx))

	require.Equal(t, "1700000000", capturedQuery["since"])
	require.Equal(t, "1700000600", capturedQuery["until"])
	require.NotEmpty(t, capturedQuery["tail"], "filtered search must start from the newest lines")

	var resp common.ContainerLogsResponse
	require.NoError(t, cbor.Unmarshal(encoded, &resp))
	require.True(t, resp.Truncated, "dropping oldest matching line + long line clamp must mark truncated=true")
	require.Greater(t, resp.ScannedBytes, uint32(0))

	lines := strings.Split(resp.Text, "\n")
	require.Len(t, lines, 2, "tail ring buffer must keep the newest 2 matching lines")
	require.Contains(t, lines[0], "postgres://admin:[REDACTED]@db.internal:5432/app")
	require.NotContains(t, resp.Text, "supersecret")
	require.NotContains(t, resp.Text, "abc123456789")
	require.Contains(t, lines[1], "checkout failed")
	require.NotContains(t, resp.Text, "secret-cookie-123")
	require.NotContains(t, resp.Text, "eyJhbGciOiJIUzI1NiJ9")
}

func TestCrashWatcherCapturesOOMAndNonZeroExitSkipsCleanExitAndDedupes(t *testing.T) {
	fullID := "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789"
	cleanID := "1111111111112222222222223333333333334444444444445555555555556666"

	dm := &dockerManager{
		crashQueue: newContainerCrashQueue(),
		logClient: &http.Client{
			Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				switch {
				case strings.HasSuffix(req.URL.Path, "/"+fullID+"/json"):
					return &http.Response{
						StatusCode: http.StatusOK,
						Status:     "200 OK",
						Header:     make(http.Header),
						Body: io.NopCloser(strings.NewReader(fmt.Sprintf(`{
							"Id":"%s",
							"Name":"/order-api",
							"RestartCount":3,
							"Config":{"Image":"order-api:1.2.0"},
							"State":{"Status":"exited","ExitCode":137,"OOMKilled":false,"FinishedAt":"2026-12-14T10:15:30.250Z"}
						}`, fullID))),
					}, nil
				case strings.HasSuffix(req.URL.Path, "/"+fullID+"/logs"):
					return &http.Response{
						StatusCode: http.StatusOK,
						Status:     "200 OK",
						Header:     make(http.Header),
						Body:       io.NopCloser(strings.NewReader("fatal: out of memory Authorization: Bearer topsecret12345\n")),
					}, nil
				case strings.HasSuffix(req.URL.Path, "/"+cleanID+"/json"):
					return &http.Response{
						StatusCode: http.StatusOK,
						Status:     "200 OK",
						Header:     make(http.Header),
						Body: io.NopCloser(strings.NewReader(fmt.Sprintf(`{
							"Id":"%s",
							"Name":"/cron-job",
							"RestartCount":0,
							"Config":{"Image":"cron:1.0.0"},
							"State":{"Status":"exited","ExitCode":0,"OOMKilled":false,"FinishedAt":"2026-12-14T10:16:00Z"}
						}`, cleanID))),
					}, nil
				default:
					return &http.Response{StatusCode: http.StatusNotFound, Body: io.NopCloser(strings.NewReader(""))}, nil
				}
			}),
		},
	}

	// Simulate OOM followed by die for the same container (plus duplicate die) and a clean exit.
	oomEv := dockerEventMessage{Type: "container", Action: "oom", Time: 1797243330}
	oomEv.Actor.ID = fullID
	dieEv := dockerEventMessage{Type: "container", Action: "die", Time: 1797243330}
	dieEv.Actor.ID = fullID
	cleanEv := dockerEventMessage{Type: "container", Action: "die", Time: 1797243360}
	cleanEv.Actor.ID = cleanID

	dm.handleDockerCrashEvent(context.Background(), oomEv)
	dm.handleDockerCrashEvent(context.Background(), dieEv)
	dm.handleDockerCrashEvent(context.Background(), dieEv) // duplicate must be deduped
	dm.handleDockerCrashEvent(context.Background(), cleanEv)

	var encoded []byte
	reqBytes, err := cbor.Marshal(common.CrashEventsRequest{AfterCursor: 0})
	require.NoError(t, err)
	ctx := &HandlerContext{
		Agent:   &Agent{dockerManager: dm},
		Request: &common.HubRequest[cbor.RawMessage]{Action: common.GetCrashEvents, Data: reqBytes},
		SendResponse: func(value any, _ *uint32) error {
			encoded, err = cbor.Marshal(value)
			return err
		},
	}
	require.NoError(t, (&GetCrashEventsHandler{}).Handle(ctx))

	var resp common.CrashEventsResponse
	require.NoError(t, cbor.Unmarshal(encoded, &resp))
	require.Len(t, resp.Events, 1)
	require.Equal(t, uint64(1), resp.NextCursor)
	ev := resp.Events[0]
	require.Equal(t, fullID, ev.ContainerID)
	require.Equal(t, "order-api", ev.ContainerName)
	require.Equal(t, "order-api:1.2.0", ev.Image)
	require.Equal(t, int64(137), ev.ExitCode)
	require.True(t, ev.OOMKilled, "recent oom event must set OOMKilled=true")
	require.Equal(t, uint64(3), ev.RestartCount)
	require.Contains(t, ev.LogTailSanitized, "out of memory")
	require.NotContains(t, ev.LogTailSanitized, "topsecret12345")

	// Subsequent poll with same bootId and cursor=1 returns empty.
	require.NotEmpty(t, resp.BootID)
	second := dm.getCrashEvents(resp.NextCursor, resp.BootID)
	require.Empty(t, second.Events)
	require.Equal(t, uint64(1), second.NextCursor)
	require.Equal(t, resp.BootID, second.BootID)

	// Stale bootId (e.g. after Agent restart) or cursor ahead of in-memory sequence resets safely to 0.
	afterReboot := dm.getCrashEvents(5, "stale-previous-boot-id")
	require.Len(t, afterReboot.Events, 1)
	require.Equal(t, uint64(1), afterReboot.NextCursor)
	require.Equal(t, resp.BootID, afterReboot.BootID)

	aheadCursor := dm.getCrashEvents(99, "")
	require.Len(t, aheadCursor.Events, 1)
	require.Equal(t, uint64(1), aheadCursor.NextCursor)
}

func TestHTTP426ProtocolMismatchDoesNotTriggerPermanentAccessRejected(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUpgradeRequired)
	}))
	defer srv.Close()

	instance := createTestAgent(t)
	instance.connectionProfile = &ConnectionProfile{
		SystemID:          "00000000-0000-4000-8000-000000000001",
		HubURL:            srv.URL,
		AccessKey:         "hk_abcdefghijklmnopqrstuvwxyzABCDEFGH123456789",
		AllowInsecureHttp: true,
	}
	client, err := newWebSocketClient(instance)
	require.NoError(t, err)
	err = client.Connect()
	require.Error(t, err)
	require.NotErrorIs(t, err, ErrAccessRejected, "426 Upgrade Required must allow backoff retry rather than permanent self-termination")
}
