package agent

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/common"
)

const (
	maxCrashQueueLen          = 20
	maxCrashDedupKeys         = 200
	crashLogTailLines         = 50
	crashLogTailMaxBytes      = 16 * 1024
	maxCrashEventsFrameBytes  = 220 * 1024 // Leaves safe CBOR overhead margin under 256 KiB hard cap
	dockerEventsMinBackoff    = 2 * time.Second
	dockerEventsMaxBackoff    = 60 * time.Second
	dockerCrashInspectTimeout = 8 * time.Second
	// Docker replays at most 256 buffered events after a reconnect.
	crashJobQueueLen = 256
)

type containerCrashQueue struct {
	mu           sync.Mutex
	bootID       string
	nextCursor   uint64
	events       []common.ContainerCrashEvent
	seenOrder    []string
	seenSet      map[string]struct{}
	recentOOM    map[string]time.Time
}

func newCrashQueueBootID() string {
	var buf [16]byte
	if _, err := rand.Read(buf[:]); err == nil {
		return hex.EncodeToString(buf[:])
	}
	return fmt.Sprintf("boot-%d", time.Now().UnixNano())
}

func newContainerCrashQueue() *containerCrashQueue {
	return &containerCrashQueue{
		bootID:    newCrashQueueBootID(),
		events:    make([]common.ContainerCrashEvent, 0, maxCrashQueueLen),
		seenOrder: make([]string, 0, maxCrashDedupKeys),
		seenSet:   make(map[string]struct{}, maxCrashDedupKeys),
		recentOOM: make(map[string]time.Time),
	}
}

func crashDedupKey(containerID string, finishedAtUnixMs int64, restartCount uint64) string {
	return fmt.Sprintf("%s|%d|%d", containerID, finishedAtUnixMs, restartCount)
}

func (q *containerCrashQueue) MarkOOM(containerID string, now time.Time) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if len(q.recentOOM) > 128 {
		cutoff := now.Add(-2 * time.Minute)
		for k, ts := range q.recentOOM {
			if ts.Before(cutoff) {
				delete(q.recentOOM, k)
			}
		}
	}
	q.recentOOM[containerID] = now
}

func (q *containerCrashQueue) ConsumeRecentOOM(containerID string, now time.Time) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	ts, ok := q.recentOOM[containerID]
	if !ok {
		return false
	}
	delete(q.recentOOM, containerID)
	return now.Sub(ts) <= 30*time.Second
}

// Enqueue inserts a crash event into the bounded in-memory ring queue if its
// deduplication key has not already been recorded. Returns true when inserted.
func (q *containerCrashQueue) Enqueue(event common.ContainerCrashEvent) bool {
	key := crashDedupKey(event.ContainerID, event.FinishedAtUnixMs, event.RestartCount)
	q.mu.Lock()
	defer q.mu.Unlock()

	if _, exists := q.seenSet[key]; exists {
		return false
	}
	q.seenSet[key] = struct{}{}
	q.seenOrder = append(q.seenOrder, key)
	if len(q.seenOrder) > maxCrashDedupKeys {
		oldest := q.seenOrder[0]
		q.seenOrder = q.seenOrder[1:]
		delete(q.seenSet, oldest)
	}

	q.nextCursor++
	event.Cursor = q.nextCursor
	if len(q.events) >= maxCrashQueueLen {
		q.events = append(q.events[1:], event)
	} else {
		q.events = append(q.events, event)
	}
	return true
}

// FetchAfter returns events strictly newer than afterCursor while keeping the
// batch safely under the 256 KiB protocol frame budget. When expectedBootID does
// not match this process bootID or afterCursor exceeds the current in-memory
// cursor (for example after an Agent restart), the cursor safely resets to 0
// so post-restart crashes are never silently skipped.
func (q *containerCrashQueue) FetchAfter(afterCursor uint64, expectedBootID string) common.CrashEventsResponse {
	q.mu.Lock()
	defer q.mu.Unlock()

	effectiveAfterCursor := afterCursor
	if (expectedBootID != "" && expectedBootID != q.bootID) || afterCursor > q.nextCursor {
		effectiveAfterCursor = 0
	}

	result := make([]common.ContainerCrashEvent, 0, len(q.events))
	approxBytes := 64 + len(q.bootID)
	lastCursor := effectiveAfterCursor

	for _, ev := range q.events {
		if ev.Cursor <= effectiveAfterCursor {
			continue
		}
		evBytes := 128 + len(ev.ContainerID) + len(ev.ContainerName) + len(ev.Image) + len(ev.LogTailSanitized)
		if len(result) > 0 && approxBytes+evBytes > maxCrashEventsFrameBytes {
			break
		}
		result = append(result, ev)
		approxBytes += evBytes
		lastCursor = ev.Cursor
	}

	return common.CrashEventsResponse{
		Events:     result,
		NextCursor: lastCursor,
		BootID:     q.bootID,
	}
}

