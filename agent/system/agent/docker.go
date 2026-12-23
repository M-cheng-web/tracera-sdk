package agent

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/M-cheng-web/tracera-sdk/agent/system/agent/deltatracker"
	"github.com/M-cheng-web/tracera-sdk/agent/system/agent/utils"
	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/entities/container"
	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/entities/system"

	"github.com/blang/semver"
)

// ansiEscapePattern matches ANSI escape sequences (colors, cursor movement, etc.)
// This includes CSI sequences like \x1b[...m and simple escapes like \x1b[K
var ansiEscapePattern = regexp.MustCompile(`\x1b\[[0-9;]*[a-zA-Z]|\x1b\][^\x07]*\x07|\x1b[@-Z\\-_]`)
var dockerContainerIDPattern = regexp.MustCompile(`^[a-fA-F0-9]{12,64}$`)

const (
	// Docker API timeout in milliseconds for fast metric polling
	dockerTimeoutMs = 2100
	// Dedicated Docker API timeout for on-demand container log search
	dockerLogsTimeout = 10 * time.Second
	// Maximum realistic network speed (5 GB/s) to detect bad deltas
	maxNetworkSpeedBps uint64 = 5e9
	// Maximum conceivable memory usage of a container (100TB) to detect bad memory stats
	maxMemoryUsage uint64 = 100 * 1024 * 1024 * 1024 * 1024
	// Number of log lines to request when fetching container logs
	dockerLogsTail = 200
	// Maximum size of a single log frame (1MB) to prevent memory exhaustion
	// A single log line larger than 1MB is likely an error or misconfiguration
	maxLogFrameSize = 1024 * 1024
	// Maximum total log content size (5MB) to prevent memory exhaustion
	// This provides a reasonable limit for network transfer and browser rendering
	maxTotalLogSize = 5 * 1024 * 1024
)

type dockerManager struct {
	agent                *Agent                      // Used to propagate system detail changes back to the agent
	client               *http.Client                // Fast client for high-frequency Docker metrics polling
	logClient            *http.Client                // 10s-timeout client dedicated to on-demand container logs & crash inspection
	eventsClient         *http.Client                // Streaming client (no overall timeout) for Docker /events crash watcher
	crashQueue           *containerCrashQueue        // Pure in-memory bounded ring queue of container crash events
	crashWatcherOnce     sync.Once
	crashWatcherCancel   context.CancelFunc
	endpointScheme       string                      // "http" for unix/npipe/tcp/http, "https" for remote TLS Docker endpoints
	endpointHost         string                      // "localhost" for local sockets, host:port for remote endpoints
	wg                   sync.WaitGroup              // WaitGroup to wait for all goroutines to finish
	sem                  chan struct{}               // Semaphore to limit concurrent container requests
	containerStatsMutex  sync.RWMutex                // Mutex to prevent concurrent access to containerStatsMap
	apiContainerList     []*container.ApiInfo        // List of containers from Docker API
	containerStatsMap    map[string]*container.Stats // Keeps track of container stats
	validIds             map[string]struct{}         // Map of valid container ids, used to prune invalid containers from containerStatsMap
	goodDockerVersion    bool                        // Whether docker version is at least 25.0.0 (one-shot works correctly)
	dockerVersionChecked bool                        // Whether a version probe has completed successfully
	isWindows            bool                        // Whether the Docker Engine API is running on Windows
	buf                  *bytes.Buffer               // Buffer to store and read response bodies
	usingPodman          bool                        // Whether the Docker Engine API is running on Podman

	// Cache-time-aware tracking for CPU stats (similar to cpu.go)
	// Maps cache time intervals to container-specific CPU usage tracking
	lastCpuContainer map[uint16]map[string]uint64    // cacheTimeMs -> containerId -> last cpu container usage
	lastCpuSystem    map[uint16]map[string]uint64    // cacheTimeMs -> containerId -> last cpu system usage
	lastCpuReadTime  map[uint16]map[string]time.Time // cacheTimeMs -> containerId -> last read time (Windows)

	// Network delta trackers - one per cache time to avoid interference
	// cacheTimeMs -> DeltaTracker for network bytes sent/received
	networkSentTrackers map[uint16]*deltatracker.DeltaTracker[string, uint64]
	networkRecvTrackers map[uint16]*deltatracker.DeltaTracker[string, uint64]
	lastNetworkReadTime map[uint16]map[string]time.Time // cacheTimeMs -> containerId -> last network read time
}

// userAgentRoundTripper is a custom http.RoundTripper that adds a User-Agent header to all requests
type userAgentRoundTripper struct {
	rt        http.RoundTripper
	userAgent string
}

// dockerVersionResponse contains the /version fields used for engine checks.
type dockerVersionResponse struct {
	Version    string `json:"Version"`
	Components []struct {
		Name string `json:"Name"`
	} `json:"Components"`
}

// RoundTrip implements the http.RoundTripper interface
func (u *userAgentRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	req.Header.Set("User-Agent", u.userAgent)
	return u.rt.RoundTrip(req)
}

// Add goroutine to the queue
func (d *dockerManager) queue() {
	d.wg.Add(1)
	if d.goodDockerVersion {
		d.sem <- struct{}{}
	}
}

// Remove goroutine from the queue
func (d *dockerManager) dequeue() {
	d.wg.Done()
	if d.goodDockerVersion {
		<-d.sem
	}
}

func (dm *dockerManager) apiBaseSchemeHost() (string, string) {
	scheme := dm.endpointScheme
	if scheme == "" {
		scheme = "http"
	}
	host := dm.endpointHost
	if host == "" {
		host = "localhost"
	}
	return scheme, host
}

func (dm *dockerManager) apiURL(apiPath string, query url.Values) string {
	scheme, host := dm.apiBaseSchemeHost()
	u := &url.URL{
		Scheme: scheme,
		Host:   host,
		Path:   apiPath,
	}
	if len(query) > 0 {
		u.RawQuery = query.Encode()
	}
	return u.String()
}

