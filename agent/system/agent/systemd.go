//go:build linux

package agent

import (
	"context"
	"errors"
	"log/slog"
	"math"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coreos/go-systemd/v22/dbus"
	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/entities/systemd"
)

var errNoActiveTime = errors.New("no active time")

const (
	systemdConnectTimeout = 10 * time.Second
	systemdRefreshTimeout = 15 * time.Second
	systemdRefreshPeriod  = 10 * time.Minute
)

// systemdManager manages the collection of systemd service statistics.
type systemdManager struct {
	sync.Mutex
	serviceStatsMap       map[string]*systemd.Service
	isRunning             bool
	hasFreshStats         bool
	lastSuccessfulRefresh time.Time
	patterns              []string
	ctx                   context.Context
	cancel                context.CancelFunc
	done                  chan struct{}
}

// isSystemdAvailable checks if systemd is used on the system to avoid unnecessary connection attempts (#1548)
func isSystemdAvailable() bool {
	paths := []string{
		"/run/systemd/system",
		"/run/dbus/system_bus_socket",
		"/var/run/dbus/system_bus_socket",
	}
	for _, path := range paths {
		if _, err := os.Stat(path); err == nil {
			return true
		}
	}
	if data, err := os.ReadFile("/proc/1/comm"); err == nil {
		return strings.TrimSpace(string(data)) == "systemd"
	}
	return false
}

// newSystemdManager creates a new systemdManager.
func newSystemdManager() (*systemdManager, error) {
	// Check if systemd is available on the system before attempting connection
	if !isSystemdAvailable() {
		slog.Debug("Systemd not available")
		return nil, nil
	}

	connectCtx, cancelConnect := context.WithTimeout(context.Background(), systemdConnectTimeout)
	conn, err := dbus.NewSystemConnectionContext(connectCtx)
	cancelConnect()
	if err != nil {
		slog.Debug("Error connecting to systemd; verify the system bus and permissions", "err", err)
		return nil, err
	}

	ctx, cancel := context.WithCancel(context.Background())
	manager := &systemdManager{
		serviceStatsMap: make(map[string]*systemd.Service),
		patterns:        getServicePatterns(),
		ctx:             ctx,
		cancel:          cancel,
		done:            make(chan struct{}),
	}

	manager.startWorker(conn)

	return manager, nil
}

func (sm *systemdManager) startWorker(conn *dbus.Conn) {
	sm.Lock()
	if sm.isRunning {
		sm.Unlock()
		if conn != nil {
			conn.Close()
		}
		return
	}
	if sm.ctx == nil {
		sm.ctx, sm.cancel = context.WithCancel(context.Background())
	}
	if sm.done == nil {
		sm.done = make(chan struct{})
	}
	sm.isRunning = true
	sm.Unlock()

	// Prime the service stats map with the initial D-Bus connection and always close it.
	_ = sm.getServiceStats(conn, true)
	if conn != nil {
		conn.Close()
	}

	// Update services every 10 minutes until Close() cancels the manager context.
	go func() {
		defer close(sm.done)
		ticker := time.NewTicker(systemdRefreshPeriod)
		defer ticker.Stop()
		for {
			select {
			case <-sm.ctx.Done():
				return
			case <-ticker.C:
				_ = sm.getServiceStats(nil, true)
			}
		}
	}()
}

// Close stops the background refresh worker without deadlocking on D-Bus calls.
func (sm *systemdManager) Close() {
	if sm == nil {
		return
	}
	sm.Lock()
	cancel := sm.cancel
	done := sm.done
	running := sm.isRunning
	sm.isRunning = false
	sm.Unlock()
	if cancel != nil {
		cancel()
	}
	if running && done != nil {
		select {
		case <-done:
		case <-time.After(2 * time.Second):
		}
	}
}

// getServiceStatsCount returns the number of systemd services.
func (sm *systemdManager) getServiceStatsCount() int {
	sm.Lock()
	defer sm.Unlock()
	return len(sm.serviceStatsMap)
}

// getFailedServiceCount returns the number of systemd services in a failed state.
func (sm *systemdManager) getFailedServiceCount() uint16 {
	sm.Lock()
	defer sm.Unlock()
	count := uint16(0)
	for _, service := range sm.serviceStatsMap {
		if service.State == systemd.StatusFailed {
			count++
		}
	}
	return count
}