type dockerEventMessage struct {
	Type   string `json:"Type"`
	Action string `json:"Action"`
	Time   int64  `json:"time"`
	TimeNs int64  `json:"timeNano"`
	Actor  struct {
		ID         string            `json:"ID"`
		Attributes map[string]string `json:"Attributes"`
	} `json:"Actor"`
}

func (ev dockerEventMessage) unixNano() int64 {
	if ev.TimeNs > 0 {
		return ev.TimeNs
	}
	return ev.Time * int64(time.Second)
}

// exitCode is the code of this very exit. The container state no longer has it once a
// restart policy has started the container again.
func (ev dockerEventMessage) exitCode() (int64, bool) {
	code, err := strconv.ParseInt(strings.TrimSpace(ev.Actor.Attributes["exitCode"]), 10, 64)
	return code, err == nil
}

type dockerCrashInspect struct {
	ID           string `json:"Id"`
	Name         string `json:"Name"`
	RestartCount uint64 `json:"RestartCount"`
	Config       struct {
		Image string `json:"Image"`
	} `json:"Config"`
	State struct {
		Status     string `json:"Status"`
		ExitCode   int64  `json:"ExitCode"`
		OOMKilled  bool   `json:"OOMKilled"`
		FinishedAt string `json:"FinishedAt"`
	} `json:"State"`
}

func (dm *dockerManager) ensureCrashQueue() *containerCrashQueue {
	if dm.crashQueue == nil {
		dm.crashQueue = newContainerCrashQueue()
	}
	return dm.crashQueue
}

func (dm *dockerManager) getCrashEvents(afterCursor uint64, expectedBootID string) common.CrashEventsResponse {
	return dm.ensureCrashQueue().FetchAfter(afterCursor, expectedBootID)
}

func (dm *dockerManager) startCrashWatcher() {
	if dm == nil || dm.eventsClient == nil {
		return
	}
	dm.crashWatcherOnce.Do(func() {
		ctx, cancel := context.WithCancel(context.Background())
		dm.crashWatcherCancel = cancel
		go dm.runCrashWatcherLoop(ctx)
	})
}

func (dm *dockerManager) runCrashWatcherLoop(ctx context.Context) {
	backoff := dockerEventsMinBackoff
	var lastEventNs int64
	for {
		if ctx.Err() != nil {
			return
		}
		startedAt := time.Now()
		var err error
		lastEventNs, err = dm.watchDockerEventsOnce(ctx, lastEventNs)
		if ctx.Err() != nil {
			return
		}
		// Reset backoff if stream stayed open for at least 30 seconds.
		if time.Since(startedAt) >= 30*time.Second {
			backoff = dockerEventsMinBackoff
		}
		if err != nil {
			slog.Debug("Docker crash event stream ended, will retry", "err", err, "backoff", backoff)
		}
		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		backoff = min(backoff*2, dockerEventsMaxBackoff)
	}
}

// watchDockerEventsOnce follows one event stream. A non-zero resumeNs replays what happened
// after it, so crashes during a disconnect are not lost. It returns the next resume point.
func (dm *dockerManager) watchDockerEventsOnce(ctx context.Context, resumeNs int64) (int64, error) {
	lastEventNs := resumeNs
	filtersJSON := `{"type":["container"],"event":["die","oom"]}`
	query := url.Values{"filters": []string{filtersJSON}}
	if resumeNs > 0 {
		query.Set("since", fmt.Sprintf("%d.%09d", resumeNs/int64(time.Second), resumeNs%int64(time.Second)))
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, dm.apiURL("/events", query), nil)
	if err != nil {
		return lastEventNs, err
	}
	connectedAt := time.Now()
	resp, err := dm.eventsClient.Do(req)
	if err != nil {
		return lastEventNs, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return lastEventNs, fmt.Errorf("docker events returned %s", resp.Status)
	}
	if lastEventNs == 0 {
		lastEventNs = connectedAt.UnixNano()
	}
	dropped := 0

	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 0, 16*1024), 256*1024)

	// Bounded 2-worker pool for slow inspect/log-tail work so a burst of container
	// deaths never blocks the /events scanner loop. `oom` events are recorded inline
	// to preserve ordering ahead of the subsequent `die` event.
	jobs := make(chan dockerEventMessage, crashJobQueueLen)
	var wg sync.WaitGroup
	const workerCount = 2
	for i := 0; i < workerCount; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for ev := range jobs {
				dm.handleDockerCrashEvent(ctx, ev)
			}
		}()
	}
	defer func() {
		close(jobs)
		wg.Wait()
	}()

	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var ev dockerEventMessage
		if err := json.Unmarshal([]byte(line), &ev); err != nil {
			continue
		}
		if eventNs := ev.unixNano(); eventNs > 0 {
			if resumeNs > 0 && eventNs <= resumeNs {
				continue // already handled before the reconnect
			}
			lastEventNs = max(lastEventNs, eventNs)
		}
		if ev.Type == "container" && strings.EqualFold(strings.TrimSpace(ev.Action), "oom") {
			dm.handleDockerCrashEvent(ctx, ev)
			continue
		}
		select {
		case jobs <- ev:
		case <-ctx.Done():
			return lastEventNs, ctx.Err()
		default:
			dropped++
			slog.Warn("Docker crash event worker queue full, dropping event", "container", ev.Actor.ID, "dropped", dropped)
		}
	}
	return lastEventNs, scanner.Err()
}