// buildDockerTLSConfig enforces full TLS verification for remote https:// Docker
// endpoints (never setting InsecureSkipVerify) and optionally loads DOCKER_CERT_PATH.
func buildDockerTLSConfig(serverName string) (*tls.Config, error) {
	cfg := &tls.Config{
		MinVersion:         tls.VersionTLS12,
		ServerName:         serverName,
		InsecureSkipVerify: false,
	}
	certPath := strings.TrimSpace(os.Getenv("DOCKER_CERT_PATH"))
	if certPath == "" {
		return cfg, nil
	}
	caPath := filepath.Join(certPath, "ca.pem")
	if caBytes, err := os.ReadFile(caPath); err == nil {
		pool, poolErr := x509.SystemCertPool()
		if poolErr != nil || pool == nil {
			pool = x509.NewCertPool()
		}
		if !pool.AppendCertsFromPEM(caBytes) {
			return nil, fmt.Errorf("invalid Docker CA certificate %s", caPath)
		}
		cfg.RootCAs = pool
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("read Docker CA certificate: %w", err)
	}
	clientCertPath := filepath.Join(certPath, "cert.pem")
	clientKeyPath := filepath.Join(certPath, "key.pem")
	_, certStatErr := os.Stat(clientCertPath)
	_, keyStatErr := os.Stat(clientKeyPath)
	if certStatErr == nil || keyStatErr == nil {
		certificate, err := tls.LoadX509KeyPair(clientCertPath, clientKeyPath)
		if err != nil {
			return nil, fmt.Errorf("load Docker client TLS keypair: %w", err)
		}
		cfg.Certificates = []tls.Certificate{certificate}
	}
	return cfg, nil
}

// Returns stats for containers (including exited/OOMKilled containers via all=1) with cache-time-aware delta tracking
func (dm *dockerManager) getDockerStats(cacheTimeMs uint16) ([]*container.Stats, error) {
	resp, err := dm.client.Get(dm.apiURL("/containers/json", url.Values{"all": []string{"1"}}))
	if err != nil {
		return nil, err
	}

	dm.apiContainerList = dm.apiContainerList[:0]
	if err := dm.decode(resp, &dm.apiContainerList); err != nil {
		return nil, err
	}

	// Detect Podman and Windows from Server header
	serverHeader := resp.Header.Get("Server")
	if !dm.usingPodman && detectPodmanFromHeader(serverHeader) {
		dm.setIsPodman()
	}
	dm.isWindows = strings.Contains(serverHeader, "windows")

	dm.ensureDockerVersionChecked()

	containersLength := len(dm.apiContainerList)

	// store valid ids to clean up old container ids from map
	if dm.validIds == nil {
		dm.validIds = make(map[string]struct{}, containersLength)
	} else {
		clear(dm.validIds)
	}

	var failedContainers []*container.ApiInfo

	for _, ctr := range dm.apiContainerList {
		ctr.IdShort = ctr.Id[:12]

		dm.validIds[ctr.IdShort] = struct{}{}
		// Exited / dead / created containers do not have live cgroup stats; record their
		// metadata & status directly so operators can still inspect or query their logs.
		if isStoppedContainer(ctr) {
			dm.recordStoppedContainer(ctr)
			continue
		}
		// check if container is less than 1 minute old (possible restart)
		// note: can't use Created field because it's not updated on restart
		if strings.Contains(ctr.Status, "second") {
			// if so, remove old container data
			dm.deleteContainerStatsSync(ctr.IdShort)
		}
		dm.queue()
		go func(ctr *container.ApiInfo) {
			defer dm.dequeue()
			err := dm.updateContainerStats(ctr, cacheTimeMs)
			// if error, delete from map and add to failed list to retry
			if err != nil {
				dm.containerStatsMutex.Lock()
				delete(dm.containerStatsMap, ctr.IdShort)
				failedContainers = append(failedContainers, ctr)
				dm.containerStatsMutex.Unlock()
			}
		}(ctr)
	}

	dm.wg.Wait()

	// retry failed containers separately so we can run them in parallel (docker 24 bug)
	if len(failedContainers) > 0 {
		slog.Debug("Retrying failed containers", "count", len(failedContainers))
		for i := range failedContainers {
			ctr := failedContainers[i]
			dm.queue()
			go func(ctr *container.ApiInfo) {
				defer dm.dequeue()
				if err2 := dm.updateContainerStats(ctr, cacheTimeMs); err2 != nil {
					slog.Error("Error getting container stats", "err", err2)
				}
			}(ctr)
		}
		dm.wg.Wait()
	}

	// populate final stats and remove old / invalid container stats
	stats := make([]*container.Stats, 0, containersLength)
	for id, v := range dm.containerStatsMap {
		if _, exists := dm.validIds[id]; !exists {
			delete(dm.containerStatsMap, id)
		} else {
			stats = append(stats, v)
		}
	}

	// prepare network trackers for next interval for this cache time
	dm.cycleNetworkDeltasForCacheTime(cacheTimeMs)

	return stats, nil
}

// initializeCpuTracking initializes CPU tracking maps for a specific cache time interval
func (dm *dockerManager) initializeCpuTracking(cacheTimeMs uint16) {
	// Initialize cache time maps if they don't exist
	if dm.lastCpuContainer[cacheTimeMs] == nil {
		dm.lastCpuContainer[cacheTimeMs] = make(map[string]uint64)
	}
	if dm.lastCpuSystem[cacheTimeMs] == nil {
		dm.lastCpuSystem[cacheTimeMs] = make(map[string]uint64)
	}
	// Ensure the outer map exists before indexing
	if dm.lastCpuReadTime == nil {
		dm.lastCpuReadTime = make(map[uint16]map[string]time.Time)
	}
	if dm.lastCpuReadTime[cacheTimeMs] == nil {
		dm.lastCpuReadTime[cacheTimeMs] = make(map[string]time.Time)
	}
}

// getCpuPreviousValues returns previous CPU values for a container and cache time interval
func (dm *dockerManager) getCpuPreviousValues(cacheTimeMs uint16, containerId string) (uint64, uint64) {
	return dm.lastCpuContainer[cacheTimeMs][containerId], dm.lastCpuSystem[cacheTimeMs][containerId]
}

// setCpuCurrentValues stores current CPU values for a container and cache time interval
func (dm *dockerManager) setCpuCurrentValues(cacheTimeMs uint16, containerId string, cpuContainer, cpuSystem uint64) {
	dm.lastCpuContainer[cacheTimeMs][containerId] = cpuContainer
	dm.lastCpuSystem[cacheTimeMs][containerId] = cpuSystem
}

// calculateMemoryUsage calculates memory usage from Docker API stats
func calculateMemoryUsage(apiStats *container.ApiStats, isWindows bool) (uint64, error) {
	if isWindows {
		return apiStats.MemoryStats.PrivateWorkingSet, nil
	}

	memCache := apiStats.MemoryStats.Stats.InactiveFile
	if memCache == 0 {
		memCache = apiStats.MemoryStats.Stats.Cache
	}

	usedDelta := apiStats.MemoryStats.Usage - memCache
	if usedDelta <= 0 || usedDelta > maxMemoryUsage {
		return 0, fmt.Errorf("bad memory stats")
	}

	return usedDelta, nil
}