// snapshot returns the last successful inventory and the time it was read
// from systemd. It intentionally remains available between ten-minute
// refreshes so 60-second Hub samples and alert evaluations do not oscillate
// between reported and insufficient data.
func (sm *systemdManager) snapshot() ([]*systemd.Service, uint16, uint16, time.Time, bool) {
	sm.Lock()
	defer sm.Unlock()
	if sm.lastSuccessfulRefresh.IsZero() {
		return nil, 0, 0, time.Time{}, false
	}
	services := make([]*systemd.Service, 0, len(sm.serviceStatsMap))
	failed := uint16(0)
	for _, service := range sm.serviceStatsMap {
		copy := *service
		services = append(services, &copy)
		if service.State == systemd.StatusFailed {
			failed++
		}
	}
	sort.Slice(services, func(i, j int) bool {
		return services[i].Name < services[j].Name
	})
	return services, uint16(len(services)), failed, sm.lastSuccessfulRefresh, true
}

// getServiceStats collects statistics for all running systemd services.
func (sm *systemdManager) getServiceStats(conn *dbus.Conn, refresh bool) []*systemd.Service {
	// start := time.Now()
	// defer func() {
	// 	slog.Info("systemdManager.getServiceStats", "duration", time.Since(start))
	// }()

	var services []*systemd.Service
	var err error

	if !refresh {
		// return nil
		sm.Lock()
		defer sm.Unlock()
		for _, service := range sm.serviceStatsMap {
			services = append(services, service)
		}
		sm.hasFreshStats = false
		return services
	}

	parentCtx := sm.ctx
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	ctx, cancel := context.WithTimeout(parentCtx, systemdRefreshTimeout)
	defer cancel()

	if conn == nil || !conn.Connected() {
		conn, err = dbus.NewSystemConnectionContext(ctx)
		if err != nil {
			return nil
		}
		defer conn.Close()
	}

	units, err := conn.ListUnitsByPatternsContext(ctx, []string{"loaded"}, sm.patterns)
	if err != nil {
		slog.Error("Error listing systemd service units", "err", err)
		return nil
	}

	// Track which units are currently present to remove stale entries
	currentUnits := make(map[string]struct{}, len(units))

	for _, unit := range units {
		if ctx.Err() != nil {
			break
		}
		currentUnits[unit.Name] = struct{}{}
		service, err := sm.updateServiceStats(ctx, conn, unit)
		if err != nil {
			continue
		}
		services = append(services, service)
	}

	sm.finishRefresh(currentUnits, ctx.Err() == nil)
	return services
}

// finishRefresh publishes a complete scan. After a timeout the unvisited units are unknown,
// not gone, so the previous inventory and its timestamp stay in place.
func (sm *systemdManager) finishRefresh(currentUnits map[string]struct{}, complete bool) {
	if !complete {
		slog.Warn("systemd scan incomplete, keeping previous inventory", "visited", len(currentUnits))
		return
	}
	sm.Lock()
	defer sm.Unlock()
	for unitName := range sm.serviceStatsMap {
		if _, exists := currentUnits[unitName]; !exists {
			delete(sm.serviceStatsMap, unitName)
		}
	}
	sm.hasFreshStats = true
	sm.lastSuccessfulRefresh = time.Now()
}

