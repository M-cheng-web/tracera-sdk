package agent

import (
	"testing"
	"time"

	"github.com/shirou/gopsutil/v4/cpu"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestGetCPUMetricsWaitsOnceForInitialCounterDelta(t *testing.T) {
	previousReader := readAggregateCPUTimes
	previousWait := waitForCPUCounterDelta
	previousSamples := lastCpuTimes
	t.Cleanup(func() {
		readAggregateCPUTimes = previousReader
		waitForCPUCounterDelta = previousWait
		lastCpuTimes = previousSamples
	})
	baseline := cpu.TimesStat{User: 1, System: 1, Idle: 8}
	advanced := cpu.TimesStat{User: 1.5, System: 1.25, Idle: 8.25}
	reads := 0
	readAggregateCPUTimes = func() ([]cpu.TimesStat, error) {
		reads++
		if reads == 1 {
			return []cpu.TimesStat{baseline}, nil
		}
		return []cpu.TimesStat{advanced}, nil
	}
	waits := 0
	waitForCPUCounterDelta = func(duration time.Duration) {
		waits++
		assert.Equal(t, cpuCounterRetryDelay, duration)
	}
	lastCpuTimes = map[uint16]cpu.TimesStat{1000: baseline}

	metrics, err := getCpuMetrics(1000)
	require.NoError(t, err)
	assert.Equal(t, 2, reads)
	assert.Equal(t, 1, waits)
	assert.Greater(t, metrics.Total, 0.0)
}

func TestGetCPUMetricsRejectsMissingDeltaAfterBoundedRetry(t *testing.T) {
	previousReader := readAggregateCPUTimes
	previousWait := waitForCPUCounterDelta
	previousSamples := lastCpuTimes
	t.Cleanup(func() {
		readAggregateCPUTimes = previousReader
		waitForCPUCounterDelta = previousWait
		lastCpuTimes = previousSamples
	})
	baseline := cpu.TimesStat{User: 1, System: 1, Idle: 8}
	readAggregateCPUTimes = func() ([]cpu.TimesStat, error) {
		return []cpu.TimesStat{baseline}, nil
	}
	waitForCPUCounterDelta = func(time.Duration) {}
	lastCpuTimes = map[uint16]cpu.TimesStat{1000: baseline}

	_, err := getCpuMetrics(1000)
	require.EqualError(t, err, "CPU sampling interval has no counter delta")
}