// getNetworkTracker returns the DeltaTracker for a specific cache time, creating it if needed
func (dm *dockerManager) getNetworkTracker(cacheTimeMs uint16, isSent bool) *deltatracker.DeltaTracker[string, uint64] {
	var trackers map[uint16]*deltatracker.DeltaTracker[string, uint64]
	if isSent {
		trackers = dm.networkSentTrackers
	} else {
		trackers = dm.networkRecvTrackers
	}

	if trackers[cacheTimeMs] == nil {
		trackers[cacheTimeMs] = deltatracker.NewDeltaTracker[string, uint64]()
	}

	return trackers[cacheTimeMs]
}

// cycleNetworkDeltasForCacheTime cycles the network delta trackers for a specific cache time
func (dm *dockerManager) cycleNetworkDeltasForCacheTime(cacheTimeMs uint16) {
	if dm.networkSentTrackers[cacheTimeMs] != nil {
		dm.networkSentTrackers[cacheTimeMs].Cycle()
	}
	if dm.networkRecvTrackers[cacheTimeMs] != nil {
		dm.networkRecvTrackers[cacheTimeMs].Cycle()
	}
}

// calculateNetworkStats calculates network sent/receive deltas using DeltaTracker
func (dm *dockerManager) calculateNetworkStats(ctr *container.ApiInfo, apiStats *container.ApiStats, name string, cacheTimeMs uint16) (uint64, uint64) {
	var total_sent, total_recv uint64
	for _, v := range apiStats.Networks {
		total_sent += v.TxBytes
		total_recv += v.RxBytes
	}

	// Get the DeltaTracker for this specific cache time
	sentTracker := dm.getNetworkTracker(cacheTimeMs, true)
	recvTracker := dm.getNetworkTracker(cacheTimeMs, false)

	// Set current values in the cache-time-specific DeltaTracker
	sentTracker.Set(ctr.IdShort, total_sent)
	recvTracker.Set(ctr.IdShort, total_recv)

	// Get deltas (bytes since last measurement)
	sent_delta_raw := sentTracker.Delta(ctr.IdShort)
	recv_delta_raw := recvTracker.Delta(ctr.IdShort)

	// Calculate bytes per second using per-cache-time read time to avoid
	// interference between different cache intervals (e.g. 1000ms vs 60000ms)
	var sent_delta, recv_delta uint64
	if prevReadTime, ok := dm.lastNetworkReadTime[cacheTimeMs][ctr.IdShort]; ok {
		millisecondsElapsed := uint64(time.Since(prevReadTime).Milliseconds())
		if millisecondsElapsed > 0 {
			if sent_delta_raw > 0 {
				sent_delta = sent_delta_raw * 1000 / millisecondsElapsed
				if sent_delta > maxNetworkSpeedBps {
					slog.Warn("Bad network delta", "container", name)
					sent_delta = 0
				}
			}
			if recv_delta_raw > 0 {
				recv_delta = recv_delta_raw * 1000 / millisecondsElapsed
				if recv_delta > maxNetworkSpeedBps {
					slog.Warn("Bad network delta", "container", name)
					recv_delta = 0
				}
			}
		}
	}

	return sent_delta, recv_delta
}

// validateCpuPercentage checks if CPU percentage is within valid range
func validateCpuPercentage(cpuPct float64, containerName string) error {
	if cpuPct > 100 {
		return fmt.Errorf("%s cpu pct greater than 100: %+v", containerName, cpuPct)
	}
	return nil
}

// updateContainerStatsValues updates the final stats values
func updateContainerStatsValues(stats *container.Stats, cpuPct float64, usedMemory uint64, sent_delta, recv_delta uint64, readTime time.Time) {
	stats.Cpu = utils.TwoDecimals(cpuPct)
	stats.Mem = utils.BytesToMegabytes(float64(usedMemory))
	stats.Bandwidth = [2]uint64{sent_delta, recv_delta}
	stats.PrevReadTime = readTime
}

// convertContainerPortsToString formats the ports of a container into a sorted, deduplicated string.
// ctr.Ports is nilled out after processing so the slice is not accidentally reused.
func convertContainerPortsToString(ctr *container.ApiInfo) string {
	if len(ctr.Ports) == 0 {
		return ""
	}
	sort.Slice(ctr.Ports, func(i, j int) bool {
		if ctr.Ports[i].PublicPort != ctr.Ports[j].PublicPort {
			return ctr.Ports[i].PublicPort < ctr.Ports[j].PublicPort
		}
		return ctr.Ports[i].IP < ctr.Ports[j].IP
	})
	var builder strings.Builder
	seen := make(map[string]struct{})
	for _, p := range ctr.Ports {
		if p.PublicPort == 0 {
			continue
		}
		keyIP := p.IP
		if keyIP == "0.0.0.0" || keyIP == "::" {
			keyIP = ""
		}
		key := keyIP + ":" + strconv.Itoa(int(p.PublicPort))
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		if builder.Len() > 0 {
			builder.WriteString(", ")
		}
		switch p.IP {
		case "0.0.0.0", "::":
		default:
			builder.WriteString(p.IP)
			builder.WriteByte(':')
		}
		builder.WriteString(strconv.Itoa(int(p.PublicPort)))
	}
	// clear ports slice so it doesn't get reused and blend into next response
	ctr.Ports = nil
	return builder.String()
}

func parseDockerStatus(status string) (string, container.DockerHealth) {
	trimmed := strings.TrimSpace(status)
	if trimmed == "" {
		return "", container.DockerHealthNone
	}

	// Remove "About " from status
	trimmed = strings.Replace(trimmed, "About ", "", 1)

	openIdx := strings.LastIndex(trimmed, "(")
	if openIdx == -1 || !strings.HasSuffix(trimmed, ")") {
		return trimmed, container.DockerHealthNone
	}

	statusText := strings.TrimSpace(trimmed[:openIdx])
	if statusText == "" {
		statusText = trimmed
	}

	healthText := strings.TrimSpace(strings.TrimSuffix(trimmed[openIdx+1:], ")"))
	// Some Docker statuses include a "health:" prefix inside the parentheses.
	// Strip it so it maps correctly to the known health states.
	if colonIdx := strings.IndexRune(healthText, ':'); colonIdx != -1 {
		prefix := strings.ToLower(strings.TrimSpace(healthText[:colonIdx]))
		if prefix == "health" || prefix == "health status" {
			healthText = strings.TrimSpace(healthText[colonIdx+1:])
		}
	}
	if health, ok := parseDockerHealthStatus(healthText); ok {
		return statusText, health
	}

	return trimmed, container.DockerHealthNone
}

