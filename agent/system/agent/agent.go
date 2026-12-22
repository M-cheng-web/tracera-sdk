// Package agent implements the Tracera monitoring agent that collects system metrics.
//
// The agent runs on monitored systems and communicates collected data
// to the Tracera Hub for centralized monitoring and alerting.
package agent

import (
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	traceraagent "github.com/M-cheng-web/tracera-sdk/agent/system"
	"github.com/M-cheng-web/tracera-sdk/agent/system/agent/deltatracker"
	"github.com/M-cheng-web/tracera-sdk/agent/system/agent/utils"
	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/common"
	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/entities/container"
	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/entities/system"
	gossh "golang.org/x/crypto/ssh"
)

const defaultDataCacheTimeMs uint16 = 60_000
const defaultSmartInterval = time.Hour

type Agent struct {
	sync.Mutex                                                                      // Used to lock agent while collecting data
	debug                     bool                                                  // true if LOG_LEVEL is set to debug
	memCalc                   string                                                // Memory calculation formula
	fsNames                   []string                                              // List of filesystem device names being monitored
	fsStats                   map[string]*system.FsStats                            // Keeps track of disk stats for each filesystem
	diskPrev                  map[uint16]map[string]prevDisk                        // Previous disk I/O counters per cache interval
	diskUsageCacheDuration    time.Duration                                         // How long to cache disk usage (to avoid waking sleeping disks)
	lastDiskUsageUpdate       time.Time                                             // Last time disk usage was collected
	netInterfaces             map[string]struct{}                                   // Stores all valid network interfaces
	netIoStats                map[uint16]system.NetIoStats                          // Keeps track of bandwidth usage per cache interval
	netInterfaceDeltaTrackers map[uint16]*deltatracker.DeltaTracker[string, uint64] // Per-cache-time NIC delta trackers
	dockerManager             *dockerManager                                        // Manages Docker API requests
	sensorConfig              *SensorConfig                                         // Sensors config
	systemInfo                system.Info                                           // Host system info (dynamic)
	systemDetails             system.Details                                        // Host system details (static, once-per-connection)
	detailsDirty              bool                                                  // Whether system details have changed and need to be resent
	gpuManager                *GPUManager                                           // Manages GPU data
	cache                     *systemDataCache                                      // Cache for system stats based on cache time
	connectionManager         *ConnectionManager                                    // Channel to signal connection events
	handlerRegistry           *HandlerRegistry                                      // Registry for routing incoming messages
	dataDir                   string                                                // Directory for persisting data
	keys                      []gossh.PublicKey                                     // Hub public keys used to verify the challenge
	connectionProfile         *ConnectionProfile                                    // Strict system-specific Hub identity and access authority
	smartManager              *SmartManager                                         // Manages SMART data
	systemdManager            *systemdManager                                       // Manages systemd services
}

// NewAgent creates a new agent with the given data directory for persisting data.
// If the data directory is not set, it will attempt to find the optimal directory.
func NewAgent(dataDir ...string) (agent *Agent, err error) {
	return newAgent(nil, dataDir...)
}

// NewAgentForProfile creates the production Agent from one strict connection profile.
func NewAgentForProfile(profile *ConnectionProfile, dataDir ...string) (agent *Agent, err error) {
	if profile == nil {
		return nil, errors.New("Agent connection profile is required")
	}
	return newAgent(profile, dataDir...)
}

func newAgent(profile *ConnectionProfile, dataDir ...string) (agent *Agent, err error) {
	agent = &Agent{
		fsStats:           make(map[string]*system.FsStats),
		cache:             NewSystemDataCache(),
		connectionProfile: profile,
	}
	if profile != nil {
		agent.keys = profile.HubKeys
	}

	// Initialize disk I/O previous counters storage
	agent.diskPrev = make(map[uint16]map[string]prevDisk)
	// Initialize per-cache-time network tracking structures
	agent.netIoStats = make(map[uint16]system.NetIoStats)
	agent.netInterfaceDeltaTrackers = make(map[uint16]*deltatracker.DeltaTracker[string, uint64])

	agent.dataDir, err = GetDataDir(dataDir...)
	if err != nil {
		return nil, fmt.Errorf("persistent Agent data directory: %w", err)
	} else {
		slog.Info("Data directory", "path", agent.dataDir)
	}

	agent.sensorConfig = agent.newSensorConfig()

	// Set up slog with a log level determined by the LOG_LEVEL env var
	if logLevelStr, exists := utils.GetEnv("LOG_LEVEL"); exists {
		switch strings.ToLower(logLevelStr) {
		case "debug":
			agent.debug = true
			slog.SetLogLoggerLevel(slog.LevelDebug)
		case "warn":
			slog.SetLogLoggerLevel(slog.LevelWarn)
		case "error":
			slog.SetLogLoggerLevel(slog.LevelError)
		}
	}

	slog.Debug(traceraagent.Version)

	// initialize docker manager
	agent.dockerManager = newDockerManager(agent)

	// initialize system info
	agent.refreshSystemDetails()

	if agent.systemDetails.SmartInterval <= 0 {
		agent.systemDetails.SmartInterval = defaultSmartInterval
	}

	// initialize connection manager
	agent.connectionManager = newConnectionManager(agent)

	// initialize handler registry
	agent.handlerRegistry = NewHandlerRegistry()

	// initialize disk info
	agent.initializeDiskInfo()

	// initialize net io stats
	agent.initializeNetIoStats()

	agent.systemdManager, err = newSystemdManager()
	if err != nil {
		slog.Debug("Systemd", "err", err)
	}

	agent.smartManager, err = NewSmartManager()
	if err != nil {
		slog.Debug("SMART", "err", err)
	}

	// initialize GPU manager
	agent.gpuManager, err = NewGPUManager()
	if err != nil {
		slog.Debug("GPU", "err", err)
	}

	// if debugging, print stats
	if agent.debug {
		data, err := agent.gatherStats(common.DataRequestOptions{CacheTimeMs: defaultDataCacheTimeMs, IncludeDetails: true})
		slog.Debug("Stats", "data", data, "err", err)
	}

	return agent, nil
}