// updateServiceStats updates the statistics for a single systemd service.
// All D-Bus RPC calls run without holding sm.Lock() so a slow D-Bus daemon
// can never deadlock snapshot() or Close().
func (sm *systemdManager) updateServiceStats(ctx context.Context, conn *dbus.Conn, unit dbus.UnitStatus) (*systemd.Service, error) {
	// if service has never been active (no active since time), skip it
	if activeEnterTsProp, err := conn.GetUnitTypePropertyContext(ctx, unit.Name, "Unit", "ActiveEnterTimestamp"); err == nil {
		if ts, ok := activeEnterTsProp.Value.Value().(uint64); !ok || ts == 0 || ts == math.MaxUint64 {
			return nil, errNoActiveTime
		}
	} else {
		return nil, err
	}

	var (
		memPeak      uint64
		peakReported bool
		memUsage     uint64
		memReported  bool
		cpuUsage     uint64
		cpuReported  bool
	)
	if memPeakProp, err := conn.GetUnitTypePropertyContext(ctx, unit.Name, "Service", "MemoryPeak"); err == nil {
		// If memPeak is MaxUint64 the api is saying it's not available
		if v, ok := memPeakProp.Value.Value().(uint64); ok && v != math.MaxUint64 {
			memPeak = v
			peakReported = true
		}
	}
	if memProp, err := conn.GetUnitTypePropertyContext(ctx, unit.Name, "Service", "MemoryCurrent"); err == nil {
		// If memUsage is MaxUint64 the api is saying it's not available
		if v, ok := memProp.Value.Value().(uint64); ok && v != math.MaxUint64 {
			memUsage = v
			memReported = true
		}
	}
	if cpuProp, err := conn.GetUnitTypePropertyContext(ctx, unit.Name, "Service", "CPUUsageNSec"); err == nil {
		if v, ok := cpuProp.Value.Value().(uint64); ok && v != math.MaxUint64 {
			cpuUsage = v
			cpuReported = true
		}
	}

	sm.Lock()
	defer sm.Unlock()

	service, serviceExists := sm.serviceStatsMap[unit.Name]
	if !serviceExists {
		service = &systemd.Service{Name: unescapeServiceName(strings.TrimSuffix(unit.Name, ".service"))}
		sm.serviceStatsMap[unit.Name] = service
	}

	service.CPUReported, service.MemReported, service.PeakReported = false, memReported, peakReported
	effectivePeak := service.MemPeak
	if peakReported {
		effectivePeak = memPeak
	}
	service.State = systemd.ParseServiceStatus(unit.ActiveState)
	service.Sub = systemd.ParseServiceSubState(unit.SubState)

	// some systems always return 0 for mem peak, so we should update the peak if the current usage is greater
	if memUsage > effectivePeak {
		effectivePeak = memUsage
	}
	service.PeakReported = service.PeakReported || service.MemReported

	service.Mem = memUsage
	if effectivePeak > service.MemPeak {
		service.MemPeak = effectivePeak
	}
	if cpuReported {
		service.UpdateCPUPercent(cpuUsage)
	} else {
		service.PrevReadTime = time.Time{}
	}

	return service, nil
}

// getServiceDetails collects extended information for a specific systemd service.
func (sm *systemdManager) getServiceDetails(parentCtx context.Context, serviceName string) (systemd.ServiceDetails, error) {
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	ctx, cancel := context.WithTimeout(parentCtx, 5*time.Second)
	defer cancel()
	conn, err := dbus.NewSystemConnectionContext(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Close()

	unitName := serviceName
	if !strings.HasSuffix(unitName, ".service") {
		unitName += ".service"
	}

	props, err := conn.GetUnitPropertiesContext(ctx, unitName)
	if err != nil {
		if strings.Contains(err.Error(), "NoSuchUnit") || strings.Contains(err.Error(), "not loaded") {
			return nil, errDetailMissing
		}
		return nil, err
	}

	// Unit properties may contain arbitrary runtime configuration; expose only
	// this read-only diagnostic allowlist, never Environment/Exec*/credentials.
	details := make(systemd.ServiceDetails)
	for _, name := range []string{
		"Id", "Description", "LoadState", "ActiveState", "SubState",
		"ActiveEnterTimestamp", "InactiveEnterTimestamp",
		"UnitFileState", "UnitFilePreset", "FragmentPath", "Documentation",
		"Wants", "Requires", "RequiredBy", "Conflicts", "Before", "After",
		"Triggers", "TriggeredBy", "CanStart", "CanStop", "CanReload",
	} {
		if value, ok := props[name]; ok {
			details[name] = value
		}
	}

	// // Add service-specific properties
	servicePropNames := []string{
		"MainPID", "ExecMainPID", "TasksCurrent", "TasksMax",
		"MemoryCurrent", "MemoryPeak", "MemoryLimit", "CPUUsageNSec",
		"NRestarts", "ExecMainStartTimestampRealtime", "Result",
	}

	for _, propName := range servicePropNames {
		if variant, err := conn.GetUnitTypePropertyContext(ctx, unitName, "Service", propName); err == nil {
			value := variant.Value.Value()
			// Check if the value is MaxUint64, which indicates unlimited/infinite
			if uint64Value, ok := value.(uint64); ok && uint64Value == math.MaxUint64 {
				// Set to nil to indicate unlimited - frontend will handle this appropriately
				details[propName] = nil
			} else {
				details[propName] = value
			}
		}
	}

	return details, nil
}

// unescapeServiceName unescapes systemd service names that contain C-style escape sequences like \x2d
func unescapeServiceName(name string) string {
	if !strings.Contains(name, "\\x") {
		return name
	}
	unescaped, err := strconv.Unquote("\"" + name + "\"")
	if err != nil {
		return name
	}
	return unescaped
}

// getServicePatterns returns the list of service patterns to match.
// It reads from the SERVICE_PATTERNS environment variable if set,
// otherwise defaults to "*service".
func getServicePatterns() []string {
	return []string{"*.service"}
}