// parseDockerHealthStatus maps Docker health status strings to container.DockerHealth values
func parseDockerHealthStatus(status string) (container.DockerHealth, bool) {
	health, ok := container.DockerHealthStrings[strings.ToLower(strings.TrimSpace(status))]
	return health, ok
}

// getPodmanContainerHealth fetches container health status from the container inspect endpoint.
// Used for Podman which doesn't provide health status in the /containers/json endpoint as of March 2026.
// https://github.com/containers/podman/issues/27786
func (dm *dockerManager) getPodmanContainerHealth(containerID string) (container.DockerHealth, error) {
	resp, err := dm.client.Get(dm.apiURL(fmt.Sprintf("/containers/%s/json", url.PathEscape(containerID)), nil))
	if err != nil {
		return container.DockerHealthNone, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return container.DockerHealthNone, fmt.Errorf("container inspect request failed: %s", resp.Status)
	}

	var inspectInfo struct {
		State struct {
			Health struct {
				Status string
			}
		}
	}
	if err := json.NewDecoder(resp.Body).Decode(&inspectInfo); err != nil {
		return container.DockerHealthNone, err
	}

	if health, ok := parseDockerHealthStatus(inspectInfo.State.Health.Status); ok {
		return health, nil
	}

	return container.DockerHealthNone, nil
}

// Updates stats for individual container with cache-time-aware delta tracking
func (dm *dockerManager) updateContainerStats(ctr *container.ApiInfo, cacheTimeMs uint16) error {
	name := ctr.Names[0][1:]

	resp, err := dm.client.Get(dm.apiURL(fmt.Sprintf("/containers/%s/stats", url.PathEscape(ctr.IdShort)), url.Values{"stream": []string{"0"}, "one-shot": []string{"1"}}))
	if err != nil {
		return err
	}

	statusText, health := parseDockerStatus(ctr.Status)

	// Docker exposes Health.Status on /containers/json in API 1.52+.
	// Podman currently requires falling back to the inspect endpoint as of March 2026.
	// https://github.com/containers/podman/issues/27786
	if ctr.Health.Status != "" {
		if h, ok := parseDockerHealthStatus(ctr.Health.Status); ok {
			health = h
		}
	} else if dm.usingPodman {
		if podmanHealth, err := dm.getPodmanContainerHealth(ctr.IdShort); err == nil {
			health = podmanHealth
		}
	}

	// Read and decode the response before locking shared stats to avoid blocking
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("container stats request failed: %s", resp.Status)
	}
	res := &container.ApiStats{}
	if err := json.NewDecoder(resp.Body).Decode(res); err != nil {
		return err
	}

	dm.containerStatsMutex.Lock()
	defer dm.containerStatsMutex.Unlock()

	// add empty values if they doesn't exist in map
	stats, initialized := dm.containerStatsMap[ctr.IdShort]
	if !initialized {
		stats = &container.Stats{Name: name, Id: ctr.IdShort, Image: ctr.Image}
		dm.containerStatsMap[ctr.IdShort] = stats
	}

	stats.Id = ctr.IdShort
	stats.Status = statusText
	stats.Health = health

	stats.Image = ctr.Image
	stats.UpdateAvailable = false

	if len(ctr.Ports) > 0 {
		stats.Ports = convertContainerPortsToString(ctr)
	}

	// reset current stats
	stats.Cpu = 0
	stats.Mem = 0
	stats.Bandwidth = [2]uint64{0, 0}

	// Initialize CPU tracking for this cache time interval
	dm.initializeCpuTracking(cacheTimeMs)

	// Get previous CPU values
	prevCpuContainer, prevCpuSystem := dm.getCpuPreviousValues(cacheTimeMs, ctr.IdShort)

	// Calculate CPU percentage based on platform.
	// Podman reports system_cpu_usage from cgroup cpu.stat (not /proc/stat), so it reflects
	// only cgroup-tracked activity rather than total host capacity. Use a time-based method
	// instead so the result is comparable to host CPU utilization. See:
	// https://github.com/M-cheng-web/tracera-sdk/issues/2049
	var cpuPct float64
	if dm.isWindows {
		prevRead := dm.lastCpuReadTime[cacheTimeMs][ctr.IdShort]
		cpuPct = res.CalculateCpuPercentWindows(prevCpuContainer, prevRead)
	} else if dm.usingPodman && res.CPUStats.OnlineCPUs > 0 {
		prevRead := dm.lastCpuReadTime[cacheTimeMs][ctr.IdShort]
		cpuPct = res.CalculateCpuPercentPodman(prevCpuContainer, prevRead)
	} else {
		cpuPct = res.CalculateCpuPercentLinux(prevCpuContainer, prevCpuSystem)
	}

	// Calculate memory usage
	usedMemory, err := calculateMemoryUsage(res, dm.isWindows)
	if err != nil {
		return fmt.Errorf("%s - %w - see https://github.com/M-cheng-web/tracera-sdk/issues/144", name, err)
	}

	// Store current CPU stats for next calculation
	currentCpuContainer := res.CPUStats.CPUUsage.TotalUsage
	currentCpuSystem := res.CPUStats.SystemUsage
	dm.setCpuCurrentValues(cacheTimeMs, ctr.IdShort, currentCpuContainer, currentCpuSystem)

	// Validate CPU percentage
	if err := validateCpuPercentage(cpuPct, name); err != nil {
		return err
	}

	// Calculate network stats using DeltaTracker
	sent_delta, recv_delta := dm.calculateNetworkStats(ctr, res, name, cacheTimeMs)

	// Store per-cache-time network read time for next rate calculation
	if dm.lastNetworkReadTime[cacheTimeMs] == nil {
		dm.lastNetworkReadTime[cacheTimeMs] = make(map[string]time.Time)
	}
	dm.lastNetworkReadTime[cacheTimeMs][ctr.IdShort] = time.Now()

	// Store current network values for legacy compatibility
	var total_sent, total_recv uint64
	for _, v := range res.Networks {
		total_sent += v.TxBytes
		total_recv += v.RxBytes
	}
	stats.PrevNet.Sent, stats.PrevNet.Recv = total_sent, total_recv

	// Update final stats values
	updateContainerStatsValues(stats, cpuPct, usedMemory, sent_delta, recv_delta, res.Read)
	// store per-cache-time read time for Windows CPU percent calc
	dm.lastCpuReadTime[cacheTimeMs][ctr.IdShort] = res.Read

	return nil
}

