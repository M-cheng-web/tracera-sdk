//go:build testing

package agent

import (
	"github.com/fxamacker/cbor/v2"
	"github.com/stretchr/testify/require"
	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/entities/system"
	"testing"
)

func TestGPUWireKeepsMeasuredZeroWithoutInventingMissingPower(t *testing.T) {
	zero := "0%"
	gm := &GPUManager{GpuDataMap: make(map[string]*system.GPUData)}
	require.True(t, gm.updateNvtopSnapshots([]nvtopSnapshot{{DeviceName: "GPU", GpuUtil: &zero}}))
	encoded, err := cbor.Marshal(gm.GetCurrentData(60000))
	require.NoError(t, err)
	var devices map[string]map[uint64]any
	require.NoError(t, cbor.Unmarshal(encoded, &devices))
	require.Contains(t, devices["n0"], uint64(3), "successfully sampled zero usage must exist")
	require.NotContains(t, devices["n0"], uint64(4), "absent power must stay absent")
}

func TestDeviceByteTupleWireTypes(t *testing.T) {
	encoded, err := cbor.Marshal(system.Stats{Battery: system.Battery{0, 1}, CpuCoresUsage: system.Uint8Slice{0, 100}})
	require.NoError(t, err)
	var stats map[uint64]any
	require.NoError(t, cbor.Unmarshal(encoded, &stats))
	t.Logf("battery=%T perCore=%T", stats[29], stats[34])
}

func TestOptionalDiskWireKeepsMeasuredZeroOnly(t *testing.T) {
	for name, value := range map[string]any{
		"filesystem": system.FsStats{IOReported: true},
	} {
		t.Run(name, func(t *testing.T) {
			encoded, err := cbor.Marshal(value)
			require.NoError(t, err)
			var fields map[uint64]any
			require.NoError(t, cbor.Unmarshal(encoded, &fields))
			key := uint64(6)
			require.Contains(t, fields, key)
			require.EqualValues(t, 0, fields[key])
		})
	}
	for _, value := range []any{system.FsStats{DiskReadBytes: 123}} {
		encoded, err := cbor.Marshal(value)
		require.NoError(t, err)
		var fields map[uint64]any
		require.NoError(t, cbor.Unmarshal(encoded, &fields))
		require.NotContains(t, fields, uint64(6))
		require.NotContains(t, fields, uint64(2))
	}
}
