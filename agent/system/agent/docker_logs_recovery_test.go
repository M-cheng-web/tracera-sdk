//go:build testing

package agent

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func textResponse(status int, body string) *http.Response {
	return &http.Response{
		StatusCode: status,
		Status:     strconv.Itoa(status),
		Header:     make(http.Header),
		Body:       io.NopCloser(strings.NewReader(body)),
	}
}

func TestFilteredLogSearchReturnsNewestMatchOfLargeLog(t *testing.T) {
	lines := make([]string, 0, 100_001)
	for i := range 100_000 {
		lines = append(lines, fmt.Sprintf("2026-12-14T10:00:00Z INFO line %06d %s", i, strings.Repeat("x", 70)))
	}
	lines[95_000] = "2026-12-14T10:00:00Z needle further back"
	lines = append(lines, "2026-12-14T10:00:01Z needle at the end")

	dm := &dockerManager{logClient: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		selected := lines
		if tail, err := strconv.Atoi(req.URL.Query().Get("tail")); err == nil {
			selected = lines[max(0, len(lines)-tail):]
		}
		return textResponse(http.StatusOK, strings.Join(selected, "\n")+"\n"), nil
	})}}

	newest, err := dm.getLogsWithOptions(context.Background(), ContainerLogQueryOptions{ContainerID: "abcdef012345", Keyword: "needle", MaxLines: 1})
	require.NoError(t, err)
	require.Contains(t, newest.Text, "needle at the end")

	all, err := dm.getLogsWithOptions(context.Background(), ContainerLogQueryOptions{ContainerID: "abcdef012345", Keyword: "needle"})
	require.NoError(t, err)
	require.Contains(t, all.Text, "needle at the end", "an exhausted scan must not replace the newest matches")
	require.True(t, all.Truncated, "a search that ran out of budget is not complete")
}

func TestCrashWatcherReplaysDisconnectAndTrustsEventExitCode(t *testing.T) {
	first := strings.Repeat("a", 64)
	second := strings.Repeat("b", 64)
	event := func(id string, at int64) string {
		return fmt.Sprintf(`{"Type":"container","Action":"die","time":%d,"timeNano":%d,"Actor":{"ID":"%s","Attributes":{"exitCode":"1","name":"api"}}}`+"\n",
			at/int64(time.Second), at, id)
	}
	base := time.Date(2026, 12, 14, 10, 0, 0, 0, time.UTC).UnixNano()

	var mu sync.Mutex
	var sinceValues []string
	transport := roundTripFunc(func(req *http.Request) (*http.Response, error) {
		mu.Lock()
		defer mu.Unlock()
		switch {
		case strings.HasSuffix(req.URL.Path, "/events"):
			sinceValues = append(sinceValues, req.URL.Query().Get("since"))
			if len(sinceValues) == 1 {
				return textResponse(http.StatusOK, event(first, base)), nil
			}
			return textResponse(http.StatusOK, event(first, base)+event(second, base+int64(time.Minute))), nil
		case strings.HasSuffix(req.URL.Path, "/json"):
			// The restart policy already started it again, which resets the exit code.
			return textResponse(http.StatusOK, `{"Name":"/api","RestartCount":1,"Config":{"Image":"api:1"},"State":{"Status":"running","ExitCode":0,"FinishedAt":"2026-12-14T12:00:00Z"}}`), nil
		case req.URL.Query().Get("tail") == strconv.Itoa(crashLogTailLines):
			return textResponse(http.StatusOK, ""), nil // only lines written after the restart
		default:
			return textResponse(http.StatusOK, "2026-12-14T10:00:00Z last words\n"), nil
		}
	})
	dm := &dockerManager{
		crashQueue:   newContainerCrashQueue(),
		logClient:    &http.Client{Transport: transport},
		eventsClient: &http.Client{Transport: transport},
	}

	resume, err := dm.watchDockerEventsOnce(context.Background(), 0)
	require.NoError(t, err)
	require.Len(t, dm.getCrashEvents(0, "").Events, 1)

	_, err = dm.watchDockerEventsOnce(context.Background(), base)
	require.NoError(t, err)
	require.GreaterOrEqual(t, resume, base)
	require.Equal(t, "", sinceValues[0])
	require.Equal(t, fmt.Sprintf("%d.000000000", base/int64(time.Second)), sinceValues[1])

	events := dm.getCrashEvents(0, "").Events
	require.Len(t, events, 2, "the replayed event is reported once, the missed one is added")
	require.Equal(t, second, events[1].ContainerID)
	require.Equal(t, int64(1), events[1].ExitCode)
	require.Equal(t, (base+int64(time.Minute))/int64(time.Millisecond), events[1].FinishedAtUnixMs)
	require.Contains(t, events[1].LogTailSanitized, "last words")
}