// Delete container stats from map using mutex
func (dm *dockerManager) deleteContainerStatsSync(id string) {
	dm.containerStatsMutex.Lock()
	defer dm.containerStatsMutex.Unlock()
	delete(dm.containerStatsMap, id)
	for ct := range dm.lastCpuContainer {
		delete(dm.lastCpuContainer[ct], id)
	}
	for ct := range dm.lastCpuSystem {
		delete(dm.lastCpuSystem[ct], id)
	}
	for ct := range dm.lastCpuReadTime {
		delete(dm.lastCpuReadTime[ct], id)
	}
	for ct := range dm.lastNetworkReadTime {
		delete(dm.lastNetworkReadTime[ct], id)
	}
}

// Creates a new http client for Docker or Podman API
func newDockerManager(agent *Agent) *dockerManager {
	dockerHost := getDockerHost()

	parsedURL, err := url.Parse(dockerHost)
	if err != nil {
		slog.Error("Invalid DOCKER_HOST", "err", err)
		return nil
	}

	transport := &http.Transport{
		Proxy:              nil, // Never implicitly route local/remote Docker API calls through ambient proxy env.
		DisableCompression: true,
		MaxConnsPerHost:    0,
	}

	if err := configureDockerTransport(transport, parsedURL); err != nil {
		slog.Error("Invalid DOCKER_HOST", "err", err)
		return nil
	}

	endpointScheme := "http"
	endpointHost := "localhost"
	if parsedURL.Scheme == "https" {
		endpointScheme = "https"
		endpointHost = parsedURL.Host
	} else if parsedURL.Scheme == "http" || parsedURL.Scheme == "tcp" {
		endpointHost = parsedURL.Host
	}

	timeout := time.Millisecond * time.Duration(dockerTimeoutMs)

	// Custom user-agent to avoid docker bug: https://github.com/docker/for-mac/issues/7575
	userAgentTransport := &userAgentRoundTripper{
		rt:        transport,
		userAgent: "Docker-Client/",
	}

	manager := &dockerManager{
		agent:          agent,
		endpointScheme: endpointScheme,
		endpointHost:   endpointHost,
		client: &http.Client{
			Timeout:   timeout,
			Transport: userAgentTransport,
		},
		logClient: &http.Client{
			Timeout:   dockerLogsTimeout,
			Transport: userAgentTransport,
		},
		eventsClient: &http.Client{
			Timeout:   0,
			Transport: userAgentTransport,
		},
		crashQueue:        newContainerCrashQueue(),
		containerStatsMap: make(map[string]*container.Stats),
		sem:               make(chan struct{}, 5),
		apiContainerList:  []*container.ApiInfo{},
		// Initialize cache-time-aware tracking structures
		lastCpuContainer:    make(map[uint16]map[string]uint64),
		lastCpuSystem:       make(map[uint16]map[string]uint64),
		lastCpuReadTime:     make(map[uint16]map[string]time.Time),
		networkSentTrackers: make(map[uint16]*deltatracker.DeltaTracker[string, uint64]),
		networkRecvTrackers: make(map[uint16]*deltatracker.DeltaTracker[string, uint64]),
		lastNetworkReadTime: make(map[uint16]map[string]time.Time),
	}

	// Best-effort startup probe. If the engine is not ready yet, getDockerStats will
	// retry after the first successful /containers/json request.
	_, _ = manager.checkDockerVersion()

	return manager
}

// checkDockerVersion checks Docker version and sets goodDockerVersion if at least 25.0.0.
// Versions before 25.0.0 have a bug with one-shot which requires all requests to be made in one batch.
func (dm *dockerManager) checkDockerVersion() (bool, error) {
	resp, err := dm.client.Get(dm.apiURL("/version", nil))
	if err != nil {
		return false, err
	}
	if resp.StatusCode != http.StatusOK {
		status := resp.Status
		resp.Body.Close()
		return false, fmt.Errorf("docker version request failed: %s", status)
	}

	var versionInfo dockerVersionResponse
	serverHeader := resp.Header.Get("Server")
	if err := dm.decode(resp, &versionInfo); err != nil {
		return false, err
	}

	dm.applyDockerVersionInfo(serverHeader, &versionInfo)
	dm.dockerVersionChecked = true
	return true, nil
}

// ensureDockerVersionChecked retries the version probe after a successful
// container list request.
func (dm *dockerManager) ensureDockerVersionChecked() {
	if dm.dockerVersionChecked {
		return
	}
	if _, err := dm.checkDockerVersion(); err != nil {
		slog.Debug("Failed to get Docker version", "err", err)
	}
}

// applyDockerVersionInfo updates version-dependent behavior from engine metadata.
func (dm *dockerManager) applyDockerVersionInfo(serverHeader string, versionInfo *dockerVersionResponse) {
	if detectPodmanEngine(serverHeader, versionInfo) {
		dm.setIsPodman()
		return
	}
	// if version > 24, one-shot works correctly and we can limit concurrent operations
	if dockerVersion, err := semver.Parse(versionInfo.Version); err == nil && dockerVersion.Major > 24 {
		dm.goodDockerVersion = true
	} else {
		slog.Info(fmt.Sprintf("Docker %s is outdated. Upgrade if possible. See https://github.com/M-cheng-web/tracera-sdk/issues/58", versionInfo.Version))
	}
}

// Decodes a Docker API JSON response using a reusable buffer. Not thread safe.
func (dm *dockerManager) decode(resp *http.Response, d any) error {
	if dm.buf == nil {
		// initialize buffer with 256kb starting size
		dm.buf = bytes.NewBuffer(make([]byte, 0, 1024*256))
	}
	defer resp.Body.Close()
	defer dm.buf.Reset()
	if _, err := dm.buf.ReadFrom(resp.Body); err != nil {
		return err
	}
	return json.Unmarshal(dm.buf.Bytes(), d)
}

func validateContainerID(containerID string) error {
	if !dockerContainerIDPattern.MatchString(containerID) {
		return fmt.Errorf("invalid container id")
	}
	return nil
}

func buildDockerContainerEndpoint(containerID, action string, query url.Values) (string, error) {
	return (&dockerManager{}).buildDockerContainerEndpoint(containerID, action, query)
}

func (dm *dockerManager) buildDockerContainerEndpoint(containerID, action string, query url.Values) (string, error) {
	if err := validateContainerID(containerID); err != nil {
		return "", err
	}
	return dm.apiURL(fmt.Sprintf("/containers/%s/%s", url.PathEscape(containerID), action), query), nil
}