func (dm *dockerManager) handleDockerCrashEvent(parentCtx context.Context, ev dockerEventMessage) {
	if ev.Type != "container" || ev.Actor.ID == "" {
		return
	}
	if err := validateContainerID(ev.Actor.ID); err != nil {
		return
	}

	queue := dm.ensureCrashQueue()
	action := strings.ToLower(strings.TrimSpace(ev.Action))
	now := time.Now()

	if action == "oom" {
		queue.MarkOOM(ev.Actor.ID, now)
		return
	}
	if action != "die" {
		return
	}

	ctx, cancel := context.WithTimeout(parentCtx, dockerCrashInspectTimeout)
	defer cancel()

	inspected, err := dm.inspectContainerForCrash(ctx, ev.Actor.ID)
	eventExitCode, hasEventExitCode := ev.exitCode()
	if err != nil {
		if !hasEventExitCode {
			slog.Debug("Skip crash capture: container inspect failed", "container", ev.Actor.ID, "err", err)
			return
		}
		// For example an auto-removed container: the event alone still proves the crash.
		inspected = &dockerCrashInspect{}
	}
	fullID := inspected.ID
	if fullID == "" {
		fullID = ev.Actor.ID
	}

	oomKilled := inspected.State.OOMKilled || queue.ConsumeRecentOOM(ev.Actor.ID, now)
	exitCode := inspected.State.ExitCode
	if hasEventExitCode {
		exitCode = eventExitCode
	}
	// Ignore clean normal exits (ExitCode == 0 and not OOMKilled).
	if !oomKilled && exitCode == 0 {
		return
	}

	finishedAtMs := parseDockerFinishedAtMs(inspected.State.FinishedAt, ev)
	untilSec := finishedAtMs / 1000
	if finishedAtMs%1000 > 0 {
		untilSec++
	}

	logResult, logErr := dm.getLogsWithOptions(ctx, ContainerLogQueryOptions{
		ContainerID:  fullID,
		UntilUnixSec: untilSec,
		MaxLines:     crashLogTailLines,
		MaxBytes:     crashLogTailMaxBytes,
	})
	logTail := ""
	truncated := false
	if logErr == nil {
		logTail = logResult.Text
		truncated = logResult.Truncated
	}

	name := strings.TrimPrefix(strings.TrimSpace(inspected.Name), "/")
	if name == "" {
		name = strings.TrimSpace(ev.Actor.Attributes["name"])
	}
	image := strings.TrimSpace(inspected.Config.Image)
	if image == "" {
		image = strings.TrimSpace(ev.Actor.Attributes["image"])
	}

	queue.Enqueue(common.ContainerCrashEvent{
		ContainerID:      fullID,
		ContainerName:    truncateUTF8Bytes(name, 255),
		Image:            truncateUTF8Bytes(image, 255),
		ExitCode:         exitCode,
		OOMKilled:        oomKilled,
		RestartCount:     inspected.RestartCount,
		FinishedAtUnixMs: finishedAtMs,
		LogTailSanitized: truncateUTF8Bytes(logTail, crashLogTailMaxBytes),
		Truncated:        truncated,
	})
}

func (dm *dockerManager) inspectContainerForCrash(ctx context.Context, containerID string) (*dockerCrashInspect, error) {
	endpoint, err := dm.buildDockerContainerEndpoint(containerID, "json", nil)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	resp, err := dm.getLogClient().Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		if resp.StatusCode == http.StatusNotFound {
			return nil, errDetailMissing
		}
		return nil, fmt.Errorf("crash inspect failed: %s", resp.Status)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxHubFrameBytes+1))
	if err != nil {
		return nil, err
	}
	if len(body) > maxHubFrameBytes {
		return nil, errors.New("container inspect exceeds size limit")
	}
	var parsed dockerCrashInspect
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, err
	}
	return &parsed, nil
}

func parseDockerFinishedAtMs(finishedAt string, ev dockerEventMessage) int64 {
	trimmed := strings.TrimSpace(finishedAt)
	if trimmed != "" && !strings.HasPrefix(trimmed, "0001-01-01") {
		if t, err := time.Parse(time.RFC3339Nano, trimmed); err == nil && t.UnixMilli() > 0 {
			// A state far from the event already describes a later exit of the same container.
			eventNs := ev.unixNano()
			if eventNs == 0 || t.Sub(time.Unix(0, eventNs)).Abs() <= 5*time.Second {
				return t.UnixMilli()
			}
		}
	}
	if ev.TimeNs > 0 {
		return ev.TimeNs / int64(time.Millisecond)
	}
	if ev.Time > 0 {
		return ev.Time * 1000
	}
	return time.Now().UnixMilli()
}
