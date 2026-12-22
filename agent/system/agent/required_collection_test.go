//go:build testing

package agent

import (
	"errors"
	"github.com/shirou/gopsutil/v4/mem"
	psutilNet "github.com/shirou/gopsutil/v4/net"
	"github.com/stretchr/testify/require"
	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/common"
	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/entities/system"
	"testing"
)

func TestRequiredCollectionFailureNeverProducesOrCachesZeroSnapshot(t *testing.T) {
	for _, scenario := range []string{"CPU", "MEMORY", "DISK", "NETWORK"} {
		t.Run(scenario, func(t *testing.T) {
			instance, err := NewAgent(t.TempDir())
			require.NoError(t, err)
			originalCPU, originalMemory, originalNetwork := sampleCPUMetrics, sampleVirtualMemory, sampleNetworkCounters
			t.Cleanup(func() {
				sampleCPUMetrics = originalCPU
				sampleVirtualMemory = originalMemory
				sampleNetworkCounters = originalNetwork
			})
			sampleCPUMetrics = func(uint16) (CpuMetrics, error) { return CpuMetrics{Idle: 100}, nil }
			switch scenario {
			case "CPU":
				sampleCPUMetrics = func(uint16) (CpuMetrics, error) { return CpuMetrics{}, errors.New("unreadable counters") }
			case "MEMORY":
				sampleVirtualMemory = func() (*mem.VirtualMemoryStat, error) { return nil, errors.New("unreadable memory") }
			case "DISK":
				instance.fsStats = map[string]*system.FsStats{}
			case "NETWORK":
				sampleNetworkCounters = func(bool) ([]psutilNet.IOCountersStat, error) { return nil, errors.New("unreadable interfaces") }
			}
			data, err := instance.gatherStats(common.DataRequestOptions{CacheTimeMs: 60000})
			require.ErrorContains(t, err, scenario+"_COLLECTION_FAILED")
			require.Nil(t, data)
			_, cached := instance.cache.Get(60000)
			require.False(t, cached)
		})
	}
}