// getContainerInfo fetches the inspection data for a container
func (dm *dockerManager) getContainerInfo(ctx context.Context, containerID string) ([]byte, error) {
	endpoint, err := dm.buildDockerContainerEndpoint(containerID, "json", nil)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}

	resp, err := dm.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		if resp.StatusCode == http.StatusNotFound {
			return nil, errDetailMissing
		}
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return nil, fmt.Errorf("container info request failed: %s: %s", resp.Status, strings.TrimSpace(string(body)))
	}

	// Do not forward Docker inspect: Cmd, labels, mounts, registry credentials
	// and environment may all contain customer secrets. Select only facts.
	var source struct {
		Id, Name, Created string
		RestartCount      *uint64
		Config            struct{ Image *string }
		State             struct {
			Status                *string
			Pid, ExitCode         *int64
			StartedAt, FinishedAt *string
		}
		NetworkSettings struct {
			Ports map[string][]struct {
				HostIP   string `json:"HostIp"`
				HostPort string `json:"HostPort"`
			}
			Networks map[string]struct {
				IPAddress         string
				GlobalIPv6Address string
			}
		}
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxHubFrameBytes+1))
	if err != nil {
		return nil, err
	}
	if len(body) > maxHubFrameBytes {
		return nil, errors.New("container inspect exceeds size limit")
	}
	if err := json.Unmarshal(body, &source); err != nil {
		return nil, err
	}
	type safePort struct {
		ContainerPort string  `json:"containerPort"`
		HostIP        *string `json:"hostIp"`
		HostPort      *string `json:"hostPort"`
	}
	ports := make([]safePort, 0, len(source.NetworkSettings.Ports))
	for containerPort, bindings := range source.NetworkSettings.Ports {
		if len(bindings) == 0 {
			ports = append(ports, safePort{ContainerPort: containerPort})
			continue
		}
		for _, binding := range bindings {
			hostIP, hostPort := binding.HostIP, binding.HostPort
			ports = append(ports, safePort{ContainerPort: containerPort, HostIP: &hostIP, HostPort: &hostPort})
		}
	}
	sort.Slice(ports, func(i, j int) bool {
		if ports[i].ContainerPort != ports[j].ContainerPort {
			return ports[i].ContainerPort < ports[j].ContainerPort
		}
		if stringValue(ports[i].HostIP) != stringValue(ports[j].HostIP) {
			return stringValue(ports[i].HostIP) < stringValue(ports[j].HostIP)
		}
		return stringValue(ports[i].HostPort) < stringValue(ports[j].HostPort)
	})
	type safeNetwork struct {
		Name        string  `json:"name"`
		IPv4Address *string `json:"ipv4Address"`
		IPv6Address *string `json:"ipv6Address"`
	}
	networks := make([]safeNetwork, 0, len(source.NetworkSettings.Networks))
	for name, network := range source.NetworkSettings.Networks {
		var ipv4, ipv6 *string
		if network.IPAddress != "" {
			value := network.IPAddress
			ipv4 = &value
		}
		if network.GlobalIPv6Address != "" {
			value := network.GlobalIPv6Address
			ipv6 = &value
		}
		networks = append(networks, safeNetwork{Name: name, IPv4Address: ipv4, IPv6Address: ipv6})
	}
	sort.Slice(networks, func(i, j int) bool { return networks[i].Name < networks[j].Name })
	return json.Marshal(map[string]any{
		"id": source.Id, "name": strings.TrimPrefix(source.Name, "/"), "image": source.Config.Image,
		"createdAt": source.Created, "state": source.State.Status, "status": source.State.Status,
		"exitCode": source.State.ExitCode, "pid": source.State.Pid, "restartCount": source.RestartCount,
		"startedAt": source.State.StartedAt, "finishedAt": source.State.FinishedAt,
		"ports": ports, "networks": networks,
	})
}

func stringValue(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

func (dm *dockerManager) getLogClient() *http.Client {
	if dm.logClient != nil {
		return dm.logClient
	}
	return dm.client
}

func isStoppedContainer(ctr *container.ApiInfo) bool {
	if ctr == nil {
		return false
	}
	state := strings.ToLower(strings.TrimSpace(ctr.State))
	if state != "" {
		return state != "running" && state != "restarting"
	}
	status := strings.ToLower(strings.TrimSpace(ctr.Status))
	return strings.HasPrefix(status, "exited") || strings.HasPrefix(status, "dead") || strings.HasPrefix(status, "created")
}

func (dm *dockerManager) recordStoppedContainer(ctr *container.ApiInfo) {
	name := ctr.IdShort
	if len(ctr.Names) > 0 && len(ctr.Names[0]) > 0 {
		name = strings.TrimPrefix(ctr.Names[0], "/")
	}
	statusText, health := parseDockerStatus(ctr.Status)
	if ctr.Health.Status != "" {
		if h, ok := parseDockerHealthStatus(ctr.Health.Status); ok {
			health = h
		}
	}
	dm.containerStatsMutex.Lock()
	defer dm.containerStatsMutex.Unlock()
	stats, initialized := dm.containerStatsMap[ctr.IdShort]
	if !initialized {
		stats = &container.Stats{Name: name, Id: ctr.IdShort, Image: ctr.Image}
		dm.containerStatsMap[ctr.IdShort] = stats
	}
	stats.Id = ctr.IdShort
	stats.Name = name
	stats.Image = ctr.Image
	stats.Status = statusText
	stats.Health = health
	stats.Cpu = 0
	stats.Mem = 0
	stats.Bandwidth = [2]uint64{0, 0}
	if len(ctr.Ports) > 0 {
		stats.Ports = convertContainerPortsToString(ctr)
	}
}

type ContainerLogQueryOptions struct {
	ContainerID  string
	SinceUnixSec int64
	UntilUnixSec int64
	Keyword      string
	MaxLines     int
	MaxBytes     int
}

type ContainerLogsResult struct {
	Text         string
	Truncated    bool
	ScannedBytes uint32
}

// getLogs fetches the raw decoded tail logs for a container (low-level helper;
// production handlers call getLogsWithOptions for filtering, tail ring-buffering,
// control-char stripping, and credential redaction).
func (dm *dockerManager) getLogs(ctx context.Context, containerID string) (string, error) {
	query := url.Values{
		"stdout": []string{"1"},
		"stderr": []string{"1"},
		"tail":   []string{fmt.Sprintf("%d", dockerLogsTail)},
	}
	endpoint, err := dm.buildDockerContainerEndpoint(containerID, "logs", query)
	if err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return "", err
	}
	resp, err := dm.getLogClient().Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		if resp.StatusCode == http.StatusNotFound {
			return "", errDetailMissing
		}
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return "", fmt.Errorf("logs request failed: %s: %s", resp.Status, strings.TrimSpace(string(body)))
	}

	var builder strings.Builder
	contentType := resp.Header.Get("Content-Type")
	multiplexed := strings.HasSuffix(contentType, "multiplexed-stream")
	logReader := io.Reader(resp.Body)
	if !multiplexed {
		bufferedReader := bufio.NewReaderSize(resp.Body, 8)
		multiplexed = detectDockerMultiplexedStream(bufferedReader)
		logReader = bufferedReader
	}
	if err := decodeDockerLogStream(logReader, &builder, multiplexed); err != nil {
		return "", err
	}
	logs := builder.String()
	if strings.Contains(logs, "\x1b") {
		logs = ansiEscapePattern.ReplaceAllString(logs, "")
	}
	return logs, nil
}