func (a *Agent) gatherStats(options common.DataRequestOptions) (*system.CombinedData, error) {
	a.Lock()
	defer a.Unlock()

	cacheTimeMs := options.CacheTimeMs
	data, isCached := a.cache.Get(cacheTimeMs)
	if isCached {
		slog.Debug("Cached data", "cacheTimeMs", cacheTimeMs)
		return data, nil
	}
	stats, diskIoReported, err := a.getSystemStats(cacheTimeMs)
	if err != nil {
		return nil, err
	}

	*data = system.CombinedData{
		Stats:      stats,
		Info:       a.systemInfo,
		Containers: []*container.Stats{},
		Collection: map[string]string{"containers": "not-reported", "diskIo": "not-reported", "temperatures": "not-reported", "gpu": "not-reported", "battery": "not-reported", "extraFs": "not-reported", "fans": "not-reported", "perCore": "not-reported", "systemd": "not-reported", "smart": "not-reported"},
	}
	for key, reported := range map[string]bool{"diskIo": diskIoReported, "temperatures": len(stats.Temperatures) > 0, "gpu": len(stats.GPUData) > 0, "battery": len(stats.Batteries) > 0, "fans": len(stats.Fans) > 0, "perCore": len(stats.CpuCoresUsage) > 0} {
		if reported {
			data.Collection[key] = "reported"
		}
	}

	// slog.Info("System data", "data", data, "cacheTimeMs", cacheTimeMs)

	if a.dockerManager != nil {
		if containerStats, err := a.dockerManager.getDockerStats(cacheTimeMs); err == nil {
			data.Containers = containerStats
			if data.Containers == nil {
				data.Containers = []*container.Stats{}
			}
			data.Collection["containers"] = "reported"
			slog.Debug("Containers", "data", data.Containers)
		} else {
			slog.Debug("Containers", "err", err)
		}
	}

	if a.smartManager != nil && cacheTimeMs == defaultDataCacheTimeMs {
		a.smartManager.ScheduleRefresh(a.systemDetails.SmartInterval)
		if devices, complete, updatedAt, ok := a.smartManager.Snapshot(); ok {
			data.Collection["smart"] = "reported"
			data.SmartDevices = devices
			data.SmartComplete = complete
			data.SmartUpdatedAt = updatedAt.UnixMilli()
		}
	}

	// skip updating systemd services if cache time is not the default 60sec interval
	if a.systemdManager != nil && cacheTimeMs == defaultDataCacheTimeMs {
		services, totalCount, numFailed, updatedAt, ok := a.systemdManager.snapshot()
		if ok {
			data.Info.Services = []uint16{totalCount, numFailed}
			data.Collection["systemd"] = "reported"
			data.SystemdServices = services
			data.SystemdServicesUpdated = true
			data.SystemdUpdatedAt = updatedAt.UnixMilli()
		}
	}

	data.Stats.ExtraFs = make(map[string]*system.FsStats)
	data.Info.ExtraFsPct = make(map[string]float64)
	for name, stats := range a.fsStats {
		if stats.Root {
			if stats.Name != "" {
				data.Info.RootDiskName = stats.Name
			}
			continue
		}
		if stats.DiskTotal > 0 {
			// Use custom name if available, otherwise use device name
			key := name
			if stats.Name != "" {
				key = stats.Name
			}
			data.Stats.ExtraFs[key] = stats
			// Add percentages to Info struct for dashboard
			if stats.DiskTotal > 0 {
				pct := utils.TwoDecimals((stats.DiskUsed / stats.DiskTotal) * 100)
				data.Info.ExtraFsPct[key] = pct
			}
		}
	}
	slog.Debug("Extra FS", "data", data.Stats.ExtraFs)
	if len(data.Stats.ExtraFs) > 0 {
		data.Collection["extraFs"] = "reported"
	}

	a.cache.Set(data, cacheTimeMs)

	return a.attachSystemDetails(data, cacheTimeMs, options.IncludeDetails), nil
}

// Start initializes the outbound-only WebSocket client.
func (a *Agent) Start() error {
	if a.connectionProfile == nil || len(a.keys) == 0 {
		return errors.New("at least one Hub public key is required")
	}
	if a.dockerManager != nil {
		a.dockerManager.startCrashWatcher()
	}
	return a.connectionManager.Start()
}

func (a *Agent) getFingerprint() (string, error) {
	return GetFingerprint(a.dataDir, a.systemDetails.Hostname, a.systemDetails.CpuModel)
}