// getLogsWithOptions streams container logs with optional since/until window and
// case-insensitive substring filter, maintaining a bounded tail ring buffer
// (keeps newest matching lines) and agent-side secret redaction.
func (dm *dockerManager) getLogsWithOptions(ctx context.Context, opts ContainerLogQueryOptions) (ContainerLogsResult, error) {
	maxLines := opts.MaxLines
	if maxLines <= 0 {
		maxLines = defaultLogMaxLines
	}
	if maxLines > hardLogMaxLines {
		maxLines = hardLogMaxLines
	}
	maxBytes := opts.MaxBytes
	if maxBytes <= 0 || maxBytes > defaultLogMaxBytes {
		maxBytes = defaultLogMaxBytes
	}

	keyword := strings.TrimSpace(opts.Keyword)
	if len(keyword) > maxLogKeywordBytes {
		return ContainerLogsResult{}, errors.New("log keyword exceeds maximum length")
	}
	keywordLower := strings.ToLower(keyword)

	best := containerLogScan{}
	hasBest := false
	complete := false
	totalScanned := 0
	for _, tail := range logTailSteps(maxLines, keywordLower != "") {
		scan, err := dm.scanContainerLogs(ctx, opts, keywordLower, tail, maxLines, maxBytes)
		if err != nil {
			if hasBest && !errors.Is(err, errDetailMissing) {
				break // the newest lines are already there
			}
			return ContainerLogsResult{}, err
		}
		totalScanned += scan.scannedBytes
		if scan.budgetExhausted && hasBest && best.rawLines > 0 {
			break // starts further back and never reached the newest lines
		}
		// Older lines would have shown up in a longer tail.
		sameLines := hasBest && best.rawLines > 0 && scan.rawLines == best.rawLines
		best, hasBest = scan, true
		if scan.budgetExhausted {
			break
		}
		if scan.full {
			complete = true
			break
		}
		// "until" is applied after "tail", so a short answer alone does not prove the start was reached.
		if tail == 0 || sameLines || (opts.UntilUnixSec == 0 && scan.rawLines < tail) {
			complete = true
			break
		}
	}
	if !complete {
		slog.Debug("Container log search incomplete", "container", opts.ContainerID, "scannedBytes", totalScanned)
	}

	return ContainerLogsResult{
		Text:         best.text,
		Truncated:    best.truncated || !complete,
		ScannedBytes: uint32(totalScanned),
	}, nil
}

// logTailSteps lists how many trailing lines to read, newest first and then further back.
// Zero means the whole log.
func logTailSteps(maxLines int, filtered bool) []int {
	if filtered {
		return []int{hardLogMaxLines, 4_000, 64_000, 0}
	}
	return []int{maxLines, 4_000, 64_000, 0}
}

type containerLogScan struct {
	text            string
	rawLines        int
	scannedBytes    int
	truncated       bool // a line or the result was cut
	full            bool // as many lines as requested
	budgetExhausted bool // stopped before the newest line
}

// scanContainerLogs reads one tail of the log and keeps its newest matching lines.
func (dm *dockerManager) scanContainerLogs(ctx context.Context, opts ContainerLogQueryOptions, keywordLower string, tail, maxLines, maxBytes int) (containerLogScan, error) {
	query := url.Values{
		"stdout":     []string{"1"},
		"stderr":     []string{"1"},
		"timestamps": []string{"1"},
	}
	if opts.SinceUnixSec > 0 {
		query.Set("since", strconv.FormatInt(opts.SinceUnixSec, 10))
	}
	if opts.UntilUnixSec > 0 {
		query.Set("until", strconv.FormatInt(opts.UntilUnixSec, 10))
	}
	if tail > 0 {
		query.Set("tail", strconv.Itoa(tail))
	}

	endpoint, err := dm.buildDockerContainerEndpoint(opts.ContainerID, "logs", query)
	if err != nil {
		return containerLogScan{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return containerLogScan{}, err
	}

	resp, err := dm.getLogClient().Do(req)
	if err != nil {
		return containerLogScan{}, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		if resp.StatusCode == http.StatusNotFound {
			return containerLogScan{}, errDetailMissing
		}
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return containerLogScan{}, fmt.Errorf("logs request failed: %s: %s", resp.Status, strings.TrimSpace(string(body)))
	}

	contentType := resp.Header.Get("Content-Type")
	multiplexed := strings.HasSuffix(contentType, "multiplexed-stream")
	logReader := io.Reader(resp.Body)
	if !multiplexed {
		// Podman may return multiplexed logs without Content-Type. Sniff the first frame header
		// with a small buffered reader only when the header check fails.
		bufferedReader := bufio.NewReaderSize(resp.Body, 8)
		multiplexed = detectDockerMultiplexedStream(bufferedReader)
		logReader = bufferedReader
	}

	ring := newTailLineRingBuffer(maxLines, maxBytes)
	redactor := logRedactor{}
	anyLineTruncated := false
	rawLines, matched := 0, 0
	scannedBytes, scanTruncated, err := streamDockerLogLines(logReader, multiplexed, maxTotalLogSize, func(rawLine string, exceededCap bool) {
		rawLines++
		sanitized, lineTruncated := redactor.sanitizeLine(rawLine)
		if exceededCap || lineTruncated {
			anyLineTruncated = true
		}
		if keywordLower != "" && !strings.Contains(strings.ToLower(sanitized), keywordLower) {
			return
		}
		matched++
		ring.Push(sanitized)
	})
	if err != nil {
		return containerLogScan{}, err
	}

	return containerLogScan{
		text:            ring.Text(),
		rawLines:        rawLines,
		scannedBytes:    scannedBytes,
		truncated:       ring.truncated || anyLineTruncated,
		full:            matched >= maxLines || ring.truncated,
		budgetExhausted: scanTruncated,
	}, nil
}

// streamDockerLogLines reads a Docker multiplexed or raw TTY log stream up to
// maxScanBytes, emitting line-by-line chunks capped to maxLineCap without
// aborting the stream when a single log line is oversized.
func streamDockerLogLines(reader io.Reader, multiplexed bool, maxScanBytes int, emit func(line string, lineTruncated bool)) (int, bool, error) {
	const rawLineBufferLimit = maxSingleLogLineBytes * 4
	var lineBuf bytes.Buffer
	lineOverflow := false
	scanned := 0
	scanTruncated := false

	feedBytes := func(chunk []byte) {
		for _, b := range chunk {
			if b == '\n' {
				emit(lineBuf.String(), lineOverflow)
				lineBuf.Reset()
				lineOverflow = false
				continue
			}
			if lineBuf.Len() < rawLineBufferLimit {
				lineBuf.WriteByte(b)
			} else {
				lineOverflow = true
			}
		}
	}

	flushPending := func() {
		if lineBuf.Len() > 0 || lineOverflow {
			emit(lineBuf.String(), lineOverflow)
			lineBuf.Reset()
			lineOverflow = false
		}
	}

	if !multiplexed {
		buf := make([]byte, 32*1024)
		for {
			remaining := maxScanBytes - scanned
			if remaining <= 0 {
				// Probe 1 extra byte to know whether stream had more data.
				var probe [1]byte
				if n, _ := reader.Read(probe[:]); n > 0 {
					scanTruncated = true
				}
				break
			}
			toRead := len(buf)
			if remaining < toRead {
				toRead = remaining
			}
			n, err := reader.Read(buf[:toRead])
			if n > 0 {
				scanned += n
				feedBytes(buf[:n])
			}
			if err != nil {
				if errors.Is(err, io.EOF) {
					break
				}
				return scanned, scanTruncated, err
			}
		}
		flushPending()
		return scanned, scanTruncated, nil
	}

	const headerSize = 8
	var header [headerSize]byte
	chunkBuf := make([]byte, 32*1024)

	for {
		if _, err := io.ReadFull(reader, header[:]); err != nil {
			if errors.Is(err, io.EOF) {
				flushPending()
				return scanned, scanTruncated, nil
			}
			return scanned, scanTruncated, err
		}
		if (header[0] != 1 && header[0] != 2) || header[1] != 0 || header[2] != 0 || header[3] != 0 {
			return scanned, scanTruncated, errors.New("invalid Docker log stream header")
		}
		frameLen := int(binary.BigEndian.Uint32(header[4:]))
		if frameLen == 0 {
			continue
		}
		if scanned >= maxScanBytes {
			scanTruncated = true
			flushPending()
			return scanned, scanTruncated, nil
		}

		frameRemaining := frameLen
		for frameRemaining > 0 {
			step := min(frameRemaining, len(chunkBuf))
			n, err := io.ReadFull(reader, chunkBuf[:step])
			if err != nil {
				return scanned, scanTruncated, err
			}
			frameRemaining -= n
			allow := maxScanBytes - scanned
			if allow <= 0 {
				scanTruncated = true
				continue
			}
			if n > allow {
				feedBytes(chunkBuf[:allow])
				scanned += allow
				scanTruncated = true
			} else {
				feedBytes(chunkBuf[:n])
				scanned += n
			}
		}
	}
}

func detectDockerMultiplexedStream(reader *bufio.Reader) bool {
	const headerSize = 8
	header, err := reader.Peek(headerSize)
	if err != nil {
		return false
	}
	if header[0] != 0x01 && header[0] != 0x02 {
		return false
	}
	// Docker's stream framing header reserves bytes 1-3 as zero.
	if header[1] != 0 || header[2] != 0 || header[3] != 0 {
		return false
	}
	frameLen := binary.BigEndian.Uint32(header[4:])
	return frameLen <= maxLogFrameSize
}

func decodeDockerLogStream(reader io.Reader, builder *strings.Builder, multiplexed bool) error {
	if !multiplexed {
		_, err := io.Copy(builder, io.LimitReader(reader, maxTotalLogSize))
		return err
	}
	const headerSize = 8
	var header [headerSize]byte
	totalBytesRead := 0

	for {
		if _, err := io.ReadFull(reader, header[:]); err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			return err
		}
		if (header[0] != 1 && header[0] != 2) || header[1] != 0 || header[2] != 0 || header[3] != 0 {
			return errors.New("invalid Docker log stream header")
		}

		frameLen := binary.BigEndian.Uint32(header[4:])
		if frameLen == 0 {
			continue
		}

		// Prevent memory exhaustion from excessively large frames
		if frameLen > maxLogFrameSize {
			return fmt.Errorf("log frame size (%d) exceeds maximum (%d)", frameLen, maxLogFrameSize)
		}

		// Check if reading this frame would exceed total log size limit
		if totalBytesRead+int(frameLen) > maxTotalLogSize {
			// Read and discard remaining data to avoid blocking
			_, _ = io.CopyN(io.Discard, reader, int64(frameLen))
			slog.Debug("Truncating logs: limit reached", "read", totalBytesRead, "limit", maxTotalLogSize)
			return nil
		}

		n, err := io.CopyN(builder, reader, int64(frameLen))
		if err != nil {
			return err
		}
		totalBytesRead += int(n)
	}
}

// GetHostInfo fetches the system info from Docker
func (dm *dockerManager) GetHostInfo() (info container.HostInfo, err error) {
	resp, err := dm.client.Get(dm.apiURL("/info", nil))
	if err != nil {
		return info, err
	}
	defer resp.Body.Close()

	if err := json.NewDecoder(resp.Body).Decode(&info); err != nil {
		return info, err
	}

	return info, nil
}

func (dm *dockerManager) IsPodman() bool {
	return dm.usingPodman
}

// setIsPodman sets the manager to Podman mode and updates system details accordingly.
func (dm *dockerManager) setIsPodman() {
	if dm.usingPodman {
		return
	}
	dm.usingPodman = true
	dm.goodDockerVersion = true
	dm.dockerVersionChecked = true
	// keep system details updated - this may be detected late if server isn't ready when
	// agent starts, so make sure we notify the hub if this happens later.
	if dm.agent != nil {
		dm.agent.updateSystemDetails(func(details *system.Details) {
			details.Podman = true
		})
	}
}

// detectPodmanFromHeader identifies Podman from the Docker API server header.
func detectPodmanFromHeader(server string) bool {
	return strings.HasPrefix(server, "Libpod")
}

// detectPodmanFromVersion identifies Podman from the version payload.
func detectPodmanFromVersion(versionInfo *dockerVersionResponse) bool {
	if versionInfo == nil {
		return false
	}
	for _, component := range versionInfo.Components {
		if strings.HasPrefix(component.Name, "Podman") {
			return true
		}
	}
	return false
}

// detectPodmanEngine checks both header and version metadata for Podman.
func detectPodmanEngine(serverHeader string, versionInfo *dockerVersionResponse) bool {
	if detectPodmanFromHeader(serverHeader) {
		return true
	}
	return detectPodmanFromVersion(versionInfo)
}
